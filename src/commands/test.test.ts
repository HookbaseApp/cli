import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/api.js', () => ({ pullDestinationFixtures: vi.fn() }));
vi.mock('../lib/requireAuth.js', () => ({ isAuthReady: vi.fn(() => true), authErrorMessage: vi.fn(() => 'Not logged in.') }));

import * as api from '../lib/api.js';
import type { FixtureFile } from '../lib/testing/fixtureFile.js';
import { serializeFixture } from '../lib/testing/fixtureFile.js';
import { annotations, escapeData, escapeProperty, mdCell, stepSummary, MAX_ANNOTATIONS } from '../lib/testing/report/github.js';
import { junitXml, xmlText } from '../lib/testing/report/junit.js';
import { summarize } from '../lib/testing/report/summary.js';
import type { CaseResult } from '../lib/testing/runner.js';
import { generateSigningSecret } from '../lib/testing/sign.js';
import { configTemplate, testInitCommand, testRunCommand, workflowSnippet } from './test.js';
import { SKIP_HELP, fixturesPullCommand, parseScrubFlag } from './fixtures.js';

let server: http.Server;
let base: string;
beforeAll(async () => {
  server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const p = new URL(req.url!, 'http://x').pathname;
      if (p === '/fail') {
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end('handler crashed\u001b[31m');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, signed: !!req.headers['webhook-signature'] }));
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
let cwd: string;
let stdout: string[];
const savedEnv = { ...process.env };
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-cmd-'));
  cwd = process.cwd();
  process.chdir(dir);
  stdout = [];
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void stdout.push(a.join(' ')));
  vi.spyOn(process.stdout, 'write').mockImplementation((s: string | Uint8Array) => (stdout.push(String(s)), true));
  vi.spyOn(process.stderr, 'write').mockImplementation((s: string | Uint8Array) => (stdout.push(`[stderr] ${String(s)}`), true));
  delete process.env.GITHUB_ACTIONS;
  delete process.env.GITHUB_STEP_SUMMARY;
  process.env.HOOKBASE_TEST_SIGNING_SECRET = generateSigningSecret();
});
afterEach(() => {
  vi.restoreAllMocks();
  process.chdir(cwd);
  fs.rmSync(dir, { recursive: true, force: true });
  process.env = { ...savedEnv };
  process.exitCode = undefined;
});

function fixture(p = '/hooks', eventType = 'order.created'): FixtureFile {
  return {
    version: 1,
    origin: {
      kind: 'event', eventId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', receivedAt: '2026-11-20T10:00:00.000Z', eventType,
      source: { id: '22222222-2222-4222-8222-222222222222', slug: 'shop', name: 'Shop' },
      route: { id: '33333333-3333-4333-8333-333333333333', name: null },
      destination: { id: '11111111-1111-4111-8111-111111111111', slug: 'orders-api', name: 'Orders API' },
      catalog: null, deliveryStatus: 'delivered',
    },
    request: { method: 'POST', path: p, headers: { 'Content-Type': 'application/json' }, omittedHeaders: [], bodyEncoding: 'json', body: { a: 1 } },
    scrub: null,
  };
}

function setup(files: Record<string, FixtureFile>, yaml = ''): void {
  fs.writeFileSync(path.join(dir, 'hookbase.tests.yaml'), `target: ${base}\n${yaml}`);
  for (const [rel, f] of Object.entries(files)) {
    const file = path.join(dir, '.hookbase/fixtures', rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, serializeFixture(f));
  }
}

const output = (): string => stdout.join('\n');

