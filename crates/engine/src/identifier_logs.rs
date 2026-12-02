//! Identifier-anchored log retrieval. When an incident question names concrete identifiers
//! (a UUID request id, a long numeric entity id, an `#1234` order number) and a timestamp, the
//! answer is usually the handful of log documents carrying those identifiers — not an aggregate
//! over the whole window. Find them, pivot to every line of the same trace, and quote their
//! fields so the report answers the question (status, message, details, duration) instead of
//! counting signatures.

use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use chrono::{DateTime, Duration, SecondsFormat, Utc};
use horus_connectors::elasticsearch::{LogQuery, LogRecord, LogsProvider};
use horus_core::redact_secrets;
use regex::Regex;
use serde_json::Value;

#[derive(Debug, Clone, Default)]
pub struct IncidentAnchors {
    /// Most specific first: UUIDs, long numeric ids, then `#` order numbers.
    pub identifiers: Vec<String>,
    /// Timestamp named in the hint, if any.
    pub at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone)]
pub struct IdentifierLogRecord {
    pub record: LogRecord,
    /// Hint identifiers this record matched directly (empty when pulled in via its trace).
    pub matched_identifiers: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct IdentifierTrace {
    pub trace_id: String,
    pub count: usize,
    pub first: String,
    pub last: String,
    pub duration_ms: i64,
}

#[derive(Debug, Clone)]
pub struct IdentifierLogs {
    /// Identifiers that matched at least one log document.
    pub matched: Vec<String>,
    /// Chronological.
    pub records: Vec<IdentifierLogRecord>,
    pub traces: Vec<IdentifierTrace>,
}

static ISO_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?").unwrap()
});
static UUID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b").unwrap());
static LONG_NUMBER_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\b\d{6,}\b").unwrap());
static HASH_NUMBER_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"#(\d{3,})\b").unwrap());
static SKIP_KEY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)stack|token|secret|password|authorization|cookie|api[_-]?key").unwrap());
static PRIORITY_KEY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)status|message|reason|request_?id|duration|error|order|code|retry|attempt").unwrap());
static WEAK_ID_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\d{1,5}$").unwrap());
static REQUEST_ID_KEY_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)request.?id").unwrap());
static PLAIN_VALUE_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(-?\d+(\.\d+)?|true|false)$").unwrap());
static ZONE_SUFFIX_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[+-]\d{2}:?\d{2}$").unwrap());
static NO_SECONDS_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"T(\d{2}:\d{2})(Z|[+-])").unwrap());

const MAX_IDENTIFIERS: usize = 4;
/// Search ±this around a named timestamp.
const ANCHOR_WINDOW_MINUTES: i64 = 15;
const MAX_TRACES: usize = 2;
const MAX_RECORDS: usize = 30;

fn parse_ts(raw: &str) -> Option<DateTime<Utc>> {
    let raw = raw.replacen(' ', "T", 1);
    let has_zone = raw.ends_with('Z') || raw.ends_with('z') || ZONE_SUFFIX_RE.is_match(&raw);
    let with_zone = if has_zone { raw } else { format!("{raw}Z") };
    // RFC 3339 needs seconds; supply them when the hint gave only HH:MM.
    let candidates = [with_zone.clone(), NO_SECONDS_RE.replace(&with_zone, "T$1:00$2").into_owned()];
    candidates.iter().find_map(|c| DateTime::parse_from_rfc3339(c).ok()).map(|d| d.with_timezone(&Utc))
}

pub fn extract_incident_anchors(hint: &str) -> IncidentAnchors {
    let at = ISO_RE.find_iter(hint).find_map(|m| parse_ts(m.as_str()));
    let rest = ISO_RE.replace_all(hint, " ");
    let uuids: Vec<String> = UUID_RE.find_iter(&rest).map(|m| m.as_str().to_string()).collect();
    let rest = UUID_RE.replace_all(&rest, " ");
    let numbers = LONG_NUMBER_RE.find_iter(&rest).map(|m| m.as_str().to_string());
    let hashes = HASH_NUMBER_RE.captures_iter(&rest).filter_map(|c| c.get(1)).map(|m| m.as_str().to_string());
    let mut seen = HashSet::new();
    let identifiers = uuids
        .into_iter()
        .chain(numbers)
        .chain(hashes)
        .filter(|s| !s.is_empty() && seen.insert(s.clone()))
        .take(MAX_IDENTIFIERS)
        .collect();
    IncidentAnchors { identifiers, at }
}

