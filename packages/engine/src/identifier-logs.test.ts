/**
 * Identifier-anchored log evidence. Fixture = the real maison documents for the EMODA
 * reserve of order #4715 (2026-12-02), trimmed. A question naming the order, the Shopify
 * id, the requestId and a timestamp must be answered from those lines — status, message,
 * details, duration — ranked above metric anomalies. No live ES.
 */
import { describe, it, expect } from 'vitest';
import type { LogsProvider, LogRecord, LogAnalysis, LogQuery } from '@horus/connectors';
import type { HorusDb } from '@horus/db';
import type { Evidence, Symbol, SymbolContext } from '@horus/core';
import type { CodeProvider } from '@horus/connectors';
import { investigate } from './engine.js';
import {
  collectIdentifierLogs,
  describeLogRecord,
  extractIncidentAnchors,
  leadRecord,
} from './identifier-logs.js';

const HINT =
  'EMODA reserve for order #4715 (shopify 7770170327351) at 2026-12-02T00:07Z returned reason indeterminate, requestId 97914d31-71a1-4aba-8e7c-dd335c007aad. What did the EMODA API respond (status, message, details), how long did the call take, and were there retries or other EMODA failures around then?';
const TRACE = '0e6c6c37-33fb-4185-89ce-282ddc225c79';
const REQ = '97914d31-71a1-4aba-8e7c-dd335c007aad';
const MSG =
  'Reservation outcome could not be confirmed. Retrying with the same Idempotency-Key is safe and never re-runs the reservation.';

function rec(
  timestamp: string,
  level: 'info' | 'error',
  eventCode: string,
  message: string,
  context: Record<string, unknown>,
  traceId: string = TRACE,
): LogRecord {
  return {
    index: 'maison-safqa',
    raw: {},
    documentId: `${eventCode}@${timestamp}`,
    timestamp,
    level,
    levelValue: level === 'error' ? 50 : 30,
    message,
    eventCode,
    traceId,
    context,
    component: 'EmodaAdapter',
  };
}

const DOCS: LogRecord[] = [
  rec(
    '2026-12-02T00:05:32.757Z',
    'info',
    'WF022',
    'Workflow fan-out item finished',
    { attempts: 1, item_ms: 4715 },
    'other-trace',
  ),
  rec(
    '2026-12-02T00:06:52.972Z',
    'info',
    'EMODA_0175_01',
    'Emoda reserve products response received in order controller',
    { order_id: 7770170327351, order_number: 4715 },
  ),
  rec(
    '2026-12-02T00:07:30.454Z',
    'error',
    'EMODA_017D',
    'Reserve products API error details',
    {
      status: 409,
      status_text: 'Conflict',
      data: { message: MSG, details: { reason: 'indeterminate', request_id: REQ } },
      headers: {
        'x-request-id': REQ,
        etag: 'W/"noise"',
        'content-security-policy': 'noise',
      },
    },
  ),
  rec('2026-12-02T00:07:30.454Z', 'error', 'EMODA_015_02_02', 'Reserving products', {
    error_message: 'Request failed with status code 409',
    error_stack: 'AxiosError: at settle',
  }),
  rec(
    '2026-12-02T00:07:30.454Z',
    'info',
    'DUR002',
    'Emoda reserve products operation completed.',
    { duration_ms: 37482, products_count: 1 },
  ),
  rec(
    '2026-12-02T00:07:30.455Z',
    'error',
    'ERR568',
    'Error response from Emoda reservation API.',
    {
      shopify_order_id: 7770170327351,
      order_number: 4715,
      reserve_failure: { status: 409, reason: 'indeterminate', request_id: REQ },
    },
  ),
];

function leaves(v: unknown): string[] {
  if (v === null || v === undefined) return [];
  if (typeof v === 'object')
    return Object.values(v as Record<string, unknown>).flatMap(leaves);
  return [String(v)];
}

/** Mimics ES: broadText = exact leaf (flattened context) or message phrase; traceId = filter. */
async function searchLogs(q: LogQuery): Promise<LogRecord[]> {
  return DOCS.filter((d) => {
    if (q.from !== undefined && d.timestamp < q.from) return false;
    if (q.to !== undefined && d.timestamp > q.to) return false;
    if (q.traceId !== undefined) return d.traceId === q.traceId;
    if (q.text === undefined) return true;
    return d.message.includes(q.text) || leaves(d.context).includes(q.text);
  });
}

