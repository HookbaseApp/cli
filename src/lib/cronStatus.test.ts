import { describe, it, expect } from 'vitest';
import {
  CRON_EXECUTION_STATUSES,
  cronExecutionInkColor,
  cronExecutionTone,
  skippedRunReasons,
  summarizeCronExecutions,
} from './cronStatus.js';

const REASON = 'Your organization has exceeded its monthly event limit. Please upgrade your plan.';

describe('cron execution statuses', () => {
  it('lists every status the API writes', () => {
    // sp_cron_create_execution ('running'), sp_cron_update_execution ('success' | 'failed') and
    // recordSkippedRuns ('skipped') in api/src/workers/cron-worker.ts and routes/cron.ts.
    expect([...CRON_EXECUTION_STATUSES].sort()).toEqual(['failed', 'running', 'skipped', 'success']);
  });

  it.each([
    ['success', 'success', 'green'],
    ['failed', 'failure', 'red'],
    ['running', 'in_progress', 'yellow'],
    ['skipped', 'neutral', 'gray'],
    ['some_future_status', 'neutral', 'gray'],
  ] as const)('%s is %s (%s in the TUI)', (status, tone, color) => {
    expect(cronExecutionTone(status)).toBe(tone);
    expect(cronExecutionInkColor(status)).toBe(color);
  });
});

describe('summarizeCronExecutions', () => {
  it('counts skipped runs on their own and averages latency over runs that have one', () => {
    expect(summarizeCronExecutions([
      { status: 'success', latencyMs: 40 },
      { status: 'failed', latency_ms: 80 },
      { status: 'skipped', latencyMs: null },
      { status: 'running', latencyMs: null },
    ])).toEqual({ success: 1, failed: 1, skipped: 1, avgLatencyMs: 60 });
  });

  it('answers 0 latency for no measured run', () => {
    expect(summarizeCronExecutions([{ status: 'skipped', latencyMs: null }]))
      .toEqual({ success: 0, failed: 0, skipped: 1, avgLatencyMs: 0 });
  });
});

describe('skippedRunReasons', () => {
  it('groups skipped runs by reason, in first-seen order, and ignores other statuses', () => {
    const other = 'Your Pay As You Go credit balance is exhausted. Buy another credit pack to keep receiving events.';
    expect(skippedRunReasons([
      { status: 'skipped', errorMessage: REASON },
      { status: 'failed', errorMessage: 'timeout' },
      { status: 'skipped', error_message: other },
      { status: 'skipped', errorMessage: REASON },
    ])).toEqual([
      { reason: REASON, count: 2 },
      { reason: other, count: 1 },
    ]);
  });

  it('makes a reason terminal-safe and names one that is missing', () => {
    expect(skippedRunReasons([
      { status: 'skipped', errorMessage: 'at the \x1b[31mlimit\x1b[0m\n' },
      { status: 'skipped', errorMessage: null },
    ])).toEqual([
      { reason: 'at the limit', count: 1 },
      { reason: 'no reason given', count: 1 },
    ]);
  });
});
