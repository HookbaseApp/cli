import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkResponse, SchemaCache, statusMatches, type ResponseSnapshot } from './assert.js';
import { ConfigError, interpolate, loadTestConfig } from './config.js';
import {
  type ApiFixture,
  type FixtureFile,
  fixtureBodyText,
  fixtureFileName,
  fixtureFromApi,
  FixtureFileError,
  listFixtureFiles,
  readFixture,
  safeNamePart,
  serializeFixture,
  validateFixture,
} from './fixtureFile.js';
import { globMatch, matchesEventType, matchesFileGlob } from './glob.js';
import { formatPath, getAtPath, parsePath, PathSyntaxError } from './path.js';
import { decodeSigningSecret, generateSigningSecret, signatureHeaders, SigningSecretError } from './sign.js';

const DEST = { id: '11111111-1111-4111-8111-111111111111', slug: 'orders-api', name: 'Orders API' };

function apiFixture(over: Partial<ApiFixture['origin']> = {}, body: unknown = { id: 'evt_1', amount: 100 }): ApiFixture {
  return {
    origin: {
      kind: 'event',
      eventId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      eventType: 'payment_intent.succeeded',
      receivedAt: '2026-11-20T10:00:00.000Z',
      deliveryStatus: 'delivered',
      source: { id: '22222222-2222-4222-8222-222222222222', slug: 'stripe', name: 'Stripe' },
      route: { id: '33333333-3333-4333-8333-333333333333', name: 'to orders' },
      catalog: null,
      ...over,
    },
    request: {
      method: 'POST',
      path: '/webhooks/stripe',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Hookbase-Webhook/1.0',
        'X-Delivery-ID': 'should-be-dropped',
        'X-Event-ID': 'should-be-dropped',
        'X-Hookbase-Hop': '1',
      },
      omittedHeaders: [{ name: 'Authorization', from: 'auth' }],
      bodyEncoding: 'json',
      body,
    },
    scrub: { version: 1, fields: [{ path: '$.email', kind: 'email', by: 'builtin', count: 1 }], kept: [], warnings: [] },
  };
}

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-testing-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('path', () => {
  it('parses dotted, indexed and quoted segments', () => {
    expect(parsePath('$.a.b[0]["c.d"][\'e\']')).toEqual(['a', 'b', 0, 'c.d', 'e']);
    expect(parsePath('a.b')).toEqual(['a', 'b']);
    expect(parsePath('$')).toEqual([]);
  });
  it('accepts wildcards only when asked', () => {
    expect(parsePath('$.items[*].sku', { wildcard: true })).toEqual(['items', '*', 'sku']);
    expect(() => parsePath('$.items[*].sku')).toThrow(PathSyntaxError);
  });
  it('rejects malformed paths', () => {
    for (const bad of ['$.', '$..a', '$[', '$["x]', '$.a[-1]']) expect(() => parsePath(bad), bad).toThrow(PathSyntaxError);
  });
  it('reads own properties only', () => {
    const v = { a: [{ b: 1 }], 'c.d': null };
    expect(getAtPath(v, parsePath('$.a[0].b'))).toEqual({ found: true, value: 1 });
    expect(getAtPath(v, parsePath('$["c.d"]'))).toEqual({ found: true, value: null });
    expect(getAtPath(v, parsePath('$.a[1]'))).toEqual({ found: false });
    expect(getAtPath(v, parsePath('$.constructor'))).toEqual({ found: false });
    expect(getAtPath(v, parsePath('$.a.length'))).toEqual({ found: false });
  });
  it('formats paths back', () => {
    expect(formatPath(['a', 0, 'c.d'])).toBe('$.a[0]["c.d"]');
  });
});

