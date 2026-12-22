import { sanitizeTerminalText } from './shadow.js';

/**
 * Every status the API gives a cron execution (cron_executions.status). running: sent, no answer
 * yet. success: the target answered 2xx. failed: it answered otherwise, or not at all. skipped: a
 * scheduled run the organization's monthly event quota refused; it was not sent, errorMessage says
 * why, and it has no response and no latency. A status added later is shown as it comes, neutral.
 */
export const CRON_EXECUTION_STATUSES = ['running', 'success', 'failed', 'skipped'] as const;

/** How a status reads: a skipped run is neither a success nor a failure. */
export type CronExecutionTone = 'success' | 'failure' | 'in_progress' | 'neutral';

export function cronExecutionTone(status: string | null | undefined): CronExecutionTone {
  switch (status) {
    case 'success': return 'success';
    case 'failed': return 'failure';
    // 'pending' is not written for cron executions; kept as the CLI always showed it.
    case 'running':
    case 'pending': return 'in_progress';
    // 'skipped', and any status added later.
    default: return 'neutral';
  }
}

/** The Ink colour for a status in the TUI. */
export function cronExecutionInkColor(status: string | null | undefined): 'green' | 'red' | 'yellow' | 'gray' {
  switch (cronExecutionTone(status)) {
    case 'success': return 'green';
    case 'failure': return 'red';
    case 'in_progress': return 'yellow';
    default: return 'gray';
  }
}

interface ExecutionLike {
  status?: string | null;
  latencyMs?: number | null;
  latency_ms?: number | null;
  errorMessage?: string | null;
  error_message?: string | null;
}

/**
 * Counts for a page of executions. A skipped run counts as neither a success nor a failure, and,
 * having no latency, is left out of the average like any run without one.
 */
export function summarizeCronExecutions(executions: readonly ExecutionLike[]): {
  success: number;
  failed: number;
  skipped: number;
  avgLatencyMs: number;
} {
  let success = 0;
  let failed = 0;
  let skipped = 0;
  let latencyTotal = 0;
  let latencyCount = 0;
  for (const e of executions) {
    if (e.status === 'success') success++;
    else if (e.status === 'failed') failed++;
    else if (e.status === 'skipped') skipped++;
    const latency = e.latencyMs ?? e.latency_ms;
    if (latency) {
      latencyTotal += latency;
      latencyCount++;
    }
  }
  return { success, failed, skipped, avgLatencyMs: latencyCount ? Math.round(latencyTotal / latencyCount) : 0 };
}

/** Why a skipped run was not sent, made terminal-safe. */
export function skippedRunReason(e: ExecutionLike): string {
  return sanitizeTerminalText(e.errorMessage ?? e.error_message) || 'no reason given';
}

/** The page's skipped runs grouped by reason, in the order each reason first appears. */
export function skippedRunReasons(executions: readonly ExecutionLike[]): Array<{ reason: string; count: number }> {
  const counts = new Map<string, number>();
  for (const e of executions) {
    if (e.status !== 'skipped') continue;
    const reason = skippedRunReason(e);
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  return [...counts].map(([reason, count]) => ({ reason, count }));
}
