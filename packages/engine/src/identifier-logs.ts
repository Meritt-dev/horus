/**
 * Identifier-anchored log retrieval. When an incident question names concrete
 * identifiers (a UUID request id, a long numeric entity id, an `#1234` order number)
 * and a timestamp, the answer is usually the handful of log documents carrying those
 * identifiers — not an aggregate over the whole window. Find them, pivot to every
 * line of the same trace, and quote their fields so the report answers the question
 * (status, message, details, duration) instead of counting signatures.
 */

import type { LogRecord, LogsProvider } from '@horus/connectors';
import { redactSecrets } from '@horus/core';

export interface IncidentAnchors {
  /** Most specific first: UUIDs, long numeric ids, then `#` order numbers. */
  identifiers: string[];
  /** ISO timestamp named in the hint, if any. */
  at?: string;
}

export interface IdentifierLogRecord extends LogRecord {
  /** Hint identifiers this record matched directly (empty when pulled in via its trace). */
  matchedIdentifiers: string[];
}

export interface IdentifierTrace {
  traceId: string;
  count: number;
  first: string;
  last: string;
  durationMs: number;
}

export interface IdentifierLogs {
  /** Identifiers that matched at least one log document. */
  matched: string[];
  /** Chronological. */
  records: IdentifierLogRecord[];
  traces: IdentifierTrace[];
}

const ISO_RE =
  /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/gi;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const LONG_NUMBER_RE = /\b\d{6,}\b/g;
const HASH_NUMBER_RE = /#(\d{3,})\b/g;
const MAX_IDENTIFIERS = 4;
/** Search ±this around a named timestamp. */
const ANCHOR_WINDOW_MS = 15 * 60_000;
const MAX_TRACES = 2;
const MAX_RECORDS = 30;
const SKIP_KEY_RE = /stack|token|secret|password|authorization|cookie|api[_-]?key/i;
const PRIORITY_KEY_RE =
  /status|message|reason|request_?id|duration|error|order|code|retry|attempt/i;

export function extractIncidentAnchors(hint: string): IncidentAnchors {
  let at: string | undefined;
  for (const m of hint.matchAll(ISO_RE)) {
    const raw = m[0].replace(' ', 'T');
    const ms = Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw) ? raw : `${raw}Z`);
    if (!Number.isNaN(ms)) {
      at = new Date(ms).toISOString();
      break;
    }
  }
  let rest = hint.replace(ISO_RE, ' ');
  const uuids = [...rest.matchAll(UUID_RE)].map((m) => m[0]);
  rest = rest.replace(UUID_RE, ' ');
  const numbers = [...rest.matchAll(LONG_NUMBER_RE)].map((m) => m[0]);
  const hashNumbers = [...rest.matchAll(HASH_NUMBER_RE)].map((m) => m[1] ?? '');
  const identifiers = [...new Set([...uuids, ...numbers, ...hashNumbers])]
    .filter((s) => s.length > 0)
    .slice(0, MAX_IDENTIFIERS);
  return at !== undefined ? { identifiers, at } : { identifiers };
}

function recordKey(r: LogRecord): string {
  return r.documentId ?? `${r.timestamp}|${r.eventCode ?? ''}|${r.message}`;
}

/**
 * Search logs for each identifier (all levels, message + detail + context.*), then pull
 * every line of the trace(s) that matched the most identifiers. Returns null when there
 * are no identifiers or nothing matched. Best-effort per query.
 */
