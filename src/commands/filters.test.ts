import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';

// Command -> wire -> display for `filters`, with the real api module and fetch mocked.
// Wire shapes: api/src/routes/filters.ts (origin/main, 2026-12-22): PATCH takes camelCase name,
// description, conditions, logic and isActive (a boolean, else 400) and answers { success: true };
// GET list/detail send conditions as JSON text (fn_filter_get returns conditions::text).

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

const prompts = { input: vi.fn(), confirm: vi.fn(), select: vi.fn(), number: vi.fn() };
vi.mock('@inquirer/prompts', () => prompts);
vi.mock('../lib/requireAuth.js', () => ({ requireAuth: () => {} }));
vi.mock('../lib/advanced.js', () => ({
  askAdvanced: vi.fn(async () => false),
  gatedPrompt: vi.fn(async () => {}),
  ensureFeature: vi.fn(() => true),
  loadFeatures: vi.fn(async () => {}),
  featureEnabled: vi.fn(() => true),
}));

const out: string[] = [];
const rows: string[][] = [];
let tableHeaders: string[] = [];
const spinner = { succeed: vi.fn((m: string) => { out.push(m); }), fail: vi.fn((m: string) => { out.push(m); }), stop: vi.fn() };
vi.mock('../lib/logger.js', () => {
  const rec = (m: string) => { out.push(m); };
  const id = (m: string) => m;
  return {
    success: rec, error: rec, warn: rec, info: rec, log: rec, dim: rec,
    bold: id, green: id, red: id, yellow: id, blue: id, cyan: id, dimText: id,
    spinner: () => spinner,
    table: (headers: string[], r: string[][]) => { tableHeaders = headers; rows.push(...r); },
    box: (title: string, content: string) => { out.push(`[${title}]\n${content}`); },
  };
});

const fetchMock = vi.fn();
const respond = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) });

function call(n = 0) {
  const [url, init] = fetchMock.mock.calls[n];
  return {
    url: new URL(url as string),
    method: init.method as string,
    body: init.body ? JSON.parse(init.body as string) : undefined,
  };
}

const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
const filters = await import('./filters.js');
const routes = await import('./routes.js');
const api = await import('../lib/api.js');
const { registerFiltersCommands } = await import('./groups/inbound.js');
const text = () => out.join('\n');

async function run(...args: string[]): Promise<void> {
  const program = new Command();
  program.exitOverride();
  registerFiltersCommands(program);
  await program.parseAsync(['filters', ...args], { from: 'user' });
}

const STORED = {
  id: 'f1',
  name: 'Paid only',
  slug: 'paid-only',
  description: null,
  conditions: '[{"field":"data.status","operator":"equals","value":"paid"},{"field":"amount","operator":"exists"}]',
  logic: 'AND',
  isActive: true,
};