describe('glob', () => {
  it('matches event types with *', () => {
    expect(globMatch('payment_intent.succeeded', 'payment_intent.*')).toBe(true);
    expect(globMatch('payment_intent.succeeded', '*.succeeded')).toBe(true);
    expect(globMatch('charge.refunded', 'payment_*')).toBe(false);
    expect(matchesEventType('x', [])).toBe(true);
    expect(matchesEventType(null, ['*'])).toBe(true);
    expect(matchesEventType(null, ['x*'])).toBe(false);
  });
  it('matches file globs', () => {
    expect(matchesFileGlob('orders-api/stripe/a--1.json', '**/a--*.json')).toBe(true);
    expect(matchesFileGlob('orders-api/stripe/a--1.json', 'a--*.json')).toBe(true);
    expect(matchesFileGlob('orders-api/stripe/a--1.json', 'orders-api/*.json')).toBe(false);
    expect(matchesFileGlob('orders-api/stripe/a--1.json', 'orders-api/**')).toBe(true);
  });
});

describe('sign', () => {
  it('signs id.timestamp.body with the decoded whsec_ key, Standard Webhooks style', () => {
    const secret = generateSigningSecret();
    expect(secret).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/);
    const key = decodeSigningSecret(secret);
    expect(key.length).toBe(32);
    const h = signatureHeaders(key, 'msg_1', 1700000000, '{"a":1}');
    const expected = createHmac('sha256', Buffer.from(secret.slice(6), 'base64')).update('msg_1.1700000000.{"a":1}').digest('base64');
    expect(h['webhook-signature']).toBe(`v1,${expected}`);
    expect(h['x-hookbase-signature']).toBe(`v1,${expected}`);
    expect(h['webhook-id']).toBe('msg_1');
    expect(h['webhook-timestamp']).toBe('1700000000');
  });
  it('refuses secrets that are not whsec_ or too short, without echoing them', () => {
    expect(() => decodeSigningSecret('sk_live_abc')).toThrow(SigningSecretError);
    expect(() => decodeSigningSecret('whsec_YWJj')).toThrow(SigningSecretError);
    try {
      decodeSigningSecret('whsec_c2VjcmV0LXZhbHVlLXRoYXQtaXMtbG9uZw!!');
    } catch (err) {
      expect((err as Error).message).not.toContain('c2VjcmV0');
    }
  });
});

describe('fixture files', () => {
  it('drops per-delivery headers and keeps the rest', () => {
    const f = fixtureFromApi(apiFixture(), DEST);
    expect(Object.keys(f.request.headers)).toEqual(['Content-Type', 'User-Agent']);
    expect(f.origin.destination).toEqual(DEST);
    expect(f.request.omittedHeaders).toEqual([{ name: 'Authorization', from: 'auth' }]);
  });
  it('serializes deterministically and round-trips through readFixture', () => {
    const f = fixtureFromApi(apiFixture({}, { z: 1, a: { y: 2, b: 3 } }), DEST);
    const text = serializeFixture(f);
    expect(text.endsWith('}\n')).toBe(true);
    expect(text.indexOf('"z"')).toBeLessThan(text.indexOf('"a"'));
    const file = path.join(dir, 'f.json');
    fs.writeFileSync(file, text);
    const back = readFixture(file);
    expect(serializeFixture(back)).toBe(text);
    expect(fixtureBodyText(back)).toBe('{"z":1,"a":{"y":2,"b":3}}');
  });
  it('names files safely', () => {
    const f = fixtureFromApi(apiFixture({ eventType: 'orders/create' }), DEST);
    expect(fixtureFileName(f)).toBe('orders_create--aaaaaaaa.json');
    expect(fixtureFileName(f, true)).toBe('orders_create--aaaaaaaa--r33333333.json');
    expect(fixtureFileName(fixtureFromApi(apiFixture({ kind: 'catalog' }), DEST))).toBe('payment_intent.succeeded--catalog.json');
    expect(safeNamePart('..', 'x')).toBe('x');
    expect(safeNamePart('../../etc', 'x')).toBe('.._.._etc');
    expect(safeNamePart('', 'x')).toBe('x');
  });
  it('rejects invalid fixtures with readable problems', () => {
    expect(validateFixture({})).not.toEqual([]);
    const f = JSON.parse(serializeFixture(fixtureFromApi(apiFixture(), DEST))) as FixtureFile;
    f.request.headers['Webhook-Signature'] = 'v1,forged';
    expect(validateFixture(f).join('\n')).toMatch(/webhook-signature/i);
    const file = path.join(dir, 'bad.json');
    fs.writeFileSync(file, '{not json');
    expect(() => readFixture(file)).toThrow(FixtureFileError);
  });
  it('lists json files recursively in a stable order', () => {
    fs.mkdirSync(path.join(dir, 'b', 'c'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'b', 'c', 'z.json'), '{}');
    fs.writeFileSync(path.join(dir, 'a.json'), '{}');
    fs.writeFileSync(path.join(dir, 'notes.txt'), '');
    expect(listFixtureFiles(dir)).toEqual(['a.json', 'b/c/z.json']);
    expect(listFixtureFiles(path.join(dir, 'missing'))).toEqual([]);
  });
});

