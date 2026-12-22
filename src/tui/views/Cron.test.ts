import { describe, it, expect, vi, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import React from 'react';
import { render } from 'ink';

// The TUI's cron job detail: its Recent Executions list, rendered by Ink into a fake terminal, with
// the api module mocked. A scheduled run the monthly event quota refused is a finished 'skipped'
// row: errorMessage holds the reason, no response fields, latencyMs null (api PR #226).

const api = vi.hoisted(() => ({ getCronExecutions: vi.fn() }));
vi.mock('../../lib/api.js', () => api);

const { CronView } = await import('./Cron.js');

const REASON = 'Your organization has exceeded its monthly event limit. Please upgrade your plan.';
const JOB = {
  id: 'cron_1', organizationId: 'org_1', name: 'Nightly sync', cronExpression: '0 * * * *',
  timezone: 'UTC', url: 'https://example.com/hook', method: 'POST', timeoutMs: 30000, isActive: 1,
  createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
};
const row = (over: Record<string, unknown>) => ({
  id: 'exec_1', cronJobId: 'cron_1', responseStatus: null, responseBody: null, errorMessage: null,
  latencyMs: null, startedAt: '2026-12-21T12:00:00.000Z', completedAt: '2026-12-21T12:00:00.000Z',
  ...over,
});

// A terminal Ink can draw into and read keys from, wide enough that no line wraps.
function fakeTerminal() {
  const frames: string[] = [];
  const stdout = Object.assign(new EventEmitter(), {
    columns: 200,
    rows: 50,
    isTTY: true,
    write: (chunk: string) => { frames.push(chunk); return true; },
  });
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => {},
    ref: () => {},
    unref: () => {},
  });
  return { stdout, stdin, frames };
}

// Colour codes off, so a line reads as it shows.
const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');

let unmount: (() => void) | undefined;
afterEach(() => {
  unmount?.();
  unmount = undefined;
});

async function renderDetail(executions: unknown[]): Promise<string[]> {
  api.getCronExecutions.mockResolvedValue({ data: { executions } });
  const { stdout, stdin, frames } = fakeTerminal();
  const instance = render(
    React.createElement(CronView, {
      cronJobs: [JOB] as never,
      subView: 'detail:cron_1',
      onNavigate: () => {},
      onRefresh: () => {},
    }),
    { stdout: stdout as never, stdin: stdin as never, debug: true, patchConsole: false, exitOnCtrlC: false },
  );
  unmount = () => instance.unmount();
  // The executions load in an effect; wait for the frame that lists them.
  await vi.waitFor(() => {
    expect(plain(frames.at(-1) ?? '')).toContain('Recent Executions:');
    expect(plain(frames.at(-1) ?? '')).not.toContain('Loading...');
  });
  return plain(frames.at(-1)!).split('\n');
}

const lineWith = (lines: string[], text: string) => lines.find((l) => l.includes(text)) ?? '';

describe('TUI cron detail: Recent Executions', () => {
  it('shows a skipped run with its reason instead of an HTTP status and latency', async () => {
    const lines = await renderDetail([
      row({ id: 'exec_2', status: 'skipped', errorMessage: REASON }),
      row({ id: 'exec_1', status: 'success', responseStatus: 200, latencyMs: 42 }),
    ]);
    const skipped = lineWith(lines, 'skipped');
    expect(skipped).toContain(`not sent: ${REASON}`);
    expect(skipped).not.toContain('HTTP');
    expect(lineWith(lines, 'success')).toMatch(/HTTP 200 +42ms/);
  });

  it('names a missing reason and renders a run with no response or latency', async () => {
    const lines = await renderDetail([
      row({ id: 'exec_2', status: 'skipped', errorMessage: null }),
      row({ id: 'exec_1', status: 'running', completedAt: null }),
    ]);
    expect(lineWith(lines, 'skipped')).toContain('not sent: no reason given');
    expect(lineWith(lines, 'running')).toContain('HTTP -');
  });

  it('keeps the HTTP and latency columns in place across rows', async () => {
    // 09:59 then 10:00 local time (a 12-hour locale drops the hour's zero unless asked), a run
    // with no response, and a status newer than this CLI.
    const nineFiftyNine = new Date(2026, 11, 21, 9, 59, 0).toISOString();
    const ten = new Date(2026, 11, 21, 10, 0, 0).toISOString();
    const lines = await renderDetail([
      row({ id: 'exec_3', status: 'success', responseStatus: 200, latencyMs: 42, startedAt: nineFiftyNine }),
      row({ id: 'exec_2', status: 'failed', latencyMs: 30000, errorMessage: 'timeout', startedAt: ten }),
      row({ id: 'exec_1', status: 'some_future_status', responseStatus: 200, latencyMs: 5, startedAt: ten }),
    ]);
    const rows = [lineWith(lines, 'success'), lineWith(lines, 'failed'), lineWith(lines, 'some_f')];
    expect(rows[2]).toContain('some_f… HTTP');
    for (const r of rows) expect(r.indexOf('HTTP ')).toBe(rows[0].indexOf('HTTP '));
    // Up to the detail box's right border.
    expect(rows.map((r) => r.slice(r.indexOf('HTTP ')).replace(/\s*│\s*$/, ''))).toEqual([
      'HTTP 200 42ms',
      'HTTP -   30000ms',
      'HTTP 200 5ms',
    ]);
  });
});