describe('hookbase test run exit codes', () => {
  it('0 when every fixture passes', async () => {
    setup({ 'orders-api/shop/a.json': fixture() }, 'tests:\n  - expect:\n      body: [{ path: "$.signed", equals: true }]\n');
    await testRunCommand([], {});
    expect(process.exitCode).toBe(0);
    expect(output()).toMatch(/1 passed/);
    expect(output()).not.toContain(process.env.HOOKBASE_TEST_SIGNING_SECRET!);
  });

  it('1 when a fixture fails, with JUnit and GitHub output', async () => {
    setup({ 'orders-api/shop/a.json': fixture(), 'orders-api/shop/b.json': fixture('/fail', 'order.paid') });
    const summaryFile = path.join(dir, 'summary.md');
    process.env.GITHUB_ACTIONS = 'true';
    process.env.GITHUB_STEP_SUMMARY = summaryFile;
    process.env.GITHUB_WORKSPACE = dir;
    await testRunCommand([], { junit: 'reports/webhooks.xml' });
    expect(process.exitCode).toBe(1);
    const xml = fs.readFileSync(path.join(dir, 'reports/webhooks.xml'), 'utf8');
    expect(xml).toContain('<testsuite name="orders-api" tests="2" failures="1" errors="0" skipped="0"');
    expect(xml).toContain('<failure message="status 500, expected 2xx" type="AssertionError">');
    expect(xml).not.toContain('\u001b');
    expect(fs.readFileSync(summaryFile, 'utf8')).toMatch(/❌ Webhook tests failed/);
    expect(output()).toContain('::error file=.hookbase/fixtures/orders-api/shop/b.json,title=order.paid failed::status 500, expected 2xx');
    // The app's escape sequence never reaches the terminal.
    expect(output()).not.toContain('\u001b[31m');
  });

  it('--json prints only the JSON report on stdout', async () => {
    setup({ 'orders-api/shop/a.json': fixture() });
    await testRunCommand([], { json: true });
    const report = JSON.parse(stdout.filter((s) => !s.startsWith('[stderr]')).join('')) as { summary: { passed: number } };
    expect(report.summary.passed).toBe(1);
    expect(process.exitCode).toBe(0);
  });

  it('2 when the signing secret is missing, without a target, or nothing matches', async () => {
    setup({ 'orders-api/shop/a.json': fixture() });
    delete process.env.HOOKBASE_TEST_SIGNING_SECRET;
    await testRunCommand([], {});
    expect(process.exitCode).toBe(2);
    expect(output()).toMatch(/HOOKBASE_TEST_SIGNING_SECRET is not set/);

    process.exitCode = undefined;
    await testRunCommand([], { sign: false });
    expect(process.exitCode).toBe(0);

    process.exitCode = undefined;
    await testRunCommand(['**/nothing-*.json'], { sign: false });
    expect(process.exitCode).toBe(2);
    process.exitCode = undefined;
    await testRunCommand(['**/nothing-*.json'], { sign: false, allowEmpty: true });
    expect(process.exitCode).toBe(0);

    fs.writeFileSync(path.join(dir, 'hookbase.tests.yaml'), 'signing: none\n');
    process.exitCode = undefined;
    await testRunCommand([], {});
    expect(process.exitCode).toBe(2);
    expect(output()).toMatch(/No target/);
  });

  it('2 for an invalid fixture or a broken expr, before anything is sent', async () => {
    setup({ 'orders-api/shop/a.json': fixture() }, 'tests:\n  - expect:\n      expr: "status = ("\n');
    await testRunCommand([], {});
    expect(process.exitCode).toBe(2);
    expect(output()).toMatch(/expect\.expr/);

    setup({ 'orders-api/shop/a.json': fixture() });
    fs.writeFileSync(path.join(dir, '.hookbase/fixtures/bad.json'), '{"version":1}');
    process.exitCode = undefined;
    await testRunCommand([], {});
    expect(process.exitCode).toBe(2);
    expect(output()).toMatch(/Invalid fixture files:[\s\S]*bad\.json/);
  });

  it('3 when --fresh cannot pull, and the temp directory is removed', async () => {
    setup({}, 'pull:\n  destinations: [orders-api]\n');
    vi.mocked(api.pullDestinationFixtures).mockResolvedValue({ status: 403, error: 'Test fixtures from real events are only available on Pro and Business plans.', code: 'FEATURE_DISABLED' });
    const before = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('hookbase-fixtures-'));
    await testRunCommand([], { fresh: true });
    expect(process.exitCode).toBe(3);
    expect(output()).toMatch(/orders-api: Test fixtures from real events are only available on Pro and Business plans.$/m);
    const after = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('hookbase-fixtures-'));
    expect(after).toEqual(before);
  });
});

describe('hookbase test init', () => {
  it('writes a config that loads, and refuses to overwrite without --force', async () => {
    await testInitCommand({ target: 'http://localhost:4000', destination: ['orders-api'] });
    expect(process.exitCode).toBe(0);
    const text = fs.readFileSync(path.join(dir, 'hookbase.tests.yaml'), 'utf8');
    expect(text).toBe(configTemplate({ target: 'http://localhost:4000', destinations: ['orders-api'] }));
    expect(output()).toMatch(/whsec_[A-Za-z0-9+/]{43}=/);
    expect(text).not.toMatch(/whsec_[A-Za-z0-9+/]{43}=/);

    // The written config loads and runs.
    process.exitCode = undefined;
    await testRunCommand([], { allowEmpty: true, sign: false });
    expect(process.exitCode).toBe(0);

    process.exitCode = undefined;
    await testInitCommand({});
    expect(process.exitCode).toBe(2);
  });
});