fn iso(d: DateTime<Utc>) -> String {
    d.to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn record_key(r: &LogRecord) -> String {
    r.document_id.clone().unwrap_or_else(|| format!("{}|{}|{}", r.timestamp, r.event_code.as_deref().unwrap_or(""), r.message))
}

fn ts_ms(s: &str) -> i64 {
    DateTime::parse_from_rfc3339(s).map(|d| d.timestamp_millis()).unwrap_or(0)
}

/// Search logs for each identifier (all levels, message + detail + context), then pull every
/// line of the trace(s) that matched the most identifiers. None when there are no identifiers
/// or nothing matched. Best-effort per query.
pub async fn collect_identifier_logs(
    logs: &dyn LogsProvider,
    anchors: &IncidentAnchors,
    service: Option<String>,
    fallback_from: Option<String>,
) -> Option<IdentifierLogs> {
    if anchors.identifiers.is_empty() {
        return None;
    }
    let (from, to) = match anchors.at {
        Some(at) => (
            Some(iso(at - Duration::minutes(ANCHOR_WINDOW_MINUTES))),
            Some(iso(at + Duration::minutes(ANCHOR_WINDOW_MINUTES))),
        ),
        None => (fallback_from, None),
    };
    let base = LogQuery { service, from, to, ..Default::default() };

    let mut order: Vec<String> = vec![];
    let mut by_key: HashMap<String, IdentifierLogRecord> = HashMap::new();
    let mut matched: Vec<String> = vec![];
    for id in &anchors.identifiers {
        let q = LogQuery { text: Some(id.clone()), broad_text: Some(true), limit: Some(20), ..base.clone() };
        let Ok(hits) = logs.search_logs(&q).await else { continue };
        if !hits.is_empty() {
            matched.push(id.clone());
        }
        for r in hits {
            let k = record_key(&r);
            match by_key.get_mut(&k) {
                Some(existing) => existing.matched_identifiers.push(id.clone()),
                None => {
                    order.push(k.clone());
                    by_key.insert(k, IdentifierLogRecord { record: r, matched_identifiers: vec![id.clone()] });
                }
            }
        }
    }
    if by_key.is_empty() {
        return None;
    }

    // Traces ranked by how many distinct identifiers their lines matched (first-seen breaks ties).
    let mut trace_ids: Vec<(String, HashSet<String>)> = vec![];
    for k in &order {
        let r = &by_key[k];
        let Some(t) = &r.record.trace_id else { continue };
        match trace_ids.iter_mut().find(|(id, _)| id == t) {
            Some((_, ids)) => ids.extend(r.matched_identifiers.iter().cloned()),
            None => trace_ids.push((t.clone(), r.matched_identifiers.iter().cloned().collect())),
        }
    }
    trace_ids.sort_by_key(|t| std::cmp::Reverse(t.1.len()));
    let top_traces: Vec<String> = trace_ids.into_iter().take(MAX_TRACES).map(|(t, _)| t).collect();
    for trace_id in &top_traces {
        let q = LogQuery { trace_id: Some(trace_id.clone()), limit: Some(50), ..base.clone() };
        let Ok(lines) = logs.search_logs(&q).await else { continue };
        // Client-side guard: a mapping without a trace field ignores the filter.
        for r in lines.into_iter().filter(|l| l.trace_id.as_deref() == Some(trace_id.as_str())) {
            if let std::collections::hash_map::Entry::Vacant(slot) = by_key.entry(record_key(&r)) {
                order.push(slot.key().clone());
                slot.insert(IdentifierLogRecord { record: r, matched_identifiers: vec![] });
            }
        }
    }

    // A short number (an `#1234` order number) also hits unrelated numeric leaves; keep a line
    // it alone matched only when that line is part of a selected trace.
    let all_weak = anchors.identifiers.iter().all(|id| WEAK_ID_RE.is_match(id));
    let mut records: Vec<IdentifierLogRecord> = order
        .into_iter()
        .filter_map(|k| by_key.remove(&k))
        .filter(|r| {
            all_weak
                || r.matched_identifiers.iter().any(|id| !WEAK_ID_RE.is_match(id))
                || r.record.trace_id.as_ref().is_some_and(|t| top_traces.contains(t))
        })
        .collect();
    records.sort_by_key(|r| ts_ms(&r.record.timestamp));
    records.truncate(MAX_RECORDS);

    let traces = top_traces
        .iter()
        .filter_map(|trace_id| {
            let lines: Vec<&IdentifierLogRecord> =
                records.iter().filter(|r| r.record.trace_id.as_deref() == Some(trace_id.as_str())).collect();
            let (first, last) = (lines.first()?, lines.last()?);
            Some(IdentifierTrace {
                trace_id: trace_id.clone(),
                count: lines.len(),
                first: first.record.timestamp.clone(),
                last: last.record.timestamp.clone(),
                duration_ms: ts_ms(&last.record.timestamp) - ts_ms(&first.record.timestamp),
            })
        })
        .collect();
    Some(IdentifierLogs { matched, records, traces })
}

fn flatten(value: &Value, prefix: &str, out: &mut Vec<(String, String)>) {
    match value {
        Value::Null => {}
        Value::Array(items) if items.iter().all(|v| !v.is_object() && !v.is_array()) => {
            if !items.is_empty() {
                let joined: Vec<String> = items.iter().map(scalar).collect();
                out.push((prefix.to_string(), joined.join(", ")));
            }
        }
        Value::Array(items) => {
            for (i, v) in items.iter().enumerate() {
                flatten(v, &join_key(prefix, &i.to_string()), out);
            }
        }
        Value::Object(map) => {
            // HTTP headers are mostly boilerplate; keep only request ids.
            let is_headers = prefix.rsplit('.').next().is_some_and(|last| last.eq_ignore_ascii_case("headers"));
            for (k, v) in map {
                if SKIP_KEY_RE.is_match(k) {
                    continue;
                }
                if is_headers && !REQUEST_ID_KEY_RE.is_match(k) {
                    continue;
                }
                flatten(v, &join_key(prefix, k), out);
            }
        }
        other => out.push((prefix.to_string(), scalar(other))),
    }
}

fn join_key(prefix: &str, k: &str) -> String {
    if prefix.is_empty() { k.to_string() } else { format!("{prefix}.{k}") }
}

fn scalar(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

fn squash(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// One log line with its quoted structured fields, e.g. `… PAY_017 "…" — status=409; data.message="…"`.
pub fn describe_log_record(r: &LogRecord, max: usize) -> String {
    let mut fields: Vec<(String, String)> = vec![];
    if let Some(ctx) = &r.context {
        flatten(&Value::Object(ctx.clone()), "", &mut fields);
    }
    if let Some(detail) = &r.detail {
        fields.push(("detail".into(), detail.clone()));
    }
    // Answer-bearing keys first; within a group short values (status, ids) before long prose.
    fields.sort_by(|a, b| {
        PRIORITY_KEY_RE
            .is_match(&b.0)
            .cmp(&PRIORITY_KEY_RE.is_match(&a.0))
            .then(a.1.chars().count().cmp(&b.1.chars().count()))
    });
    let quoted: Vec<String> = fields
        .iter()
        .map(|(k, v)| {
            let val: String = squash(&redact_secrets(v)).chars().take(200).collect();
            if PLAIN_VALUE_RE.is_match(&val) { format!("{k}={val}") } else { format!("{k}=\"{val}\"") }
        })
        .collect();
    let code = r.event_code.as_deref().map(|c| format!(" {c}")).unwrap_or_default();
    let msg: String = squash(&redact_secrets(&r.message)).chars().take(160).collect();
    let head = format!("{} {}{code} \"{msg}\"", r.timestamp, r.level.as_str().to_uppercase());
    let line = if quoted.is_empty() { head } else { format!("{head} — {}", quoted.join("; ")) };
    line.chars().take(max).collect()
}

/// The line that best answers the question: most identifiers matched, then most severe, then earliest.
pub fn lead_record(records: &[IdentifierLogRecord]) -> Option<&IdentifierLogRecord> {
    records.iter().min_by(|a, b| {
        b.matched_identifiers
            .len()
            .cmp(&a.matched_identifiers.len())
            .then(b.record.level_value.total_cmp(&a.record.level_value))
            .then(ts_ms(&a.record.timestamp).cmp(&ts_ms(&b.record.timestamp)))
    })
}
