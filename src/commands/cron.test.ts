import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Cron execution history, follow/watch and trigger output, with the real api module and fetch
// mocked. Wire shape: GET /api/cron/:id/executions answers { executions } from
// fn_cron_get_executions, camelCased (api/src/routes/cron.ts). A scheduled run the monthly event
// quota refused is a finished 'skipped' row: errorMessage holds the reason, no response fields,
// latencyMs null (api PR #226, workers/cron-worker.ts recordSkippedRuns).

vi.mock('../lib/config.js', () => ({
  getApiUrl: () => 'https://api.example.test',
  getAuthToken: () => 'whr_test_key',
  getCurrentOrg: () => null,
  getSessionAccessToken: () => null,
  getSessionRefreshToken: () => null,
  getSessionUser: () => null,
  setSession: () => {},
  clearSession: () => {},
  isAuthenticated: () => true,
  hasSession: () => false,
}));
vi.mock('../lib/requireAuth.js', () => ({ requireAuth: () => {} }));

const out: string[] = [];
const tables: string[][][] = [];
const spinner = { succeed: vi.fn((m: string) => { out.push(m); }), fail: vi.fn((m: string) => { out.push(m); }), stop: vi.fn() };
vi.mock('../lib/logger.js', () => {
  const rec = (m: string) => { out.push(m); };
  // Each colour leaves a marker, so a test can tell which one a status got.
  return {
    success: rec, error: rec, warn: rec, info: rec, log: rec, dim: rec,
    bold: (m: string) => m,
    green: (m: string) => `<green>${m}`,
    red: (m: string) => `<red>${m}`,
    yellow: (m: string) => `<yellow>${m}`,
    blue: (m: string) => `<blue>${m}`,
    cyan: (m: string) => `<cyan>${m}`,
    dimText: (m: string) => `<dim>${m}`,
    spinner: () => spinner,
    table: (_h: string[], rows: string[][]) => { tables.push(rows); },
    box: (title: string, content: string) => { out.push(`[${title}]\n${content}`); },
  };
});

const fetchMock = vi.fn();
const respond = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) });

const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
const cron = await import('./cron.js');
const text = () => out.join('\n');

const REASON = 'Your organization has exceeded its monthly event limit. Please upgrade your plan.';
const SKIPPED = {
  id: 'exec_3', cronJobId: 'cron_1', status: 'skipped',
  responseStatus: null, responseBody: null, errorMessage: REASON, latencyMs: null,
  startedAt: '2026-12-21T12:00:00.000Z', completedAt: '2026-12-21T12:00:00.000Z',
};
const FAILED = {
  id: 'exec_2', cronJobId: 'cron_1', status: 'failed',
  responseStatus: 500, responseBody: 'boom', errorMessage: null, latencyMs: 80,
  startedAt: '2026-12-21T11:00:00.000Z', completedAt: '2026-12-21T11:00:00.080Z',
};
const SUCCESS = {
  id: 'exec_1', cronJobId: 'cron_1', status: 'success',
  responseStatus: 200, responseBody: 'ok', errorMessage: null, latencyMs: 40,
  startedAt: '2026-12-21T10:00:00.000Z', completedAt: '2026-12-21T10:00:00.040Z',
};

beforeEach(() => {
  out.length = 0;
  tables.length = 0;
  logSpy.mockClear();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('cron history', () => {
  it('shows a skipped run as its own neutral state, with the reason', async () => {
    fetchMock.mockResolvedValueOnce(respond(200, { executions: [SKIPPED, FAILED, SUCCESS] }));
    await cron.cronHistoryCommand('cron_1', {});

    const [rows] = tables;
    expect(rows.map((r) => r[1])).toEqual(['<dim>skipped', '<red>failed', '<green>success']);
    // Not sent: no HTTP status and no latency.
    expect(rows[0].slice(2, 4)).toEqual(['-', '-']);
    expect(text()).toContain(`1 skipped run was not sent: ${REASON}`);
  });

  it('counts a skipped run as neither a success nor a failure, and leaves it out of the latency', async () => {
    fetchMock.mockResolvedValueOnce(respond(200, { executions: [SKIPPED, SKIPPED, FAILED, SUCCESS] }));
    await cron.cronHistoryCommand('cron_1', {});
    expect(text()).toContain('Success: 1, Failed: 1, Skipped: 2, Avg Latency: 60ms');
    expect(text()).toContain(`2 skipped runs were not sent: ${REASON}`);
  });

  it('prints no skipped line or count when no run was skipped', async () => {
    fetchMock.mockResolvedValueOnce(respond(200, { executions: [FAILED, SUCCESS] }));
    await cron.cronHistoryCommand('cron_1', {});
    expect(text()).toContain('Success: 1, Failed: 1, Avg Latency: 60ms');
    expect(text()).not.toContain('skipped');
    expect(text()).not.toContain('Skipped');
  });
});

describe('cron follow (watch)', () => {
  it('prints a skipped run as SKIPPED with its reason, not as a pending run or an error', () => {
    cron.printExecution(SKIPPED, 'Nightly sync');
    expect(text()).toContain('<dim>SKIPPED');
    expect(text()).not.toContain('PENDING');
    expect(text()).toContain(`Reason: ${REASON}`);
    expect(text()).not.toContain('Error:');
  });

  it('still prints success, failure and a run in progress as before', () => {
    cron.printExecution(SUCCESS);
    cron.printExecution({ ...FAILED, errorMessage: 'connect ECONNREFUSED' });
    cron.printExecution({ ...SUCCESS, id: 'exec_4', status: 'running', responseStatus: null, latencyMs: null, completedAt: null });
    expect(out[0]).toContain('<green>SUCCESS');
    expect(out[1]).toContain('<red>FAILED');
    expect(out[2]).toContain('<red>Error:');
    expect(out[3]).toContain('<yellow>PENDING');
  });

  it('prints a status added later under its own name, not as PENDING', () => {
    cron.printExecution({ ...SUCCESS, status: 'some_future_status' });
    expect(text()).toContain('SOME_FUTURE_STATUS');
    expect(text()).not.toContain('PENDING');
  });
});