beforeEach(() => {
  out.length = 0;
  rows.length = 0;
  tableHeaders = [];
  logSpy.mockClear();
  fetchMock.mockReset();
  for (const fn of Object.values(prompts)) fn.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('updateFilter wire shape', () => {
  it('sends camelCase fields, isActive as a boolean, and nothing it was not given', async () => {
    fetchMock.mockResolvedValueOnce(respond(200, { success: true }));
    const result = await api.updateFilter('f1', { isActive: false });
    const { url, method, body } = call();
    expect(method).toBe('PATCH');
    expect(url.pathname).toBe('/api/filters/f1');
    expect(body).toEqual({ isActive: false });
    expect(result.data).toEqual({ success: true });
  });

  it('sends name, description, logic and conditions as given', async () => {
    fetchMock.mockResolvedValueOnce(respond(200, { success: true }));
    await api.updateFilter('f1', {
      name: 'N', description: '', logic: 'OR',
      conditions: [{ field: 'type', operator: 'equals', value: 'x' }], isActive: true,
    });
    expect(call().body).toEqual({
      name: 'N', description: '', logic: 'OR',
      conditions: [{ field: 'type', operator: 'equals', value: 'x' }], isActive: true,
    });
    expect(call().body).not.toHaveProperty('is_active');
  });
});

describe('createFilter wire shape', () => {
  it('sends the description and never isActive', async () => {
    fetchMock.mockResolvedValueOnce(respond(200, { filter: { id: 'f2', name: 'N', isActive: true } }));
    await api.createFilter({ name: 'N', description: 'Only paid', logic: 'AND', conditions: [{ field: 'a', operator: 'exists' }] });
    expect(call().body).toEqual({ name: 'N', description: 'Only paid', logic: 'AND', conditions: [{ field: 'a', operator: 'exists' }] });
  });

  it('filters create passes -d through (it used to be dropped)', async () => {
    fetchMock.mockResolvedValueOnce(respond(200, { filter: { id: 'f2', name: 'N', isActive: true } }));
    await run('create', '-n', 'N', '-d', 'Only paid', '--condition', 'data.status:equals:paid');
    expect(call().body).toMatchObject({ name: 'N', description: 'Only paid', conditions: [{ field: 'data.status', operator: 'equals', value: 'paid' }] });
  });

  it('filters create refuses a malformed --condition instead of saving the filter without it', async () => {
    await run('create', '-n', 'N', '--condition', 'data.status:equals:paid', '--condition', 'amount:bigger:5');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(text()).toMatch(/--condition "amount:bigger:5": operator must be one of/);
  });
});

describe('filterConditionsOf / isFilterActive', () => {
  it('reads conditions sent as JSON text or as an array', () => {
    expect(api.filterConditionsOf({ conditions: STORED.conditions })).toHaveLength(2);
    expect(api.filterConditionsOf({ conditions: [{ field: 'a', operator: 'exists' }] })).toHaveLength(1);
    expect(api.filterConditionsOf({ conditions: 'not json' })).toEqual([]);
    expect(api.filterConditionsOf({ conditions: '{"a":1}' })).toEqual([]);
  });

  it('counts only an explicit false as off', () => {
    expect(api.isFilterActive({ isActive: true })).toBe(true);
    expect(api.isFilterActive({ isActive: null })).toBe(true);
    expect(api.isFilterActive({})).toBe(true);
    expect(api.isFilterActive({ isActive: false })).toBe(false);
  });
});

describe('filters update', () => {
  it('--inactive sends isActive false and says what turning it off does', async () => {
    fetchMock.mockResolvedValueOnce(respond(200, { success: true }));
    await run('update', 'paid-only', '--inactive');
    expect(call().url.pathname).toBe('/api/filters/paid-only');
    expect(call().body).toEqual({ isActive: false });
    expect(text()).toContain('Filter turned off');
    expect(text()).toContain(filters.FILTER_OFF_EFFECT);
  });

  it('--active sends isActive true', async () => {
    fetchMock.mockResolvedValueOnce(respond(200, { success: true }));
    await run('update', 'f1', '--active');
    expect(call().body).toEqual({ isActive: true });
    expect(text()).toContain('Filter turned on');
  });

  it('refuses --active with --inactive, and no flags at all, without calling the API', async () => {
    await run('update', 'f1', '--active', '--inactive');
    await run('update', 'f1');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(text()).toContain('Use either --active or --inactive, not both.');
    expect(text()).toContain('No updates specified');
  });

  it('--condition replaces the conditions; a malformed one is an error', async () => {
    fetchMock.mockResolvedValueOnce(respond(200, { success: true }));
    await run('update', 'f1', '--condition', 'type:equals:order.created', '--condition', 'amount:greater_than:10', '--logic', 'or');
    expect(call().body).toEqual({
      logic: 'OR',
      conditions: [
        { field: 'type', operator: 'equals', value: 'order.created' },
        { field: 'amount', operator: 'greater_than', value: '10' },
      ],
    });
    fetchMock.mockReset();
    await run('update', 'f1', '--condition', 'nofield');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(text()).toContain('--condition "nofield" must be field:operator:value');
  });

  it('turning on a filter whose saved conditions now fail says to send new ones', async () => {
    fetchMock.mockResolvedValueOnce(respond(400, { error: 'saved conditions[0].value: pattern may backtrack', code: 'REGEX_UNSAFE' }));
    await run('update', 'f1', '--active');
    expect(text()).toContain('Failed to update filter');
    expect(text()).toContain('Pass new conditions with --condition along with --active.');
  });

  it('--json re-reads the filter, since PATCH answers { success: true }', async () => {
    fetchMock
      .mockResolvedValueOnce(respond(200, { success: true }))
      .mockResolvedValueOnce(respond(200, { filter: { ...STORED, isActive: false } }));
    await run('update', 'f1', '--inactive', '--json');
    expect(call(1).method).toBe('GET');
    expect(call(1).url.pathname).toBe('/api/filters/f1');
    expect(JSON.parse(logSpy.mock.calls[0][0] as string)).toMatchObject({ id: 'f1', isActive: false });
  });
});

describe('filters list / get', () => {
  it('list shows a Status column and counts conditions sent as JSON text', async () => {
    fetchMock.mockResolvedValueOnce(respond(200, {
      filters: [STORED, { ...STORED, id: 'f2', name: 'Off one', isActive: false }],
      pagination: { total: 2, page: 1, pageSize: 100 },
    }));
    await filters.filtersListCommand({});
    expect(tableHeaders).toEqual(['ID', 'Name', 'Status', 'Logic', 'Conditions']);
    expect(rows).toEqual([
      ['f1', 'Paid only', 'active', 'AND', '2'],
      ['f2', 'Off one', 'inactive', 'AND', '2'],
    ]);
  });

  it('get prints each condition (not one line per character of the JSON text) and the status', async () => {
    fetchMock.mockResolvedValueOnce(respond(200, { filter: { ...STORED, isActive: false } }));
    await filters.filtersGetCommand('f1', {});
    const t = text();
    expect(t).toContain('Status:      inactive');
    expect(t).toContain('  data.status equals paid');
    expect(t).toContain('  amount exists');
    expect(t).not.toContain('undefined');
    expect(t).toContain('--active');
  });
});

describe('routes create --filter', () => {
  function serve(filter: Record<string, unknown>) {
    fetchMock.mockImplementation(async (url: string, init: { method: string }) => {
      const path = new URL(url).pathname;
      if (init.method === 'GET' && path === '/api/sources') return respond(200, { sources: [{ id: 'src_1', name: 'Stripe', slug: 'stripe' }], pagination: { total: 1 } });
      if (init.method === 'GET' && path === '/api/destinations') return respond(200, { destinations: [{ id: 'dst_1', name: 'Prod', slug: 'prod', url: 'https://p' }], pagination: { total: 1 } });
      if (init.method === 'GET' && path === '/api/filters') return respond(200, { filters: [filter], pagination: { total: 1 } });
      if (init.method === 'POST' && path === '/api/routes') return respond(201, { route: { id: 'rt_1', name: 'R', priority: 0, sourceId: 'src_1', destinationId: 'dst_1', filterId: 'f1' } });
      throw new Error(`unexpected ${init.method} ${path}`);
    });
  }

  it('warns that a route on a filter that is off forwards every event', async () => {
    serve({ ...STORED, isActive: false });
    await routes.routesCreateCommand({ name: 'R', source: 'stripe', destination: 'prod', filter: 'paid-only', yes: true });
    expect(text()).toContain('Filter "paid-only" is off: the route forwards every event that passes its schema');
  });

  it('says nothing for a filter that is on', async () => {
    serve(STORED);
    await routes.routesCreateCommand({ name: 'R', source: 'stripe', destination: 'prod', filter: 'paid-only', yes: true });
    const posted = fetchMock.mock.calls.map((_, i) => call(i)).find((c) => c.method === 'POST');
    expect(posted?.body).toMatchObject({ filterId: 'f1' });
    expect(text()).not.toContain('is off');
  });
});