describe('config', () => {
  const write = (name: string, text: string): string => {
    const f = path.join(dir, name);
    fs.writeFileSync(f, text);
    return f;
  };

  it('defaults everything when there is no file', () => {
    const c = loadTestConfig({ cwd: dir, env: {} });
    expect(c.file).toBeNull();
    expect(c.fixtures).toBe(path.join(dir, '.hookbase/fixtures'));
    expect(c.signing).toEqual({ mode: 'env', secretEnv: 'HOOKBASE_TEST_SIGNING_SECRET' });
    expect(c.defaults.expect.status).toBe('2xx');
    expect(c.concurrency).toBe(1);
    expect(c.ids).toBe('fresh');
  });

  it('reads YAML with interpolation in values only', () => {
    write('hookbase.tests.yaml', 'version: 1\ntarget: ${TARGET:-http://localhost:3000}\nheaders:\n  X-Env: "${ENV_NAME}"\n  X-Lit: "$${NOT_A_VAR}"\n');
    const c = loadTestConfig({ cwd: dir, env: { ENV_NAME: 'ci' } });
    expect(c.target).toBe('http://localhost:3000');
    expect(c.headers).toEqual({ 'X-Env': 'ci', 'X-Lit': '${NOT_A_VAR}' });
    expect(() => loadTestConfig({ cwd: dir, env: {} })).toThrow(/ENV_NAME is not set/);
  });

  it('interpolation cannot add keys or touch __proto__', () => {
    const out = interpolate(JSON.parse('{"__proto__": {"x": "${A}"}}'), { A: '1' }) as Record<string, unknown>;
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(out, '__proto__')).toBe(true);
  });

  it('reports unknown keys and bad values', () => {
    write('hookbase.tests.yaml', 'target: http://x\ntimeoutMs: 999999\nbogus: 1\ndefaults:\n  expect:\n    status: 2yy\n');
    let msg = '';
    try {
      loadTestConfig({ cwd: dir, env: {} });
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      msg = (err as Error).message;
    }
    expect(msg).toMatch(/unknown key "bogus"/);
    expect(msg).toMatch(/timeoutMs/);
    expect(msg).toMatch(/defaults\.expect\.status: must be a status code/);
  });

  it('gives YAML syntax errors with a line number', () => {
    write('hookbase.tests.yaml', 'target: http://x\nheaders:\n  a: 1\n   b: 2\n');
    expect(() => loadTestConfig({ cwd: dir, env: {} })).toThrow(/line \d+/);
  });

  it('refuses reserved headers, duplicate keys and bad assertions', () => {
    write('hookbase.tests.yaml', 'headers:\n  Webhook-Signature: x\n');
    expect(() => loadTestConfig({ cwd: dir, env: {} })).toThrow(/sets this header itself/);
    write('hookbase.tests.yaml', 'target: a\ntarget: b\n');
    expect(() => loadTestConfig({ cwd: dir, env: {} })).toThrow(ConfigError);
    write('hookbase.tests.yaml', 'tests:\n  - expect:\n      body:\n        - { path: "$.a", equals: 1, exists: true }\n');
    expect(() => loadTestConfig({ cwd: dir, env: {} })).toThrow(/exactly one of/);
    write('hookbase.tests.yaml', 'tests:\n  - expect:\n      body:\n        - { path: "$.a", matches: "(" }\n');
    expect(() => loadTestConfig({ cwd: dir, env: {} })).toThrow(/invalid regular expression/);
  });

  it('bounds YAML alias expansion', () => {
    const lines = ['a: &a ["x","x","x","x","x","x","x","x","x","x"]'];
    for (let i = 0; i < 12; i++) lines.push(`${String.fromCharCode(98 + i)}: &${String.fromCharCode(98 + i)} [${Array(10).fill(`*${String.fromCharCode(97 + i)}`).join(',')}]`);
    write('hookbase.tests.yaml', lines.join('\n'));
    expect(() => loadTestConfig({ cwd: dir, env: {} })).toThrow(ConfigError);
  });

  it('reads JSON configs and resolves fixtures relative to the file', () => {
    fs.mkdirSync(path.join(dir, 'ci'));
    write('ci/tests.json', JSON.stringify({ target: 'http://x', fixtures: 'fx', signing: 'none' }));
    const c = loadTestConfig({ cwd: dir, file: 'ci/tests.json', env: {} });
    expect(c.fixtures).toBe(path.join(dir, 'ci', 'fx'));
    expect(c.signing).toEqual({ mode: 'none' });
  });
});

