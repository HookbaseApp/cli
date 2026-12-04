import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';

// Shadow traffic (api B6, migration 0153) across destinations, routes, the shadow log and replay,
// with the real api module and fetch mocked. Wire shapes: api/src/routes/{destinations,routes}.ts
// and utils/shadowApi.ts (origin/main, 2026-12-04).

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

const prompts = { input: vi.fn(), confirm: vi.fn(), select: vi.fn(), checkbox: vi.fn(), number: vi.fn(), editor: vi.fn() };
vi.mock('@inquirer/prompts', () => prompts);
vi.mock('../lib/requireAuth.js', () => ({ requireAuth: () => {} }));
const advanced = {
  askAdvanced: vi.fn(async () => false),
  gatedPrompt: vi.fn(async () => {}),
  ensureFeature: vi.fn((_key: string, _label: string) => true),
  loadFeatures: vi.fn(async () => {}),
  featureEnabled: vi.fn(() => true),
};
vi.mock('../lib/advanced.js', () => advanced);

const out: string[] = [];
const tables: Array<{ headers: string[]; rows: string[][] }> = [];
const spinner = { succeed: vi.fn((m: string) => { out.push(m); }), fail: vi.fn((m: string) => { out.push(m); }), stop: vi.fn() };
vi.mock('../lib/logger.js', () => {
  const rec = (m: string) => { out.push(m); };
  const id = (m: string) => m;
  return {
    success: rec, error: rec, warn: rec, info: rec, log: rec, dim: rec,
    bold: id, green: id, red: id, yellow: id, blue: id, cyan: id, dimText: id,
    spinner: () => spinner,
    table: (headers: string[], rows: string[][]) => { tables.push({ headers, rows }); },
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
const calls = () => fetchMock.mock.calls.map((_, i) => call(i));

const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
const destinations = await import('./destinations.js');
const routes = await import('./routes.js');
const deliveries = await import('./deliveries.js');
const { registerRoutesCommands, registerDestinationsCommands } = await import('./groups/inbound.js');
const text = () => out.join('\n');
const printedJson = () => JSON.parse(logSpy.mock.calls[logSpy.mock.calls.length - 1][0] as string);

beforeEach(() => {
  out.length = 0;
  tables.length = 0;
  logSpy.mockClear();
  fetchMock.mockReset();
  for (const fn of Object.values(prompts)) fn.mockReset();
  advanced.ensureFeature.mockClear();
  advanced.ensureFeature.mockImplementation(() => true);
  advanced.loadFeatures.mockClear();
  process.exitCode = undefined;
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  process.exitCode = undefined;
});

describe('destinations create --shadow', () => {
  const created = { id: 'dst_s', name: 'Staging', slug: 'staging', type: 'http', url: 'https://staging.example.test/hook', method: 'POST', purpose: 'shadow', signingSecret: 'whsec_x' };

  it('sends purpose shadow, checks the plan, and says how to route to it', async () => {
    fetchMock.mockResolvedValueOnce(respond(201, { destination: created }));
    await destinations.destinationsCreateCommand({ name: 'Staging', url: 'https://staging.example.test/hook', shadow: true, yes: true });
    expect(call(0).method).toBe('POST');
    expect(call(0).url.pathname).toBe('/api/destinations');
    expect(call(0).body).toMatchObject({ name: 'Staging', url: 'https://staging.example.test/hook', type: 'http', purpose: 'shadow' });
    expect(call(0).body.useStaticIp).toBeUndefined();
    expect(advanced.ensureFeature).toHaveBeenCalledWith('shadow_routes', 'Shadow traffic');
    expect(text()).toContain('Purpose: shadow');
    expect(text()).toContain('hookbase inbound routes create --source <source> --destination staging --sample-rate 5%');
  });

  it('leaves purpose out without --shadow', async () => {
    fetchMock.mockResolvedValueOnce(respond(201, { destination: { ...created, purpose: 'live' } }));
    await destinations.destinationsCreateCommand({ name: 'Prod', url: 'https://x.example.test', yes: true });
    expect(call(0).body).not.toHaveProperty('purpose');
    expect(text()).not.toContain('Purpose:');
    expect(advanced.ensureFeature).not.toHaveBeenCalled();
  });

  it('refuses a non-http --type or --static-ip before any call', async () => {
    await destinations.destinationsCreateCommand({ name: 'S', shadow: true, type: 'sqs', yes: true });
    expect(text()).toMatch(/--shadow makes an HTTP destination, so it can't be combined with --type sqs/);
    await destinations.destinationsCreateCommand({ name: 'S', shadow: true, type: 'bridge', eventType: 'x', yes: true });
    expect(text()).toMatch(/--type bridge/);
    await destinations.destinationsCreateCommand({ name: 'S', url: 'https://x.example.test', shadow: true, staticIp: true, yes: true });
    expect(text()).toMatch(/--shadow can't be combined with --static-ip/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('accepts --type http and --no-static-ip', async () => {
    fetchMock.mockResolvedValueOnce(respond(201, { destination: created }));
    await destinations.destinationsCreateCommand({ name: 'S', url: 'https://x.example.test', shadow: true, type: 'http', staticIp: false, yes: true });
    expect(call(0).body).toMatchObject({ purpose: 'shadow', type: 'http', useStaticIp: false });
  });

  it('stops when the plan lacks shadow traffic', async () => {
    advanced.ensureFeature.mockImplementation((key: string) => key !== 'shadow_routes');
    await destinations.destinationsCreateCommand({ name: 'S', url: 'https://x.example.test', shadow: true, yes: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('maps the API refusals to plain messages', async () => {
    fetchMock.mockResolvedValueOnce(respond(400, { error: 'No tunnel "dev" in this organization. A shadow destination can point at one of your own tunnels.', code: 'SHADOW_TUNNEL_NOT_FOUND' }));
    await destinations.destinationsCreateCommand({ name: 'S', url: 'https://api.example.test/t/dev/hook', shadow: true, yes: true });
    expect(text()).toContain('Run "hookbase tunnels list" to see yours.');

    fetchMock.mockResolvedValueOnce(respond(403, { error: 'Shadow destinations are only available on Pro and Business plans. Please upgrade to send shadow traffic.', code: 'FEATURE_DISABLED' }));
    await destinations.destinationsCreateCommand({ name: 'S', url: 'https://x.example.test', shadow: true, yes: true });
    expect(text()).toContain('Shadow destinations are only available on Pro and Business plans.');
  });

  it('--json passes the destination through, purpose included', async () => {
    fetchMock.mockResolvedValueOnce(respond(201, { destination: created }));
    await destinations.destinationsCreateCommand({ name: 'S', url: 'https://x.example.test', shadow: true, yes: true, json: true });
    expect(printedJson()).toMatchObject({ id: 'dst_s', purpose: 'shadow' });
  });

  it('the wizard asks neither static IP nor type for a shadow destination', async () => {
    advanced.askAdvanced.mockResolvedValueOnce(true);
    prompts.confirm.mockResolvedValue(false);
    prompts.select.mockResolvedValue('none');
    prompts.number.mockResolvedValue(undefined);
    advanced.gatedPrompt.mockClear();
    fetchMock.mockResolvedValueOnce(respond(201, { destination: created }));
    await destinations.destinationsCreateCommand({ name: 'S', url: 'https://x.example.test', method: 'POST', shadow: true });
    const gated = advanced.gatedPrompt.mock.calls.map((c) => (c as unknown[])[0]);
    expect(gated).toContain('throttling');
    expect(gated).not.toContain('static_ip');
    expect(prompts.select.mock.calls.map((c) => c[0].message)).not.toContain('Destination type:');
    expect(call(0).body.purpose).toBe('shadow');
  });
});

describe('destinations list / get / update', () => {
  it('list has a Purpose column; a destination without one reads live', async () => {
    fetchMock.mockResolvedValueOnce(respond(200, {
      destinations: [
        { id: 'd1', name: 'Prod', slug: 'prod', type: 'http', url: 'https://p', purpose: 'live', isActive: true },
        { id: 'd2', name: 'Stg', slug: 'stg', type: 'http', url: 'https://s', purpose: 'shadow', isActive: true },
        { id: 'd3', name: 'Old', slug: 'old', type: 'http', url: 'https://o', isActive: true },
      ],
      pagination: { total: 3 },
    }));
    await destinations.destinationsListCommand({});
    const { headers, rows } = tables[0];
    const col = headers.indexOf('Purpose');
    expect(col).toBeGreaterThan(-1);
    expect(rows.map((r) => r[col])).toEqual(['live', 'shadow', 'live']);
  });

  it('get prints a Purpose line', async () => {
    fetchMock.mockResolvedValueOnce(respond(200, { destination: { id: 'd2', name: 'Stg', slug: 'stg', type: 'http', url: 'https://s', method: 'POST', purpose: 'shadow' } }));
    await destinations.destinationsGetCommand('d2', {});
    expect(text()).toMatch(/Purpose: +shadow/);
    fetchMock.mockResolvedValueOnce(respond(200, { destination: { id: 'd1', name: 'Prod', slug: 'prod', type: 'http', url: 'https://p', method: 'POST', purpose: 'live' } }));
    await destinations.destinationsGetCommand('d1', {});
    expect(text()).toMatch(/Purpose: +live/);
  });

  it('update never sends purpose and has no flag for it', async () => {
    fetchMock.mockResolvedValueOnce(respond(400, { error: "A shadow destination can't use a static IP", code: 'SHADOW_STATIC_IP_UNSUPPORTED' }));
    await destinations.destinationsUpdateCommand('d2', { staticIp: true, name: 'n' });
    expect(call(0).method).toBe('PATCH');
    expect(call(0).body).not.toHaveProperty('purpose');
    expect(text()).toContain("A shadow destination can't use a static IP. Leave out --static-ip.");

    const program = new Command().exitOverride();
    registerDestinationsCommands(program);
    const update = program.commands.find((c) => c.name() === 'destinations')!.commands.find((c) => c.name() === 'update')!;
    expect(update.options.map((o) => o.long)).not.toEqual(expect.arrayContaining(['--shadow']));
    expect(update.options.some((o) => /purpose/.test(o.long ?? ''))).toBe(false);
  });
});

describe('routes create --sample-rate', () => {
  const sources = [{ id: 'src_1', name: 'Stripe', slug: 'stripe' }];
  const dests = [
    { id: 'dst_live', name: 'Prod', slug: 'prod', url: 'https://p', purpose: 'live' },
    { id: 'dst_shadow', name: 'Staging', slug: 'staging', url: 'https://s', purpose: 'shadow' },
    { id: 'dst_old', name: 'Old', slug: 'old', url: 'https://o' },
  ];
  // Answer by URL: sources and destinations are fetched in parallel.
  function serve(post: { status: number; body: unknown } = { status: 201, body: { route: { id: 'rt_1', name: 'R', priority: 0, sourceId: 'src_1', destinationId: 'dst_shadow', mode: 'shadow', sampleRate: 0.05 } } }) {
    fetchMock.mockImplementation(async (url: string, init: { method: string }) => {
      const path = new URL(url).pathname;
      if (init.method === 'GET' && path === '/api/sources') return respond(200, { sources, pagination: { total: sources.length } });
      if (init.method === 'GET' && path === '/api/destinations') return respond(200, { destinations: dests, pagination: { total: dests.length } });
      if (init.method === 'POST' && path === '/api/routes') return respond(post.status, post.body);
      throw new Error(`unexpected ${init.method} ${path}`);
    });
  }
  const posted = () => calls().find((c) => c.method === 'POST');

  it('sends a percentage as a fraction and shows the mode', async () => {
    serve();
    await routes.routesCreateCommand({ name: 'R', source: 'stripe', destination: 'staging', sampleRate: '5%', yes: true });
    expect(posted()!.body).toMatchObject({ destinationId: 'dst_shadow', sampleRate: 0.05 });
    expect(advanced.ensureFeature).toHaveBeenCalledWith('shadow_routes', 'Shadow traffic');
    expect(text()).toContain('Mode:        Shadow · 5%');
    expect(text()).toContain('hookbase inbound routes shadow-log rt_1');
  });

  it('accepts a fraction and leaves sampleRate out when not given', async () => {
    serve();
    await routes.routesCreateCommand({ name: 'R', source: 'stripe', destination: 'staging', sampleRate: '0.25', yes: true });
    expect(posted()!.body.sampleRate).toBe(0.25);
    fetchMock.mockReset();
    serve();
    await routes.routesCreateCommand({ name: 'R', source: 'stripe', destination: 'staging', yes: true });
    expect(posted()!.body).not.toHaveProperty('sampleRate');
  });

  it('refuses a bad rate before any call', async () => {
    serve();
    await routes.routesCreateCommand({ name: 'R', source: 'stripe', destination: 'staging', sampleRate: '5', yes: true });
    expect(text()).toContain('Did you mean 5%?');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses --sample-rate on a live destination, without posting', async () => {
    serve();
    await routes.routesCreateCommand({ name: 'R', source: 'stripe', destination: 'prod', sampleRate: '5%', yes: true });
    expect(text()).toMatch(/--sample-rate applies only to a route to a shadow destination, and "Prod" is live/);
    expect(posted()).toBeUndefined();
  });

  it('leaves a destination without a purpose to the API, and maps its answer', async () => {
    serve({ status: 400, body: { error: 'sampleRate applies only to a route to a shadow destination; a live route delivers every matching event', code: 'SAMPLE_RATE_NOT_ALLOWED' } });
    await routes.routesCreateCommand({ name: 'R', source: 'stripe', destination: 'old', sampleRate: '5%', yes: true });
    expect(posted()!.body.sampleRate).toBe(0.05);
    expect(text()).toContain('--sample-rate applies only to a route to a shadow destination; a live route delivers every matching event.');
  });

  it('refuses --failover on a shadow route and a shadow failover target on a live one', async () => {
    serve();
    await routes.routesCreateCommand({ name: 'R', source: 'stripe', destination: 'staging', failover: 'prod', yes: true });
    expect(text()).toMatch(/"Staging" is a shadow destination, and a shadow route can't have failover destinations/);
    expect(posted()).toBeUndefined();

    await routes.routesCreateCommand({ name: 'R', source: 'stripe', destination: 'prod', failover: 'staging', yes: true });
    expect(text()).toMatch(/Failover destination "staging" is a shadow destination/);
    expect(posted()).toBeUndefined();
  });

  it('warns that circuit and notification flags do nothing on a shadow route', async () => {
    serve();
    await routes.routesCreateCommand({ name: 'R', source: 'stripe', destination: 'staging', circuitFailures: '3', notifyEmails: 'a@example.test', yes: true });
    expect(text()).toMatch(/--circuit-failures, --notify-emails have no effect on a shadow route/);
    expect(posted()).toBeDefined();
  });

  it('notes a rate it rounded, but not in --json output', async () => {
    serve();
    await routes.routesCreateCommand({ name: 'R', source: 'stripe', destination: 'staging', sampleRate: '0.12344', yes: true });
    expect(posted()!.body.sampleRate).toBe(0.1234);
    expect(text()).toContain('Sample rate rounded to 12.34%');
    out.length = 0;
    fetchMock.mockReset();
    serve();
    await routes.routesCreateCommand({ name: 'R', source: 'stripe', destination: 'staging', sampleRate: '0.12344', yes: true, json: true });
    expect(text()).not.toContain('rounded');
    expect(printedJson()).toMatchObject({ mode: 'shadow', sampleRate: 0.05 });
  });

  it('asks for the rate interactively for a shadow destination, marked in the picker', async () => {
    serve();
    prompts.input.mockResolvedValueOnce('R').mockResolvedValueOnce('10%');
    prompts.select.mockResolvedValueOnce('src_1').mockResolvedValueOnce('dst_shadow');
    prompts.confirm.mockResolvedValue(true);
    prompts.confirm.mockResolvedValueOnce(false); // custom priority?
    await routes.routesCreateCommand({});
    const destChoices = prompts.select.mock.calls[1][0].choices.map((c: { name: string }) => c.name);
    expect(destChoices).toEqual(['Prod (https://p)', 'Staging (https://s) [shadow]', 'Old (https://o)']);
    const ratePrompt = prompts.input.mock.calls[1][0];
    expect(ratePrompt.default).toBe('100%');
    expect(ratePrompt.validate('5')).toMatch(/Did you mean 5%\?/);
    expect(ratePrompt.validate('5%')).toBe(true);
    expect(posted()!.body.sampleRate).toBe(0.1);
  });
});

describe('routes update --sample-rate', () => {
  it('sends the fraction', async () => {
    fetchMock.mockResolvedValueOnce(respond(200, { success: true }));
    await routes.routesUpdateCommand('rt_1', { sampleRate: '2.5%' });
    expect(call(0).method).toBe('PATCH');
    expect(call(0).body).toEqual({ sampleRate: 0.025 });
    expect(text()).toContain('Route updated');
  });

  it('refuses a bad rate before any call', async () => {
    await routes.routesUpdateCommand('rt_1', { sampleRate: '150%' });
    expect(text()).toMatch(/out of range/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('maps the API refusals', async () => {
    fetchMock.mockResolvedValueOnce(respond(400, { error: 'sampleRate applies only ...', code: 'SAMPLE_RATE_NOT_ALLOWED' }));
    await routes.routesUpdateCommand('rt_1', { sampleRate: '5%' });
    expect(text()).toContain('--sample-rate applies only to a route to a shadow destination');
    fetchMock.mockResolvedValueOnce(respond(409, { error: "A route can't move ...", code: 'ROUTE_PURPOSE_CONFLICT' }));
    await routes.routesUpdateCommand('rt_1', { destination: 'dst_live' });
    expect(text()).toContain("A route can't move between a live and a shadow destination. Create a new route to the other destination instead.");
  });

  it('names --sample-rate when nothing is given', async () => {
    await routes.routesUpdateCommand('rt_1', {});
    expect(text()).toContain('--sample-rate');
  });
});

describe('routes list / get', () => {
  it('list shows the mode and no circuit for a shadow route', async () => {
    fetchMock.mockResolvedValueOnce(respond(200, {
      routes: [
        { id: 'r1', name: 'Live', isActive: true, priority: 0, mode: 'live', sampleRate: null, circuitState: 'closed' },
        { id: 'r2', name: 'Shadow', isActive: true, priority: 0, mode: 'shadow', sampleRate: 0.05, circuitState: 'closed' },
        { id: 'r3', name: 'Old', isActive: true, priority: 0, circuitState: 'open' },
      ],
      pagination: { total: 3 },
    }));
    await routes.routesListCommand({});
    const { headers, rows } = tables[0];
    const mode = headers.indexOf('Mode');
    const circuit = headers.indexOf('Circuit');
    expect(rows.map((r) => r[mode])).toEqual(['Live', 'Shadow · 5%', 'Live']);
    expect(rows.map((r) => r[circuit])).toEqual(['closed', '-', 'open']);
  });

  it('get shows mode, sample rate and the shadow-log hint, without the circuit rows', async () => {
    fetchMock.mockResolvedValueOnce(respond(200, { route: { id: 'r2', name: 'Shadow', isActive: true, priority: 0, mode: 'shadow', sampleRate: 0.0001, circuitState: 'closed', holdOnCircuitOpen: true, heldCount: 0 } }));
    await routes.routesGetCommand('r2', {});
    expect(text()).toMatch(/Mode: +shadow/);
    expect(text()).toContain('Sample Rate: 0.01% of matching events');
    expect(text()).toContain('hookbase inbound routes shadow-log r2');
    expect(text()).not.toContain('On Open:');
    expect(text()).not.toContain('Circuit:');
  });

  it('get on a live route keeps the circuit rows', async () => {
    fetchMock.mockResolvedValueOnce(respond(200, { route: { id: 'r1', name: 'Live', isActive: true, priority: 0, mode: 'live', sampleRate: null, circuitState: 'closed' } }));
    await routes.routesGetCommand('r1', {});
    expect(text()).toMatch(/Mode: +live/);
    expect(text()).not.toContain('Sample Rate:');
    expect(text()).toContain('On Open:');
  });
});

describe('routes shadow-log', () => {
  const entry = (over: Record<string, unknown> = {}) => ({
    id: 'sd_1', eventId: 'evt_1', routeId: 'rt_1', destinationId: 'dst_shadow', status: 'delivered', reason: null,
    statusCode: 200, latencyMs: 42, error: null, responseExcerpt: null, scrubbedValues: 3,
    createdAt: '2026-12-04T10:00:00.123Z', completedAt: '2026-12-04T10:00:00.200Z', ...over,
  });

  it('asks for the route\'s log with limit and cursor, and passes nextCursor through in JSON', async () => {
    fetchMock.mockResolvedValueOnce(respond(200, { shadowDeliveries: [entry()], nextCursor: 'k1.abc' }));
    await routes.routesShadowLogCommand('rt_1', { limit: '10', cursor: 'k0+/=', json: true });
    expect(call(0).method).toBe('GET');
    expect(call(0).url.pathname).toBe('/api/routes/rt_1/shadow-deliveries');
    expect(call(0).url.searchParams.get('limit')).toBe('10');
    expect(call(0).url.searchParams.get('cursor')).toBe('k0+/=');
    expect(printedJson()).toEqual({ shadowDeliveries: [entry()], nextCursor: 'k1.abc' });
  });

  it('leaves limit and cursor out by default; JSON nextCursor is null at the end', async () => {
    fetchMock.mockResolvedValueOnce(respond(200, { shadowDeliveries: [], nextCursor: null }));
    await routes.routesShadowLogCommand('rt_1', { json: true });
    expect(call(0).url.search).toBe('');
    expect(printedJson()).toEqual({ shadowDeliveries: [], nextCursor: null });
  });

  it('prints a table with plain reasons and terminal-safe receiver text', async () => {
    fetchMock.mockResolvedValueOnce(respond(200, {
      shadowDeliveries: [
        entry({ id: 'sd_2', eventId: 'evt_2', status: 'failed', reason: 'http_status', statusCode: 500, latencyMs: 120, error: 'HTTP 500',
          responseExcerpt: '\x1b[2J\x1b]0;owned\x07{"error":\r\n"boom"}\u202e', scrubbedValues: 0 }),
        entry({ id: 'sd_3', eventId: 'evt_3', status: 'skipped', reason: 'paused', statusCode: null, latencyMs: null, scrubbedValues: null }),
        entry({ id: 'sd_4', eventId: 'evt_4', status: 'unknown', reason: null, statusCode: null, latencyMs: null }),
        entry({ id: 'sd_5', eventId: 'evt_5', status: 'failed', reason: 'timeout', statusCode: null, latencyMs: 10000, error: 'x'.repeat(80) }),
      ],
      nextCursor: 'k2',
    }));
    await routes.routesShadowLogCommand('rt_1', {});
    const { headers, rows } = tables[0];
    expect(headers).toEqual(['Time', 'Event', 'Status', 'Reason', 'HTTP', 'Latency', 'Scrubbed', 'Detail']);
    expect(rows[0].slice(1)).toEqual(['evt_2', 'failed', 'Receiver answered with a non-2xx status', '500', '120ms', '0', '{"error": "boom"}']);
    expect(rows[1].slice(1)).toEqual(['evt_3', 'skipped', 'Route paused after a recent failure', '-', '-', '-', '-']);
    expect(rows[2].slice(3)).toEqual(['Outcome not recorded', '-', '-', '3', '-']);
    expect(rows[3][7]).toBe(`${'x'.repeat(39)}…`);
    expect(rows[0][0]).toBe(new Date('2026-12-04T10:00:00.123Z').toLocaleString());
    for (const row of rows) for (const cell of row) expect(cell).not.toMatch(/[\x00-\x1f\x7f-\x9f\u202e]/);
    expect(text()).toContain('4 entries, newest first. Full responses and errors: --json');
    expect(text()).toContain('More available: add --cursor k2');
    expect(process.exitCode).toBeUndefined();
  });

  it('--all follows the cursor in pages of 100', async () => {
    fetchMock
      .mockResolvedValueOnce(respond(200, { shadowDeliveries: [entry({ id: 'a' })], nextCursor: 'c1' }))
      .mockResolvedValueOnce(respond(200, { shadowDeliveries: [entry({ id: 'b' })], nextCursor: 'c2' }))
      .mockResolvedValueOnce(respond(200, { shadowDeliveries: [entry({ id: 'c' })], nextCursor: null }));
    await routes.routesShadowLogCommand('rt_1', { all: true, json: true });
    expect(calls().map((c) => [c.url.searchParams.get('limit'), c.url.searchParams.get('cursor')]))
      .toEqual([['100', null], ['100', 'c1'], ['100', 'c2']]);
    expect(printedJson()).toEqual({ shadowDeliveries: [entry({ id: 'a' }), entry({ id: 'b' }), entry({ id: 'c' })], nextCursor: null });
  });

  it('--all stops at the cap and hands back the cursor to carry on', async () => {
    const page = Array.from({ length: 100 }, (_, i) => entry({ id: `e${i}` }));
    let n = 0;
    fetchMock.mockImplementation(async () => respond(200, { shadowDeliveries: page, nextCursor: `c${++n}` }));
    await routes.routesShadowLogCommand('rt_1', { all: true });
    expect(fetchMock).toHaveBeenCalledTimes(routes.SHADOW_LOG_ALL_CAP / 100);
    expect(tables[0].rows).toHaveLength(routes.SHADOW_LOG_ALL_CAP);
    expect(text()).toContain('Stopped at 1,000 entries. More available: add --cursor c10');
  });

  it('--all stops on a cursor that does not move', async () => {
    fetchMock.mockImplementation(async () => respond(200, { shadowDeliveries: [entry()], nextCursor: 'same' }));
    await routes.routesShadowLogCommand('rt_1', { all: true, cursor: 'same', json: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('validates --limit and refuses --all with --limit', async () => {
    for (const limit of ['0', '101', 'abc', '5.5', '-1']) {
      await routes.routesShadowLogCommand('rt_1', { limit });
      expect(text()).toContain('--limit must be a whole number from 1 to 100');
      expect(process.exitCode).toBe(1);
      process.exitCode = undefined;
    }
    await routes.routesShadowLogCommand('rt_1', { all: true, limit: '10' });
    expect(text()).toMatch(/use it without --limit/);
    expect(process.exitCode).toBe(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('exits non-zero with a plain message on an API error', async () => {
    fetchMock.mockResolvedValueOnce(respond(400, { error: 'Invalid cursor', code: 'INVALID_CURSOR' }));
    await routes.routesShadowLogCommand('rt_1', { cursor: 'bad' });
    expect(text()).toContain('That cursor is not valid.');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    fetchMock.mockResolvedValueOnce(respond(404, { error: 'Route not found' }));
    await routes.routesShadowLogCommand('rt_x', {});
    expect(text()).toContain('Route not found');
    expect(process.exitCode).toBe(1);
  });

  it('explains an empty log on a live route', async () => {
    fetchMock
      .mockResolvedValueOnce(respond(200, { shadowDeliveries: [], nextCursor: null }))
      .mockResolvedValueOnce(respond(200, { route: { id: 'rt_1', name: 'R', mode: 'live', sampleRate: null } }));
    await routes.routesShadowLogCommand('rt_1', {});
    expect(call(1).url.pathname).toBe('/api/routes/rt_1');
    expect(text()).toContain('No shadow log: this is a live route');
    expect(text()).toContain('hookbase inbound deliveries list --route rt_1');
  });

  it('an empty log on a shadow route is just empty', async () => {
    fetchMock
      .mockResolvedValueOnce(respond(200, { shadowDeliveries: [], nextCursor: null }))
      .mockResolvedValueOnce(respond(200, { route: { id: 'rt_1', name: 'R', mode: 'shadow', sampleRate: 1 } }));
    await routes.routesShadowLogCommand('rt_1', {});
    expect(text()).toContain('No shadow log entries yet');
  });

  it('is registered with its alias and options', async () => {
    const program = new Command().exitOverride();
    registerRoutesCommands(program);
    const routesCmd = program.commands.find((c) => c.name() === 'routes')!;
    const cmd = routesCmd.commands.find((c) => c.name() === 'shadow-log')!;
    expect(cmd.aliases()).toEqual(['shadow-deliveries']);
    expect(cmd.options.map((o) => o.long)).toEqual(['--limit', '--cursor', '--all', '--json', '--xml', '--yaml']);
    cmd.action(() => {});
    program.parse(['node', 'hookbase', 'routes', 'shadow-deliveries', 'rt_1', '-l', '20', '--cursor', 'c1']);
    expect(cmd.opts()).toMatchObject({ limit: '20', cursor: 'c1' });
    expect(cmd.args).toEqual(['rt_1']);

    for (const verb of ['create', 'update']) {
      const sub = routesCmd.commands.find((c) => c.name() === verb)!;
      expect(sub.options.some((o) => o.long === '--sample-rate')).toBe(true);
    }
  });
});

describe('replay to a shadow destination', () => {
  it('says why in plain words', () => {
    expect(deliveries.replayErrorMessage({ status: 400, code: 'SHADOW_DESTINATION_NOT_ALLOWED', error: 'x' }, 'staging'))
      .toBe('Destination "staging" is a shadow destination, and replays can\'t target one: it only receives sampled, scrubbed copies. Choose a live destination for --destination.');
  });
});