describe('extractIncidentAnchors', () => {
  it('pulls the UUID, numeric ids and the timestamp from the question', () => {
    const a = extractIncidentAnchors(HINT);
    expect(a.at).toBe('2026-12-02T00:07:00.000Z');
    expect(a.identifiers).toEqual([REQ, '7770170327351', '4715']);
  });

  it('does not treat timestamp digits as identifiers', () => {
    expect(
      extractIncidentAnchors('checkout failed at 2026-12-02 10:15:00').identifiers,
    ).toEqual([]);
  });
});

describe('collectIdentifierLogs', () => {
  it('finds the identifier lines, pivots to the whole trace and drops weak-only matches', async () => {
    const r = await collectIdentifierLogs({ searchLogs }, extractIncidentAnchors(HINT));
    expect(r).not.toBeNull();
    expect(r!.matched).toEqual([REQ, '7770170327351', '4715']);
    const codes = r!.records.map((x) => x.eventCode);
    // DUR002 / EMODA_015_02_02 carry no identifier — they arrive via the trace.
    expect(codes).toEqual([
      'EMODA_0175_01',
      'EMODA_017D',
      'EMODA_015_02_02',
      'DUR002',
      'ERR568',
    ]);
    expect(codes).not.toContain('WF022'); // matched only the short "4715", other trace
    expect(r!.traces).toEqual([
      expect.objectContaining({ traceId: TRACE, count: 5, durationMs: 37_483 }),
    ]);
    expect(leadRecord(r!.records)?.eventCode).toBe('ERR568');
  });

  it('returns null when the hint names no identifiers', async () => {
    expect(
      await collectIdentifierLogs(
        { searchLogs },
        extractIncidentAnchors('emoda is slow'),
      ),
    ).toBeNull();
  });
});

describe('describeLogRecord', () => {
  it('quotes the answer-bearing fields and skips header boilerplate and stacks', () => {
    const d = describeLogRecord(DOCS[2]!);
    expect(d).toContain('EMODA_017D');
    expect(d).toContain('status=409');
    expect(d).toContain('data.details.reason="indeterminate"');
    expect(d).toContain(`data.details.request_id="${REQ}"`);
    expect(d).toContain('data.message="Reservation outcome could not be confirmed.');
    expect(d).toContain(`headers.x-request-id="${REQ}"`);
    expect(d).not.toContain('etag');
    expect(describeLogRecord(DOCS[3]!)).not.toContain('AxiosError: at settle');
    expect(describeLogRecord(DOCS[4]!)).toContain('duration_ms=37482');
  });
});

function makeDb(): HorusDb {
  return {
    select() {
      return {
        from() {
          return Promise.resolve([]);
        },
      };
    },
    insert() {
      return {
        values() {
          return {
            returning() {
              return Promise.resolve([{ id: 'x' }]);
            },
          };
        },
      };
    },
    update() {
      return {
        set() {
          return {
            where() {
              return Promise.resolve();
            },
          };
        },
      };
    },
  } as unknown as HorusDb;
}

const logs: LogsProvider = {
  id: 'fake-logs',
  kind: 'logs',
  async health() {
    return { ok: true, detail: 'ok' };
  },
  searchLogs,
  async aggregateErrors() {
    return [];
  },
  async errorDeltas() {
    return [];
  },
  async analyzeErrors(): Promise<LogAnalysis> {
    return {
      window: { from: 'x', to: 'y' },
      totalErrors: 0,
      signatures: [],
      newSignatures: [],
      affectedServices: [],
    };
  },
  async checkCompatibility() {
    return { ok: true, indexCount: 1, issues: [] };
  },
  toEvidence() {
    return [];
  },
  async queryEvidence() {
    return [];
  },
  async analyzeDurations() {
    return null;
  },
};

