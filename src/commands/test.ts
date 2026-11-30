/**
 * `hookbase test run`: send fixture files to the app under test, signed with a test secret, and
 * fail when its responses don't meet the config's expectations. `hookbase test init` sets it up.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as logger from '../lib/logger.js';
import { SchemaCache } from '../lib/testing/assert.js';
import { CONFIG_FILE_NAMES, ConfigError, loadTestConfig, MAX_CONCURRENCY, MAX_TIMEOUT_MS, type TestConfig } from '../lib/testing/config.js';
import { CommandExit, EXIT_FAILED, EXIT_OK, EXIT_USAGE } from '../lib/testing/exit.js';
import { printResult, printSummary, terminalSafe } from '../lib/testing/report/console.js';
import { writeGithubOutput } from '../lib/testing/report/github.js';
import { junitXml } from '../lib/testing/report/junit.js';
import { jsonReport, summarize } from '../lib/testing/report/summary.js';
import { type CaseResult, type PlannedCase, runCases, selectCases, unsentHeaders, waitForReady } from '../lib/testing/runner.js';
import { decodeSigningSecret, generateSigningSecret, SigningSecretError } from '../lib/testing/sign.js';
import { reportExit, resolvePullOptions, runPull } from './fixtures.js';

export interface TestRunFlags {
  target?: string;
  concurrency?: string;
  timeout?: string;
  ids?: string;
  waitFor?: string;
  bail?: boolean;
  /** commander's --no-sign: false when given. */
  sign?: boolean;
  eventType?: string[];
  config?: string;
  junit?: string;
  json?: boolean;
  fresh?: boolean;
  allowEmpty?: boolean;
}

function intFlag(value: string | undefined, name: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new CommandExit(EXIT_USAGE, `${name} must be a whole number from ${min} to ${max}`);
  return n;
}

