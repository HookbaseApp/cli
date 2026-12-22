import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';

// Command -> wire -> display for `transforms test`, with the real api module and fetch mocked.
// Wire shapes: api/src/routes/transforms.ts POST /test (origin/main, 2026-12-22): a body of
// { code, payload, transformType, inputFormat, outputFormat, headers }; a transform error or a bad
// headers value is a 200 with success false; droppedHeaders lists names a delivery never has.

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

vi.mock('@inquirer/prompts', () => ({ input: vi.fn(), confirm: vi.fn(), select: vi.fn(), number: vi.fn() }));
vi.mock('../lib/requireAuth.js', () => ({ requireAuth: () => {} }));

const out: string[] = [];
const spinner = { succeed: vi.fn((m: string) => { out.push(m); }), fail: vi.fn((m: string) => { out.push(m); }), stop: vi.fn() };
vi.mock('../lib/logger.js', () => {
  const rec = (m: string) => { out.push(m); };
  const id = (m: string) => m;
  return {
    success: rec, error: rec, warn: rec, info: rec, log: rec, dim: rec,
    bold: id, green: id, red: id, yellow: id, blue: id, cyan: id, dimText: id,
    spinner: () => spinner,
    table: () => {},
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
const transforms = await import('./transforms.js');
const { registerTransformsCommands } = await import('./groups/inbound.js');
const text = () => out.join('\n');

async function run(...args: string[]): Promise<void> {
  const program = new Command();
  program.exitOverride();
  registerTransformsCommands(program);
  await program.parseAsync(['transforms', 'test', ...args], { from: 'user' });
}

beforeEach(() => {
  out.length = 0;
  logSpy.mockClear();
  fetchMock.mockReset();
  process.exitCode = undefined;
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  process.exitCode = undefined;
});

describe('parseTransformHeaderFlags', () => {
  it('reads "Name: Value", lowercases names and keeps colons in the value', () => {
    expect(transforms.parseTransformHeaderFlags(['X-GitHub-Event: push', 'User-Agent:GitHub-Hookshot/1:2'])).toEqual({
      ok: true,
      headers: { 'x-github-event': 'push', 'user-agent': 'GitHub-Hookshot/1:2' },
    });
  });

  it('refuses a flag without a name or with an invalid one', () => {
    expect(transforms.parseTransformHeaderFlags(['push']).ok).toBe(false);
    expect(transforms.parseTransformHeaderFlags([': push']).ok).toBe(false);
    expect(transforms.parseTransformHeaderFlags(['X Event: push']).ok).toBe(false);
  });

  it('does not echo a value given with the wrong separator (it can be a signature)', () => {
    const res = transforms.parseTransformHeaderFlags(['stripe-signature=t=1700000000,v1=5257a869e7ecebeda32affa62cdca3fa51cad7e7']);
    expect(res).toEqual({ ok: false, error: '--header "stripe-signature" must be "Name: Value", e.g. "X-GitHub-Event: push"' });
  });

  it('refuses more than 100 headers', () => {
    const many = Array.from({ length: 101 }, (_, i) => `x-h${i}: v`);
    expect(transforms.parseTransformHeaderFlags(many)).toEqual({ ok: false, error: 'At most 100 --header flags' });
    expect(transforms.parseTransformHeaderFlags(many.slice(0, 100)).ok).toBe(true);
  });
});

describe('transforms test', () => {
  it('sends inline code, the payload and the headers in the API field names', async () => {
    fetchMock.mockResolvedValueOnce(respond(200, { success: true, result: { event: 'push' }, contentType: 'application/json' }));
    await run('--code', '{ "event": $headers.`x-github-event` }', '--payload', '{"repository":{"full_name":"a/b"}}', '-H', 'X-GitHub-Event: push');
    const { url, method, body } = call();
    expect(method).toBe('POST');
    expect(url.pathname).toBe('/api/transforms/test');
    expect(body).toEqual({
      code: '{ "event": $headers.`x-github-event` }',
      payload: { repository: { full_name: 'a/b' } },
      transformType: 'jsonata',
      headers: { 'x-github-event': 'push' },
    });
    expect(body).not.toHaveProperty('expression');
    expect(text()).toContain('Transform ran');
    expect(text()).toContain('"event": "push"');
    expect(process.exitCode).toBeUndefined();
  });

  it('leaves headers out when none are given', async () => {
    fetchMock.mockResolvedValueOnce(respond(200, { success: true, result: 1, contentType: 'application/json' }));
    await run('-c', 'a', '-p', '{"a":1}');
    expect(call().body).not.toHaveProperty('headers');
  });

  it('runs a saved transform with its own code, type and formats', async () => {
    fetchMock
      .mockResolvedValueOnce(respond(200, { transform: { id: 't1', code: 'return { h: headers["user-agent"] }', transformType: 'javascript', inputFormat: 'json', outputFormat: 'json' } }))
      .mockResolvedValueOnce(respond(200, { success: true, result: { h: 'curl' }, contentType: 'application/json' }));
    await run('my-transform', '-p', '{}', '--header', 'User-Agent: curl');
    expect(call(0).method).toBe('GET');
    expect(call(0).url.pathname).toBe('/api/transforms/my-transform');
    expect(call(1).body).toEqual({
      code: 'return { h: headers["user-agent"] }',
      payload: {},
      transformType: 'javascript',
      inputFormat: 'json',
      outputFormat: 'json',
      headers: { 'user-agent': 'curl' },
    });
  });

  it('sends the raw text payload of a saved xml transform', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-transform-test-'));
    const file = join(dir, 'order.xml');
    writeFileSync(file, '<order id="1"/>\n');
    fetchMock
      .mockResolvedValueOnce(respond(200, { transform: { id: 't2', code: '<xsl:stylesheet/>', transformType: 'xslt', inputFormat: 'xml', outputFormat: 'json' } }))
      .mockResolvedValueOnce(respond(200, { success: true, result: { id: '1' }, contentType: 'application/json' }));
    await run('t2', '--payload', `@${file}`);
    expect(call(1).body).toMatchObject({ payload: '<order id="1"/>\n', transformType: 'xslt', inputFormat: 'xml' });
  });

  it('infers the type from the --file extension', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-transform-test-'));
    const file = join(dir, 'pick.jq');
    writeFileSync(file, '{ id: .id }');
    fetchMock.mockResolvedValueOnce(respond(200, { success: true, result: { id: 1 }, contentType: 'application/json' }));
    await run('-f', file, '-p', '{"id":1}');
    expect(call().body).toMatchObject({ code: '{ id: .id }', transformType: 'jq' });
  });

  it('lists the headers the API dropped and names the ones that reach a transform', async () => {
    fetchMock.mockResolvedValueOnce(respond(200, { success: true, result: {}, contentType: 'application/json', droppedHeaders: ['x-github-delivery'] }));
    await run('-c', '$', '-p', '{}', '-H', 'X-GitHub-Delivery: 72d3', '-H', 'X-GitHub-Event: push');
    expect(text()).toContain('Not passed to the transform: x-github-delivery.');
    expect(text()).toContain('content-type, user-agent, x-github-event, x-gitlab-event, stripe-signature, x-hookbase-hop');
  });

  it('notes that a payload-only type ignores headers', async () => {
    fetchMock.mockResolvedValueOnce(respond(200, { success: true, result: 1, contentType: 'application/json' }));
    await run('-c', 'id', '-t', 'jmespath', '-p', '{"id":1}', '-H', 'X-GitHub-Event: push');
    expect(text()).toContain('A jmespath transform reads the payload only');
  });

  it('reports a transform error (200, success false) and sets the exit code', async () => {
    fetchMock.mockResolvedValueOnce(respond(200, { success: false, error: 'Unexpected token at 3' }));
    await run('-c', '{{', '-p', '{}');
    expect(text()).toContain('Transform failed');
    expect(text()).toContain('Unexpected token at 3');
    expect(process.exitCode).toBe(1);
  });

  it('explains INVALID_HEADERS and RATE_LIMITED', async () => {
    fetchMock.mockResolvedValueOnce(respond(200, { success: false, error: 'headers must be an object of header names to string values', code: 'INVALID_HEADERS' }));
    await run('-c', '$', '-p', '{}', '-H', 'a: b');
    expect(text()).toContain('headers must be an object of header names to string values (at most 100).');

    fetchMock.mockResolvedValueOnce(respond(429, { success: false, error: 'Too many transform tests. Try again in 12s.', code: 'RATE_LIMITED', retryAfter: 12 }));
    await run('-c', '$', '-p', '{}');
    expect(text()).toContain('Try again in 12s.');
    expect(process.exitCode).toBe(1);
  });

  it('--json prints the whole answer, droppedHeaders included', async () => {
    const answer = { success: true, result: { a: 1 }, contentType: 'application/json', droppedHeaders: ['x-other'] };
    fetchMock.mockResolvedValueOnce(respond(200, answer));
    await run('-c', '$', '-p', '{}', '-H', 'X-Other: 1', '--json');
    expect(JSON.parse(logSpy.mock.calls[0][0] as string)).toEqual(answer);
  });

  it('refuses bad flag combinations before any call', async () => {
    await run('-p', '{}');
    await run('t1', '-c', '$', '-p', '{}');
    await run('t1', '-t', 'jq', '-p', '{}');
    await run('-c', '$');
    await run('-c', '$', '-p', '{}', '-H', 'nocolon');
    await run('-c', '$', '-p', '{bad');
    expect(fetchMock).not.toHaveBeenCalled();
    const t = text();
    expect(t).toContain('Give a saved transform (id or slug), or the code with --code or --file.');
    expect(t).toContain('Give a saved transform or --code/--file, not both.');
    expect(t).toContain('--type applies to --code/--file');
    expect(t).toContain('--payload is required');
    expect(t).toContain('--header "nocolon" must be "Name: Value"');
    expect(t).toContain('--payload: invalid JSON');
    expect(process.exitCode).toBe(1);
  });
});