const bimodalMetric = (i: number): Evidence => ({
  id: `m${i}`,
  source: 'metrics',
  kind: 'metric',
  title: `Bimodal Population (possible per-segment variance): GraphQL Operation Rate 0.002 -> 0.006 (x3.00)`,
  relevance: 0.6,
  payload: {
    anomaly: 'bimodal-population',
    panelTitle: 'GraphQL Operation Rate',
    labels: {},
  },
  links: {},
  provenance: { query: 'q', collectedAt: 'now' },
});

describe('investigate — identifier-anchored question', () => {
  it('headlines the identifier log lines and lists them before metric anomalies', async () => {
    const metrics = {
      id: 'fake-metrics',
      kind: 'metrics',
      async health() {
        return { ok: true, detail: 'ok' };
      },
      async analyze() {
        return Array.from({ length: 5 }, () => ({
          anomaly: 'bimodal-population',
          panelTitle: 'GraphQL Operation Rate',
          labels: {},
        }));
      },
      toEvidence() {
        return Array.from({ length: 5 }, (_, i) => bimodalMetric(i));
      },
    };
    const report = await investigate(
      { hint: HINT },
      { code: null, db: makeDb(), logs, metrics: metrics as never },
    );
    expect(report.suspectedCauses[0]?.id).toBe('cause:identifier-logs');
    expect(report.summary).toContain('ERR568');
    expect(report.summary).toContain('reserve_failure.reason="indeterminate"');
    expect(report.evidence[0]?.title).toContain(`Trace ${TRACE}`);
    expect(report.evidence[0]?.title).toContain('(37.5s)');
    const firstMetric = report.evidence.findIndex((e) => e.kind === 'metric');
    const lastIdentifier = report.evidence.findLastIndex(
      (e) =>
        (e.payload as { identifierMatch?: boolean } | null)?.identifierMatch === true,
    );
    expect(lastIdentifier).toBeGreaterThan(0);
    expect(lastIdentifier).toBeLessThan(firstMetric);
  });
});

describe('investigate — seed and metric window follow the identifier evidence', () => {
  const STATUS: Symbol = {
    id: 'sym:status',
    name: 'status',
    filePath: 'src/services/app-payments/checkout-status.service.ts',
    startLine: 66,
    score: 0.8,
  };
  const EMODA: Symbol = {
    id: 'sym:EmodaAdapter',
    name: 'EmodaAdapter',
    filePath: 'src/adapters/emoda.adapter.ts',
    startLine: 10,
  };
  const code = {
    id: 'fake-code',
    kind: 'code',
    async health() {
      return { ok: true, detail: '' };
    },
    // The prose question text-matches `status`; only the component name finds the adapter.
    async searchSymbols(q: string) {
      return q === 'EmodaAdapter' ? [EMODA] : [STATUS];
    },
    async context(): Promise<SymbolContext> {
      return {
        symbol: EMODA,
        callers: [],
        callees: [],
        imports: [],
        usesType: [],
        community: null,
        coupledWith: [],
      };
    },
    async impact() {
      return { target: EMODA, affected: 0, byDepth: [] };
    },
    async flowsFor() {
      return [];
    },
    async detectChanges() {
      return { added: [], removed: [], modified: [] };
    },
    async cypher() {
      return { columns: [], rows: [], rowCount: 0 };
    },
  } as unknown as CodeProvider;

  it('seeds from the component that logged the matched lines, not the prose text match', async () => {
    const report = await investigate({ hint: HINT }, { code, db: makeDb(), logs });
    expect(report.seeds[0]?.name).toBe('EmodaAdapter');
    expect(
      report.findings.some((f) =>
        f.title.includes('EmodaAdapter (ERR568) → EmodaAdapter'),
      ),
    ).toBe(true);
  });

  it('queries metrics around the timestamp named in the hint', async () => {
    let window: { from: number; to: number } | undefined;
    const metrics = {
      id: 'fake-metrics',
      kind: 'metrics',
      async health() {
        return { ok: true, detail: 'ok' };
      },
      async analyze(o: { from: number; to: number }) {
        window = o;
        return [];
      },
      toEvidence() {
        return [];
      },
    };
    await investigate(
      { hint: HINT },
      { code: null, db: makeDb(), logs, metrics: metrics as never },
    );
    const at = Date.parse('2026-12-02T00:07:00Z') / 1000;
    expect(window).toEqual({ from: at - 3600, to: at + 3600, signal: expect.anything() });
  });
});