describe('assertions', () => {
  const fixture = fixtureFromApi(apiFixture(), DEST);
  const res = (over: Partial<ResponseSnapshot> = {}): ResponseSnapshot => ({
    status: 200,
    headers: { 'content-type': 'application/json', 'x-request-id': 'r-1' },
    bodyText: '{"ok":true,"order":{"id":"o_1","items":[{"sku":"A"}]}}',
    body: { ok: true, order: { id: 'o_1', items: [{ sku: 'A' }] } },
    latencyMs: 12,
    ...over,
  });

  it('matches status classes and lists', () => {
    expect(statusMatches(204, '2xx')).toBe(true);
    expect(statusMatches(302, '2xx')).toBe(false);
    expect(statusMatches(409, [200, '4xx'])).toBe(true);
  });

  it('passes a response that meets every expectation', async () => {
    const schemaFile = path.join(dir, 'schema.json');
    fs.writeFileSync(schemaFile, JSON.stringify({ type: 'object', required: ['ok'], properties: { ok: { const: true } } }));
    const failures = await checkResponse(
      {
        status: 200,
        maxLatencyMs: 100,
        headers: { 'Content-Type': { matches: '^application/json' }, 'X-Request-Id': { exists: true }, 'X-Absent': { exists: false } },
        body: [
          { path: '$.ok', equals: true },
          { path: '$.order.items[0].sku', matches: '/^a$/i' },
          { path: '$.missing', exists: false },
        ],
        expr: 'status = 200 and body.order.id = "o_1" and fixture.origin.eventType = "payment_intent.succeeded"',
        schema: 'schema.json',
      },
      res(),
      fixture,
      new SchemaCache(dir),
    );
    expect(failures).toEqual([]);
  });

  it('lists each failure', async () => {
    const failures = await checkResponse(
      { status: '2xx', maxLatencyMs: 5, headers: { 'X-Request-Id': 'other' }, body: [{ path: '$.order.id', equals: 'o_2' }], expr: 'body.ok = false' },
      res({ status: 500 }),
      fixture,
      new SchemaCache(dir),
    );
    expect(failures).toEqual([
      'status 500, expected 2xx',
      'took 12 ms, more than 5 ms',
      'header X-Request-Id is "r-1", expected "other"',
      'body $.order.id is "o_1", expected "o_2"',
      'expr "body.ok = false" was false',
    ]);
  });

  it('reports a broken expr as a failure, not a crash', async () => {
    const failures = await checkResponse({ expr: '$$$(' }, res(), fixture, new SchemaCache(dir));
    expect(failures[0]).toMatch(/^expr .* failed:/);
  });

  it('throws a ConfigError for a missing schema file', async () => {
    await expect(checkResponse({ schema: 'nope.json' }, res(), fixture, new SchemaCache(dir))).rejects.toThrow(ConfigError);
  });
});

