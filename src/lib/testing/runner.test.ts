import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SchemaCache } from './assert.js';
import { loadTestConfig, type TestConfig } from './config.js';
import { type FixtureFile, serializeFixture } from './fixtureFile.js';
import { buildRequest, joinTarget, planCase, runCases, selectCases, stableUuid, unsentHeaders, waitForReady, type PlannedCase } from './runner.js';
import { decodeSigningSecret, generateSigningSecret } from './sign.js';

interface Captured {
  method: string;
  url: string;
  rawHeaders: string[];
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

let server: http.Server;
let base: string;
const captured: Captured[] = [];
/** Per-path behavior. */
const routes = new Map<string, (req: http.IncomingMessage, res: http.ServerResponse) => void>();

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      captured.push({ method: req.method!, url: req.url!, rawHeaders: req.rawHeaders, headers: req.headers, body: Buffer.concat(chunks) });
      const handler = routes.get(new URL(req.url!, 'http://x').pathname);
      if (handler) return handler(req, res);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"received":true}');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

let dir: string;
beforeEach(() => {
  captured.length = 0;
  routes.clear();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-runner-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function fixture(over: { path?: string; body?: unknown; eventType?: string; receivedAt?: string; eventId?: string; method?: string; headers?: Record<string, string>; bodyEncoding?: 'json' | 'text' | 'none' } = {}): FixtureFile {
  return {
    version: 1,
    origin: {
      kind: 'event',
      eventId: over.eventId ?? 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      receivedAt: over.receivedAt ?? '2026-11-20T10:00:00.000Z',
      eventType: over.eventType ?? 'order.created',
      source: { id: '22222222-2222-4222-8222-222222222222', slug: 'shop', name: 'Shop' },
      route: { id: '33333333-3333-4333-8333-333333333333', name: null },
      destination: { id: '11111111-1111-4111-8111-111111111111', slug: 'orders-api', name: 'Orders API' },
      catalog: null,
      deliveryStatus: 'delivered',
    },
    request: {
      method: over.method ?? 'POST',
      path: over.path ?? '/webhooks/shop?v=2',
      headers: over.headers ?? { 'Content-Type': 'application/json', 'User-Agent': 'Hookbase-Webhook/1.0', 'X-Custom-Tag': 'from-fixture' },
      omittedHeaders: [{ name: 'Authorization', from: 'auth' }, { name: 'X-Api-Key', from: 'headers' }],
      bodyEncoding: over.bodyEncoding ?? 'json',
      body: over.body === undefined ? { id: 'o_1', total: 12.5, note: 'café ☕', big: '9007199254740993' } : over.body,
    },
    scrub: null,
  };
}

function writeFixture(rel: string, f: FixtureFile): void {
  const file = path.join(dir, 'fx', ...rel.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, serializeFixture(f));
}

function config(yaml = ''): TestConfig {
  fs.writeFileSync(path.join(dir, 'hookbase.tests.yaml'), `fixtures: fx\n${yaml}`);
  return loadTestConfig({ cwd: dir, env: {} });
}

const secret = generateSigningSecret();
const key = decodeSigningSecret(secret);

function opts(over: Partial<Parameters<typeof runCases>[1]> = {}): Parameters<typeof runCases>[1] {
  return { target: base, timeoutMs: 5000, ids: 'fresh', signingKey: key, headers: {}, schemas: new SchemaCache(dir), concurrency: 1, bail: false, ...over };
}

function plan(f: FixtureFile, c = config(), rel = 'orders-api/shop/a.json'): PlannedCase {
  return planCase(c, path.join(dir, 'fx', rel), rel, f);
}

describe('sending', () => {
  it('sends the exact body bytes, signed over them, with Hookbase headers in order', async () => {
    const f = fixture();
    const [r] = await runCases([plan(f)], opts({ headers: { 'X-Custom-Tag': 'from-config', Authorization: 'Bearer test' } }));
    expect(r.outcome).toBe('passed');
    expect(captured).toHaveLength(1);
    const req = captured[0];
    expect(req.method).toBe('POST');
    expect(req.url).toBe('/webhooks/shop?v=2');
    const bodyText = JSON.stringify(f.request.body);
    expect(req.body.toString('utf8')).toBe(bodyText);

    // Verify the way a Standard Webhooks receiver does, independently of sign.ts.
    const id = req.headers['webhook-id'] as string;
    const ts = req.headers['webhook-timestamp'] as string;
    const expected = createHmac('sha256', Buffer.from(secret.slice('whsec_'.length), 'base64')).update(`${id}.${ts}.`).update(req.body).digest('base64');
    expect(req.headers['webhook-signature']).toBe(`v1,${expected}`);
    expect(req.headers['x-hookbase-signature']).toBe(`v1,${expected}`);
    expect(Math.abs(Number(ts) - Date.now() / 1000)).toBeLessThan(10);
    expect(req.headers['x-delivery-id']).toBe(id);
    expect(req.headers['x-event-id']).toMatch(/^[0-9a-f-]{36}$/);

    // Fixture headers, then config headers (overriding by name), then ids, then the signature.
    const names = req.rawHeaders.filter((_, i) => i % 2 === 0).map((n) => n.toLowerCase());
    const order = ['content-type', 'user-agent', 'x-custom-tag', 'authorization', 'x-delivery-id', 'x-event-id', 'webhook-id', 'webhook-timestamp', 'webhook-signature'];
    const seen = names.filter((n) => order.includes(n));
    expect(seen).toEqual(order);
    expect(req.headers['x-custom-tag']).toBe('from-config');
  });

  it('sends unsigned with no key, and no body for bodyEncoding none', async () => {
    const f = fixture({ method: 'GET', bodyEncoding: 'none', body: null, headers: {} });
    const [r] = await runCases([plan(f)], opts({ signingKey: null }));
    expect(r.outcome).toBe('passed');
    expect(captured[0].method).toBe('GET');
    expect(captured[0].body.length).toBe(0);
    expect(captured[0].headers['webhook-signature']).toBeUndefined();
    expect(captured[0].headers['x-delivery-id']).toBeDefined();
  });

  it('keeps a text body byte for byte', async () => {
    const body = '<order id="1">ü</order>\n';
    await runCases([plan(fixture({ bodyEncoding: 'text', body, headers: { 'Content-Type': 'application/xml' } }))], opts());
    expect(captured[0].body.toString('utf8')).toBe(body);
  });

  it('stable ids repeat across runs; fresh ids do not', async () => {
    const c = plan(fixture());
    await runCases([c], opts({ ids: 'stable' }));
    await runCases([c], opts({ ids: 'stable' }));
    await runCases([c], opts({ ids: 'fresh' }));
    const ids = captured.map((x) => x.headers['webhook-id']);
    expect(ids[0]).toBe(ids[1]);
    expect(ids[0]).toBe(stableUuid('delivery|orders-api/shop/a.json'));
    expect(ids[2]).not.toBe(ids[0]);
    expect(captured[0].headers['x-event-id']).toBe('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
  });

  it('does not follow redirects', async () => {
    routes.set('/webhooks/shop', (_req, res) => {
      res.writeHead(302, { location: '/elsewhere' });
      res.end();
    });
    const [r] = await runCases([plan(fixture())], opts());
    expect(r.outcome).toBe('failed');
    expect(r.status).toBe(302);
    expect(captured).toHaveLength(1);
  });

  it('reports a timeout and a refused connection as errors', async () => {
    routes.set('/slow', () => {
      /* never answers */
    });
    const [slow] = await runCases([plan(fixture({ path: '/slow' }))], opts({ timeoutMs: 200 }));
    expect(slow.outcome).toBe('error');
    expect(slow.failures[0]).toBe('timed out');
    const [refused] = await runCases([plan(fixture())], opts({ target: 'http://127.0.0.1:1' }));
    expect(refused.outcome).toBe('error');
    expect(refused.failures[0]).toMatch(/ECONNREFUSED|fetch failed/);
  });

  it('reads at most 1 MiB of a response and keeps a short excerpt', async () => {
    routes.set('/big', (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('x'.repeat(3 * 1024 * 1024));
    });
    const [r] = await runCases([plan(fixture({ path: '/big' }))], opts());
    expect(r.outcome).toBe('passed');
    expect(r.excerpt!.length).toBeLessThanOrEqual(2049);
  });

  it('runs in receivedAt order at concurrency 1, and --bail skips the rest', async () => {
    routes.set('/fail', (_req, res) => {
      res.writeHead(500);
      res.end('boom');
    });
    writeFixture('orders-api/shop/b.json', fixture({ receivedAt: '2026-11-20T10:00:02.000Z', path: '/fail' }));
    writeFixture('orders-api/shop/a.json', fixture({ receivedAt: '2026-11-20T10:00:01.000Z', path: '/first' }));
    writeFixture('orders-api/shop/c.json', fixture({ receivedAt: '2026-11-20T10:00:03.000Z', path: '/third' }));
    const { cases } = selectCases(config(), { globs: [], eventTypes: [] });
    expect(cases.map((c) => c.rel)).toEqual(['orders-api/shop/a.json', 'orders-api/shop/b.json', 'orders-api/shop/c.json']);
    const results = await runCases(cases, opts({ bail: true }));
    expect(results.map((r) => r.outcome)).toEqual(['passed', 'failed', 'skipped']);
    expect(captured.map((c) => new URL(c.url, 'http://x').pathname)).toEqual(['/first', '/fail']);
    expect(results[1].excerpt).toBe('boom');
  });
});

describe('planning', () => {
  it('merges matching test entries in order', () => {
    const c = config(`tests:
  - match: { eventType: "order.*" }
    expect:
      status: 200
      body: [{ path: "$.a", exists: true }]
  - match: { file: "**/a.json" }
    path: /override
    expect:
      body: [{ path: "$.b", exists: true }]
  - match: { eventType: "refund.*" }
    skip: true
`);
    const p = plan(fixture(), c);
    expect(p.expect.status).toBe(200);
    expect(p.expect.body).toEqual([{ path: '$.a', exists: true }, { path: '$.b', exists: true }]);
    expect(p.path).toBe('/override');
    expect(p.skip).toBeNull();
    expect(plan(fixture({ eventType: 'refund.created' }), c).skip).toBe('skipped in config');
  });

  it('filters by glob and event type, and reports invalid files', () => {
    writeFixture('orders-api/shop/a.json', fixture());
    writeFixture('orders-api/shop/b.json', fixture({ eventType: 'refund.created' }));
    fs.writeFileSync(path.join(dir, 'fx', 'broken.json'), '{"version": 2}');
    const c = config();
    const all = selectCases(c, { globs: [], eventTypes: [] });
    expect(all.cases).toHaveLength(2);
    expect(all.invalid.map((e) => e.file)).toEqual(['broken.json']);
    expect(selectCases(c, { globs: ['**/b.json'], eventTypes: [] }).cases.map((x) => x.rel)).toEqual(['orders-api/shop/b.json']);
    expect(selectCases(c, { globs: [], eventTypes: ['order.*'] }).cases.map((x) => x.rel)).toEqual(['orders-api/shop/a.json']);
  });

  it('lists delivered headers a run will not send', () => {
    const cases = [plan(fixture()), plan(fixture(), undefined, 'orders-api/shop/b.json')];
    expect(unsentHeaders(cases, { authorization: 'x' })).toEqual([{ name: 'X-Api-Key', from: 'headers', count: 2 }]);
  });

  it('joins the target and the fixture path, keeping a base path and the query', () => {
    expect(joinTarget('http://h:3000', '/webhooks/x?a=1')).toBe('http://h:3000/webhooks/x?a=1');
    expect(joinTarget('https://preview.example.com/api/', '/webhooks/x')).toBe('https://preview.example.com/api/webhooks/x');
  });

  it('builds the request without sending', () => {
    const r = buildRequest(plan(fixture()), { ...opts(), now: () => 1700000000 });
    expect(r.url).toBe(`${base}/webhooks/shop?v=2`);
    expect(r.headers.find(([n]) => n === 'webhook-timestamp')?.[1]).toBe('1700000000');
  });
});

describe('waitForReady', () => {
  it('returns once the app answers under 500', async () => {
    expect(await waitForReady(`${base}/health`, 2000, 50)).toBeNull();
  });
  it('times out with the last problem', async () => {
    routes.set('/down', (_req, res) => {
      res.writeHead(503);
      res.end();
    });
    expect(await waitForReady(`${base}/down`, 300, 50)).toBe('status 503');
  });
});

describe('targets and headers (security review)', () => {
  it('keeps the target query and refuses fixture paths that leave its base path', () => {
    expect(joinTarget('https://app.test/base?bypass=1', '/hooks?v=2')).toBe('https://app.test/base/hooks?v=2&bypass=1');
    expect(joinTarget('https://app.test/?bypass=1', '/hooks')).toBe('https://app.test/hooks?bypass=1');
    expect(joinTarget('https://app.test/base', '/basement')).toBe('https://app.test/base/basement');
    expect(() => joinTarget('https://app.test/base', '/%2e%2e/admin')).toThrow(/leaves the target's base path/);
    expect(() => joinTarget('https://app.test/base', '/../admin')).toThrow(/leaves the target's base path/);
  });

  it('reports an unsendable header as an error, naming the header only', async () => {
    const [r] = await runCases([plan(fixture())], opts({ headers: { Authorization: 'Bearer v-tok-123\nX: 1' } }));
    expect(r.outcome).toBe('error');
    expect(r.failures).toEqual(["Authorization has a value that can't be sent (a line break, NUL or a character outside Latin-1)"]);
    expect(captured).toHaveLength(0);
  });

  it("checks only the response's own headers", async () => {
    const c = config('tests:\n  - expect:\n      headers:\n        constructor: { exists: false }\n');
    const [r] = await runCases([plan(fixture(), c)], opts());
    expect(r.failures).toEqual([]);
    expect(r.outcome).toBe('passed');
  });
});