export async function collectIdentifierLogs(
  logs: Pick<LogsProvider, 'searchLogs'>,
  anchors: IncidentAnchors,
  opts: { service?: string; from?: string } = {},
): Promise<IdentifierLogs | null> {
  if (anchors.identifiers.length === 0) return null;
  const atMs = anchors.at !== undefined ? Date.parse(anchors.at) : NaN;
  const window = Number.isNaN(atMs)
    ? { ...(opts.from !== undefined ? { from: opts.from } : {}) }
    : {
        from: new Date(atMs - ANCHOR_WINDOW_MS).toISOString(),
        to: new Date(atMs + ANCHOR_WINDOW_MS).toISOString(),
      };
  const service = opts.service !== undefined ? { service: opts.service } : {};

  const byKey = new Map<string, IdentifierLogRecord>();
  const matched: string[] = [];
  for (const id of anchors.identifiers) {
    let hits: LogRecord[] = [];
    try {
      hits = await logs.searchLogs({
        text: id,
        broadText: true,
        limit: 20,
        ...window,
        ...service,
      });
    } catch {
      continue;
    }
    if (hits.length > 0) matched.push(id);
    for (const r of hits) {
      const k = recordKey(r);
      const existing = byKey.get(k);
      if (existing) existing.matchedIdentifiers.push(id);
      else byKey.set(k, { ...r, matchedIdentifiers: [id] });
    }
  }
  if (byKey.size === 0) return null;

  // Traces ranked by how many distinct identifiers their lines matched.
  const traceIds = new Map<string, Set<string>>();
  for (const r of byKey.values()) {
    if (r.traceId === undefined) continue;
    const ids = traceIds.get(r.traceId) ?? new Set<string>();
    for (const id of r.matchedIdentifiers) ids.add(id);
    traceIds.set(r.traceId, ids);
  }
  const topTraces = [...traceIds.entries()]
    .sort((a, b) => b[1].size - a[1].size)
    .slice(0, MAX_TRACES)
    .map(([t]) => t);
  for (const traceId of topTraces) {
    try {
      const lines = await logs.searchLogs({ traceId, limit: 50, ...window, ...service });
      // Client-side guard: a mapping without a trace field ignores the filter.
      for (const r of lines.filter((l) => l.traceId === traceId)) {
        const k = recordKey(r);
        if (!byKey.has(k)) byKey.set(k, { ...r, matchedIdentifiers: [] });
      }
    } catch {
      // best-effort
    }
  }

  // A short number (an `#4715` order number) also hits unrelated numeric leaves; keep a
  // line it alone matched only when that line is part of a selected trace.
  const isWeak = (id: string): boolean => /^\d{1,5}$/.test(id);
  const records = [...byKey.values()]
    .filter(
      (r) =>
        r.matchedIdentifiers.some((id) => !isWeak(id)) ||
        (r.traceId !== undefined && topTraces.includes(r.traceId)) ||
        anchors.identifiers.every(isWeak),
    )
    .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp))
    .slice(0, MAX_RECORDS);
  const traces: IdentifierTrace[] = [];
  for (const traceId of topTraces) {
    const lines = records.filter((r) => r.traceId === traceId);
    const first = lines[0];
    const last = lines[lines.length - 1];
    if (first === undefined || last === undefined) continue;
    traces.push({
      traceId,
      count: lines.length,
      first: first.timestamp,
      last: last.timestamp,
      durationMs: Date.parse(last.timestamp) - Date.parse(first.timestamp),
    });
  }
  return { matched, records, traces };
}

function flatten(value: unknown, prefix: string, out: [string, string][]): void {
  if (value === null || value === undefined) return;
  if (typeof value === 'object') {
    if (Array.isArray(value) && value.every((v) => typeof v !== 'object' || v === null)) {
      if (value.length > 0) out.push([prefix, value.join(', ')]);
      return;
    }
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SKIP_KEY_RE.test(k)) continue;
      // HTTP headers are mostly boilerplate; keep only request ids.
      if (/(^|\.)headers$/i.test(prefix) && !/request.?id/i.test(k)) continue;
      flatten(v, prefix ? `${prefix}.${k}` : k, out);
    }
    return;
  }
  out.push([prefix, String(value)]);
}

/** One log line with its quoted structured fields, e.g. `… EMODA_017D "…" — status=409; data.message="…"`. */
export function describeLogRecord(r: LogRecord, max = 900): string {
  const fields: [string, string][] = [];
  flatten(r.context, '', fields);
  if (r.detail !== undefined && r.detail !== null)
    fields.push(['detail', String(r.detail)]);
  // Answer-bearing keys first; within a group short values (status, ids) before long prose.
  fields.sort(
    (a, b) =>
      Number(PRIORITY_KEY_RE.test(b[0])) - Number(PRIORITY_KEY_RE.test(a[0])) ||
      a[1].length - b[1].length,
  );
  const quoted = fields
    .map(([k, v]) => {
      const val = redactSecrets(v).replace(/\s+/g, ' ').trim().slice(0, 200);
      return /^-?\d+(\.\d+)?$|^(true|false)$/.test(val) ? `${k}=${val}` : `${k}="${val}"`;
    })
    .join('; ');
  const head = `${r.timestamp} ${r.level.toUpperCase()}${r.eventCode ? ` ${r.eventCode}` : ''} "${redactSecrets(r.message).replace(/\s+/g, ' ').trim().slice(0, 160)}"`;
  return (quoted ? `${head} — ${quoted}` : head).slice(0, max);
}

/** The line that best answers the question: most identifiers matched, then most severe, then earliest. */
export function leadRecord(
  records: IdentifierLogRecord[],
): IdentifierLogRecord | undefined {
  return [...records].sort(
    (a, b) =>
      b.matchedIdentifiers.length - a.matchedIdentifiers.length ||
      b.levelValue - a.levelValue ||
      Date.parse(a.timestamp) - Date.parse(b.timestamp),
  )[0];
}
