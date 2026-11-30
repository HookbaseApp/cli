import type { CaseResult } from '../runner.js';

export interface RunSummary {
  total: number;
  passed: number;
  failed: number;
  errors: number;
  skipped: number;
  durationMs: number;
}

export function summarize(results: CaseResult[], durationMs: number): RunSummary {
  const count = (o: CaseResult['outcome']): number => results.filter((r) => r.outcome === o).length;
  return { total: results.length, passed: count('passed'), failed: count('failed'), errors: count('error'), skipped: count('skipped'), durationMs };
}

/** The destination a fixture belongs to, for grouping. */
export function suiteName(r: CaseResult): string {
  const o = r.case.fixture.origin;
  return o.destination?.slug ?? o.destination?.name ?? 'fixtures';
}

/** The report as `--json` prints it. Response excerpts are left out of it. */
export function jsonReport(results: CaseResult[], summary: RunSummary, target: string): unknown {
  return {
    target,
    summary,
    results: results.map((r) => ({
      file: r.case.rel,
      destination: suiteName(r),
      eventType: r.case.fixture.origin.eventType,
      eventId: r.case.fixture.origin.eventId,
      outcome: r.outcome,
      method: r.method,
      url: r.url,
      status: r.status,
      latencyMs: r.latencyMs,
      failures: r.failures,
    })),
  };
}