function httpUrl(value: string, what: string): string {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    throw new CommandExit(EXIT_USAGE, `${what} ${JSON.stringify(value)} is not a URL`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new CommandExit(EXIT_USAGE, `${what} must be an http:// or https:// URL`);
  if (u.username || u.password) throw new CommandExit(EXIT_USAGE, `${what} must not contain credentials; set an Authorization header under headers: instead`);
  // The parsed form, so a raw line break or tab in the value never reaches a report.
  return u.pathname === '/' && !u.search && !u.hash ? u.origin : u.href;
}

/** The HMAC key, or null for unsigned sends. Never prints the secret. */
export function resolveSigningKey(config: TestConfig, flags: TestRunFlags, env: NodeJS.ProcessEnv = process.env): Buffer | null {
  if (flags.sign === false || config.signing.mode === 'none') return null;
  let secret: string;
  let from: string;
  if (config.signing.mode === 'inline') {
    secret = config.signing.secret;
    from = 'signing.secret';
  } else {
    const name = config.signing.secretEnv;
    const value = env[name];
    if (!value) {
      throw new CommandExit(
        EXIT_USAGE,
        `${name} is not set. Set it to the test signing secret your app verifies with (hookbase test init makes one), or use --no-sign / signing: none.`,
      );
    }
    secret = value.trim();
    from = name;
  }
  try {
    return decodeSigningSecret(secret);
  } catch (err) {
    if (err instanceof SigningSecretError) throw new CommandExit(EXIT_USAGE, `${from}: ${err.message}`);
    throw err;
  }
}

/** Problems a run would hit on every fixture, found before anything is sent. */
async function preflight(cases: PlannedCase[], schemas: SchemaCache): Promise<void> {
  const exprs = new Set<string>();
  for (const c of cases) {
    if (c.skip) continue;
    if (c.expect.schema) {
      try {
        schemas.get(c.expect.schema);
      } catch (err) {
        if (err instanceof ConfigError) throw new CommandExit(EXIT_USAGE, err.message);
        throw err;
      }
    }
    if (c.expect.expr) exprs.add(c.expect.expr);
  }
  if (exprs.size > 0) {
    const jsonata = (await import('jsonata')).default;
    for (const e of exprs) {
      try {
        jsonata(e);
      } catch (err) {
        throw new CommandExit(EXIT_USAGE, `expect.expr ${JSON.stringify(e)}: ${(err as { message?: string }).message ?? String(err)}`);
      }
    }
  }
}

export async function testRunCommand(globs: string[], flags: TestRunFlags): Promise<void> {
  const json = !!flags.json;
  let tempDir: string | null = null;
  try {
    let config: TestConfig;
    try {
      config = loadTestConfig({ cwd: process.cwd(), file: flags.config });
    } catch (err) {
      if (err instanceof ConfigError) throw new CommandExit(EXIT_USAGE, err.message);
      throw err;
    }
    const rawTarget = flags.target ?? config.target;
    if (!rawTarget) {
      throw new CommandExit(EXIT_USAGE, `No target. Pass --target <base-url> or set target: in ${CONFIG_FILE_NAMES[0]} (hookbase test init writes one).`);
    }
    const target = httpUrl(rawTarget, 'target');
    const concurrency = intFlag(flags.concurrency, '--concurrency', 1, MAX_CONCURRENCY) ?? config.concurrency;
    const timeoutMs = intFlag(flags.timeout, '--timeout', 100, MAX_TIMEOUT_MS) ?? config.timeoutMs;
    const ids = (flags.ids ?? config.ids) as TestConfig['ids'];
    if (ids !== 'fresh' && ids !== 'stable') throw new CommandExit(EXIT_USAGE, '--ids must be fresh or stable');
    const rawWaitFor = flags.waitFor ? { url: flags.waitFor, timeoutMs: config.waitFor?.timeoutMs ?? 60_000 } : config.waitFor;
    const waitFor = rawWaitFor && { ...rawWaitFor, url: httpUrl(rawWaitFor.url, 'wait-for') };
    const signingKey = resolveSigningKey(config, flags);

    if (flags.fresh) {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hookbase-fixtures-'));
      const o = resolvePullOptions({}, config, process.cwd());
      o.out = tempDir;
      o.update = 'missing';
      o.dryRun = false;
      if (!json) logger.info(`Pulling fresh fixtures for ${o.destinations.join(', ')}`);
      await runPull(o, { json: true });
      config = { ...config, fixtures: tempDir };
    }

    const { cases, invalid } = selectCases(config, { globs, eventTypes: flags.eventType ?? [] });
    if (invalid.length > 0) {
      const lines = invalid.map((e) => `${terminalSafe(e.file)}:\n    ${e.problems.map(terminalSafe).join('\n    ')}`);
      throw new CommandExit(EXIT_USAGE, `Invalid fixture files:\n  ${lines.join('\n  ')}`);
    }
    if (cases.length === 0) {
      const where = path.relative(process.cwd(), config.fixtures) || '.';
      if (flags.allowEmpty) {
        if (json) process.stdout.write(`${JSON.stringify(jsonReport([], summarize([], 0), target), null, 2)}\n`);
        else logger.info(`No fixtures matched in ${where}.`);
        process.exitCode = EXIT_OK;
        return;
      }
      throw new CommandExit(EXIT_USAGE, `No fixtures matched in ${where}. Pull some with "hookbase fixtures pull -d <destination>", or pass --allow-empty.`);
    }
    const schemas = new SchemaCache(config.dir);
    await preflight(cases, schemas);

    if (!json) {
      logger.log(`${logger.bold('Webhook tests')} ${logger.dimText(`${cases.length} fixture${cases.length === 1 ? '' : 's'} → ${target}${signingKey ? '' : ' (unsigned)'}`)}`);
      for (const h of unsentHeaders(cases, config.headers)) {
        logger.warn(
          `${h.count} fixture${h.count === 1 ? ' was' : 's were'} delivered with ${terminalSafe(h.name)} (${h.from === 'auth' ? 'destination auth' : 'a custom header'}), which isn't sent. Set it under headers: if your app needs it.`,
        );
      }
      logger.log('');
    }
    if (waitFor) {
      const spin = json ? null : logger.spinner(`Waiting for ${waitFor.url}`);
      const problem = await waitForReady(waitFor.url, waitFor.timeoutMs);
      spin?.stop();
      if (problem) throw new CommandExit(EXIT_FAILED, `${waitFor.url} wasn't ready after ${Math.round(waitFor.timeoutMs / 1000)} s (${terminalSafe(problem)})`);
    }

    const started = performance.now();
    const results: CaseResult[] = await runCases(cases, {
      target,
      timeoutMs,
      ids,
      signingKey,
      headers: config.headers,
      schemas,
      concurrency,
      bail: !!flags.bail,
      onResult: json ? undefined : printResult,
    });
    const summary = summarize(results, Math.round(performance.now() - started));

    if (flags.junit) {
      const file = path.resolve(process.cwd(), flags.junit);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, junitXml(results, { durationMs: summary.durationMs }));
    }
    // In GitHub Actions: annotations and the job summary. Under --json, annotations go to stderr so stdout stays a JSON document.
    writeGithubOutput(results, summary, target, process.env, json ? (l) => void process.stderr.write(`${l}\n`) : undefined);
    if (json) process.stdout.write(`${JSON.stringify(jsonReport(results, summary, target), null, 2)}\n`);
    else {
      printSummary(summary);
      if (flags.junit) logger.dim(`JUnit report: ${path.relative(process.cwd(), path.resolve(flags.junit))}`);
    }
    process.exitCode = summary.failed + summary.errors > 0 ? EXIT_FAILED : EXIT_OK;
  } catch (err) {
    if (err instanceof CommandExit) {
      reportExit(err, json);
      return;
    }
    throw err;
  } finally {
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------
// test init
// ---------------------------------------------------------------------------------------------

export interface TestInitFlags {
  target?: string;
  destination?: string[];
  force?: boolean;
}

export function configTemplate(opts: { target: string; destinations: string[] }): string {
  const dests = opts.destinations.length > 0 ? opts.destinations : ['my-api'];
  return `# Webhook tests for "hookbase test run". https://www.hookbase.app/docs/receive/guide/ci-testing
version: 1

# Base URL of the app under test. Each fixture's path is appended to it.
# \${VAR:-default} reads an environment variable (never HOOKBASE_API_KEY, the signing
# secret or CI tokens). Treat this file as code: it decides where fixtures are sent.
target: \${WEBHOOK_TEST_TARGET:-${opts.target}}

# Where "hookbase fixtures pull" writes fixtures and "test run" reads them.
fixtures: .hookbase/fixtures

# Requests are signed like a Hookbase delivery (Standard Webhooks), with a TEST secret
# your app is configured to accept in this environment. Never use the destination's real secret.
signing:
  secretEnv: HOOKBASE_TEST_SIGNING_SECRET
# signing: none        # send unsigned

# fresh: new X-Delivery-ID / webhook-id values every run (a persistent DB won't dedupe them).
# stable: the same ids every run.
ids: fresh

# Headers to add, e.g. the custom or auth headers the destination sends (their values never
# leave Hookbase, so fixtures list them by name only).
# headers:
#   Authorization: Bearer \${WEBHOOK_TEST_TOKEN}

timeoutMs: 30000
concurrency: 1        # 1 sends in the order Hookbase received the events

# Wait for the app before sending.
# waitFor:
#   url: ${opts.target.replace(/\/+$/, '')}/health
#   timeoutMs: 60000

# What "hookbase fixtures pull" (and "test run --fresh") asks for.
pull:
  destinations: [${dests.map((d) => JSON.stringify(d)).join(', ')}]
  mode: events          # catalog: provider sample payloads (every plan)
  perType: 1
  limit: 20
  # keep: ["$.customer.name"]                # leave a value the scrubber would replace
  # scrub: [{ path: "$.notes", kind: name }]  # scrub one it wouldn't

defaults:
  expect:
    status: 2xx       # what Hookbase counts as delivered

# Per-fixture expectations. Matching entries apply in order: scalars replace, body checks add up.
tests: []
#  - match: { eventType: "payment_intent.*" }
#    expect:
#      status: 200
#      maxLatencyMs: 2000
#      body:
#        - { path: "$.received", equals: true }
#  - match: { file: "**/invoice.*" }
#    skip: "not handled yet"
`;
}

/** `value` as one shell word. */
function shellWord(value: string): string {
  return /^[A-Za-z0-9_.:/@%+=,-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

export function workflowSnippet(target: string): string {
  return `      - name: Start the app
        run: npm start &        # your app, configured with the same test secret
        env:
          HOOKBASE_TEST_SIGNING_SECRET: \${{ secrets.HOOKBASE_TEST_SIGNING_SECRET }}
      - name: Webhook tests
        run: npx --yes @hookbase/cli@2 test run --wait-for ${shellWord(target)} --junit webhook-tests.xml
        env:
          HOOKBASE_TEST_SIGNING_SECRET: \${{ secrets.HOOKBASE_TEST_SIGNING_SECRET }}`;
}

export async function testInitCommand(flags: TestInitFlags): Promise<void> {
  try {
    const target = httpUrl(flags.target ?? 'http://localhost:3000', 'target');
    const existing = CONFIG_FILE_NAMES.map((n) => path.join(process.cwd(), n)).find((f) => fs.existsSync(f));
    if (existing && !flags.force) {
      throw new CommandExit(EXIT_USAGE, `${path.basename(existing)} already exists; pass --force to overwrite it`);
    }
    // Overwrite the file that's there; a .json one is replaced by the .yaml, which is read first.
    const file = existing && !existing.endsWith('.json') ? existing : path.join(process.cwd(), CONFIG_FILE_NAMES[0]);
    try {
      // wx unless --force: never write through a file (or a dangling symlink) that appeared meanwhile.
      fs.writeFileSync(file, configTemplate({ target, destinations: flags.destination ?? [] }), { flag: flags.force ? 'w' : 'wx' });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new CommandExit(EXIT_USAGE, `${path.basename(file)} already exists; pass --force to overwrite it`);
      throw err;
    }
    const secret = generateSigningSecret();
    logger.success(`Wrote ${path.basename(file)}`);
    logger.log('');
    logger.log(`A test signing secret for your app's test environment and CI (not the destination's real secret):`);
    logger.log('');
    logger.log(`  ${secret}`);
    logger.log('');
    logger.log('1. Configure your app to verify webhooks with it when testing, and save it as the');
    logger.log('   HOOKBASE_TEST_SIGNING_SECRET secret in CI. It is not shown again.');
    logger.log('2. Pull fixtures:   hookbase fixtures pull');
    logger.log('3. Review and commit .hookbase/fixtures, then run:   hookbase test run');
    logger.log('');
    logger.log('GitHub Actions steps:');
    logger.log('');
    logger.log(workflowSnippet(target));
    process.exitCode = EXIT_OK;
  } catch (err) {
    if (err instanceof CommandExit) {
      reportExit(err, false);
      return;
    }
    throw err;
  }
}