describe('config and fixture secrets (security review)', () => {
  const write = (text: string): void => fs.writeFileSync(path.join(dir, 'hookbase.tests.yaml'), text);
  const fail = (env: NodeJS.ProcessEnv = {}): string => {
    try {
      loadTestConfig({ cwd: dir, env });
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      return (err as Error).message;
    }
    throw new Error('expected a ConfigError');
  };

  it('cannot read the API key, CI tokens or the signing secret, set or not, even with a default', () => {
    const env = { HOOKBASE_API_KEY: 'v-api-123', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'v-oidc-123', HOOKBASE_TEST_SIGNING_SECRET: 'v-sign-123', APP_SECRET: 'v-app-123' };
    for (const ref of ['${HOOKBASE_API_KEY}', '${ACTIONS_ID_TOKEN_REQUEST_TOKEN}', '${GITHUB_TOKEN:-x}', '${HOOKBASE_TEST_SIGNING_SECRET}']) {
      write(`target: http://x\nheaders:\n  X-A: "${ref}"\n`);
      const msg = fail(env);
      expect(msg).toMatch(/can't read/);
      expect(msg).not.toMatch(/v-\w+-123/);
    }
    // A custom secretEnv is protected too, and can't be a reference or a credential itself.
    write('target: http://x\nsigning:\n  secretEnv: APP_SECRET\nheaders:\n  X-A: "${APP_SECRET}"\n');
    expect(fail(env)).toMatch(/can't read APP_SECRET/);
    write('signing:\n  secretEnv: "${OTHER}"\n');
    expect(fail(env)).toMatch(/variable's name itself/);
    write('signing:\n  secretEnv: HOOKBASE_API_KEY\n');
    expect(fail(env)).toMatch(/is a credential/);
    // Ordinary variables still work.
    write('target: http://x\nheaders:\n  X-A: "${APP_TOKEN}"\n');
    expect(loadTestConfig({ cwd: dir, env: { APP_TOKEN: 't' } }).headers).toEqual({ 'X-A': 't' });
  });

  it('rejects unsendable header values without echoing them', () => {
    write('headers:\n  Authorization: "Bearer v-tok-123\\nX-Injected: 1"\n');
    const msg = fail();
    expect(msg).toMatch(/Authorization has a value that can't be sent/);
    expect(msg).not.toMatch(/v-tok-123/);
  });

  it('keeps an interpolated pattern out of regex errors', () => {
    write('tests:\n  - expect:\n      body:\n        - { path: "$.a", matches: "${PAT}" }\n');
    const msg = fail({ PAT: 'v-pat-123(' });
    expect(msg).toMatch(/invalid regular expression \(Unterminated group\)/);
    expect(msg).not.toMatch(/v-pat-123/);
  });

  it('drops values for headers the API lists as omitted, and flags unsendable fixture headers', () => {
    const a = apiFixture();
    a.request.headers.Authorization = 'Bearer leaked';
    expect(fixtureFromApi(a, DEST).request.headers).not.toHaveProperty('Authorization');
    const f = fixtureFromApi(apiFixture(), DEST);
    f.request.headers['X-Bad'] = 'a\r\nX-Injected: 1';
    expect(validateFixture(JSON.parse(serializeFixture(f)))).toEqual([expect.stringMatching(/^request\.headers: X-Bad has a value that can't be sent/)]);
  });
});