describe('reports', () => {
  const result = (outcome: CaseResult['outcome'], failures: string[], rel = 'orders-api/shop/a.json'): CaseResult => ({
    case: { file: path.join('/repo/.hookbase/fixtures', rel), rel, fixture: fixture(), expect: {}, path: '/hooks', skip: null },
    outcome, failures, method: 'POST', url: 'http://localhost/hooks', status: outcome === 'error' ? null : 500, latencyMs: 12, excerpt: outcome === 'failed' ? 'bad \u0000 <xml> & "q"' : null,
  });

  it('JUnit escapes text and strips characters XML cannot hold', () => {
    const xml = junitXml([result('failed', ['body $.a is "<x>"']), result('skipped', ['later'], 'b.json'), result('error', ['timed out'], 'c.json')], { durationMs: 40, timestamp: new Date('2026-11-29T00:00:00Z') });
    expect(xml).toContain('message="body $.a is &quot;&lt;x&gt;&quot;"');
    expect(xml).toContain('bad � &lt;xml&gt; &amp; &quot;q&quot;');
    expect(xml).toContain('<skipped message="later"/>');
    expect(xml).toContain('<error message="timed out" type="RequestError">');
    expect(xml).toContain('<testsuites name="hookbase webhook tests" tests="3" failures="1" errors="1" skipped="1" time="0.040">');
    expect(xmlText('a\ud800b')).toBe('a�b');
  });

  it('GitHub annotations are escaped and capped', () => {
    expect(escapeData('a%b\nc\r')).toBe('a%25b%0Ac%0D');
    expect(escapeProperty('x,y:z')).toBe('x%2Cy%3Az');
    const many = Array.from({ length: MAX_ANNOTATIONS + 3 }, (_, i) => result('failed', [`f${i}\n::error::injected`], `f${i}.json`));
    const lines = annotations(many, '/repo');
    expect(lines).toHaveLength(MAX_ANNOTATIONS + 1);
    expect(lines[0]).toBe('::error file=.hookbase/fixtures/f0.json,title=order.created failed::f0%0A::error::injected');
    expect(lines.at(-1)).toMatch(/^::notice .*3 more failures/);
  });

  it('the step summary neutralizes markup from the app', () => {
    expect(mdCell('a|b <img src=x> **bold**\nnext')).toBe('a\\|b &lt;img src=x&gt; \\*\\*bold\\*\\* next');
    const md = stepSummary([result('failed', ['<script>x</script>'])], summarize([result('failed', [])], 10), 'http://t');
    expect(md).not.toContain('<script>');
  });
});

describe('fixtures pull flags', () => {
  it('parses --scrub path=kind, leaving = inside a quoted key alone', () => {
    expect(parseScrubFlag('$.customer.note=name')).toEqual({ path: '$.customer.note', kind: 'name' });
    expect(parseScrubFlag('$.note')).toEqual({ path: '$.note' });
    expect(parseScrubFlag('$["a=b"]')).toEqual({ path: '$["a=b"]' });
    expect(() => parseScrubFlag('$.x=bogus')).toThrow(/unknown kind/);
  });

  it('explains every skip reason the fixtures endpoint returns', () => {
    // FixturesSkipReason in the API (services/fixtures/pull.ts), minus 'unavailable', which comes back as pending.
    const apiReasons = [
      'transient', 'payload_expired', 'undecryptable', 'too_large', 'transform_failed',
      'filtered_out', 'schema_failed', 'no_catalog_provider', 'no_sample', 'route_inactive', 'source_missing',
    ];
    expect(Object.keys(SKIP_HELP).sort()).toEqual([...apiReasons].sort());
  });
});

describe('security review', () => {
  it('test init will not write through a dangling symlink', async () => {
    const elsewhere = path.join(dir, 'elsewhere.yaml');
    fs.symlinkSync(elsewhere, path.join(dir, 'hookbase.tests.yaml'));
    await testInitCommand({});
    expect(process.exitCode).toBe(2);
    expect(fs.existsSync(elsewhere)).toBe(false);
  });

  it('fixtures pull refuses a destination ref that is not an id or slug, before calling the API', async () => {
    vi.mocked(api.pullDestinationFixtures).mockClear();
    for (const ref of ['..', '.', 'a/b', '%2e%2e']) {
      process.exitCode = undefined;
      await fixturesPullCommand({ destination: [ref] });
      expect(process.exitCode).toBe(2);
    }
    expect(api.pullDestinationFixtures).not.toHaveBeenCalled();
  });

  it('prints fixture file names without their control characters', async () => {
    setup({ 'orders-api/shop/a\n::warning title=x::y.json': fixture() });
    await testRunCommand([], {});
    expect(process.exitCode).toBe(0);
    expect(output()).toMatch(/a ::warning title=x::y\.json/);
    expect(output()).not.toMatch(/^::warning/m);
  });

  it('quotes the target in the workflow snippet', () => {
    expect(workflowSnippet('http://localhost:3000/?a=1&b=2')).toContain("--wait-for 'http://localhost:3000/?a=1&b=2' --junit");
    expect(workflowSnippet('http://localhost:3000')).toContain('--wait-for http://localhost:3000 --junit');
  });
});
