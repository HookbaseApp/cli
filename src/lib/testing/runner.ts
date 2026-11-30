/**
 * `hookbase test run`: send each fixture to the app under test, signed with a test secret, and
 * check the responses.
 */
import { createHash, randomUUID } from 'node:crypto';
import * as path from 'node:path';
import type { Expectation, TestConfig, TestEntry } from './config.js';
import { type FixtureFile, fixtureBodyText, FixtureFileError, headerProblem, listFixtureFiles, readFixture } from './fixtureFile.js';
import { matchesEventType, matchesFileGlob } from './glob.js';
import { signatureHeaders } from './sign.js';
import { checkResponse, type ResponseSnapshot, SchemaCache } from './assert.js';

/** How much of a response is read for assertions. The rest is dropped. */
export const MAX_RESPONSE_BYTES = 1024 * 1024;
/** How much of a response a failure report shows. */
export const EXCERPT_BYTES = 2048;

export interface PlannedCase {
  /** Absolute path of the fixture file. */
  file: string;
  /** Path relative to the fixtures directory, `/`-separated. */
  rel: string;
  fixture: FixtureFile;
  expect: Expectation;
  /** The path sent (the fixture's, or a test entry's override). */
  path: string;
  /** Why it's skipped, or null. */
  skip: string | null;
}

export type Outcome = 'passed' | 'failed' | 'error' | 'skipped';

export interface CaseResult {
  case: PlannedCase;
  outcome: Outcome;
  /** Assertion failures (`failed`) or the transport error (`error`). */
  failures: string[];
  method: string;
  url: string | null;
  status: number | null;
  latencyMs: number | null;
  /** The start of the response body, for reports. */
  excerpt: string | null;
}

// ---------------------------------------------------------------------------------------------
// Selecting and planning
// ---------------------------------------------------------------------------------------------

export interface SelectOptions {
  /** File globs relative to the fixtures directory; none means every file. */
  globs: string[];
  /** Event type globs (`--event-type`). */
  eventTypes: string[];
}

export interface Selection {
  cases: PlannedCase[];
  /** Files that aren't valid fixtures. Running stops on these (exit 2). */
  invalid: FixtureFileError[];
}

function entryMatches(entry: TestEntry, rel: string, f: FixtureFile): boolean {
  const m = entry.match;
  if (!m) return true;
  const types = m.eventType as string[] | undefined;
  const files = m.file as string[] | undefined;
  if (types && !matchesEventType(f.origin.eventType, types)) return false;
  if (files && !files.some((g) => matchesFileGlob(rel, g))) return false;
  return true;
}

/**
 * The expectation for one fixture: the defaults, then each matching test entry in order. Scalars
 * (status, maxLatencyMs, expr, schema) are replaced, headers merged, body assertions appended.
 * Any matching entry with `skip` skips the fixture.
 */
export function planCase(config: TestConfig, file: string, rel: string, fixture: FixtureFile): PlannedCase {
  const expect: Expectation = { ...config.defaults.expect, body: [...(config.defaults.expect.body ?? [])] };
  let sendPath = fixture.request.path;
  let skip: string | null = null;
  for (const entry of config.tests) {
    if (!entryMatches(entry, rel, fixture)) continue;
    if (entry.skip) skip = typeof entry.skip === 'string' ? entry.skip : 'skipped in config';
    if (entry.path) sendPath = entry.path;
    const e = entry.expect;
    if (!e) continue;
    if (e.status !== undefined) expect.status = e.status;
    if (e.maxLatencyMs !== undefined) expect.maxLatencyMs = e.maxLatencyMs;
    if (e.expr !== undefined) expect.expr = e.expr;
    if (e.schema !== undefined) expect.schema = e.schema;
    if (e.headers) expect.headers = { ...(expect.headers ?? {}), ...e.headers };
    if (e.body) expect.body = [...(expect.body ?? []), ...e.body];
  }
  return { file, rel, fixture, expect, path: sendPath, skip };
}

/** Production order: oldest receivedAt first, undated last, then by file. */
function compareCases(a: PlannedCase, b: PlannedCase): number {
  const ta = a.fixture.origin.receivedAt ? Date.parse(a.fixture.origin.receivedAt) : NaN;
  const tb = b.fixture.origin.receivedAt ? Date.parse(b.fixture.origin.receivedAt) : NaN;
  if (!Number.isNaN(ta) || !Number.isNaN(tb)) {
    if (Number.isNaN(ta)) return 1;
    if (Number.isNaN(tb)) return -1;
    if (ta !== tb) return ta - tb;
  }
  return a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0;
}

export function selectCases(config: TestConfig, opts: SelectOptions): Selection {
  const cases: PlannedCase[] = [];
  const invalid: FixtureFileError[] = [];
  for (const rel of listFixtureFiles(config.fixtures)) {
    if (opts.globs.length > 0 && !opts.globs.some((g) => matchesFileGlob(rel, g))) continue;
    const file = path.join(config.fixtures, ...rel.split('/'));
    let fixture: FixtureFile;
    try {
      fixture = readFixture(file);
    } catch (err) {
      if (err instanceof FixtureFileError) {
        invalid.push(new FixtureFileError(rel, err.problems));
        continue;
      }
      throw err;
    }
    if (!matchesEventType(fixture.origin.eventType, opts.eventTypes)) continue;
    cases.push(planCase(config, file, rel, fixture));
  }
  cases.sort(compareCases);
  return { cases, invalid };
}

/**
 * Header names the fixtures were delivered with that a run won't send: the destination's custom
 * and auth headers, whose values never leave Hookbase, unless the config's `headers:` sets them.
 */
export function unsentHeaders(cases: PlannedCase[], configHeaders: Record<string, string>): Array<{ name: string; from: string; count: number }> {
  const set = new Set(Object.keys(configHeaders).map((h) => h.toLowerCase()));
  const out = new Map<string, { name: string; from: string; count: number }>();
  for (const c of cases) {
    if (c.skip) continue;
    for (const h of c.fixture.request.omittedHeaders) {
      const key = h.name.toLowerCase();
      if (set.has(key)) continue;
      const entry = out.get(key) ?? { name: h.name, from: h.from, count: 0 };
      entry.count++;
      out.set(key, entry);
    }
  }
  return [...out.values()];
}

// ---------------------------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------------------------

export interface SendOptions {
  target: string;
  timeoutMs: number;
  ids: 'fresh' | 'stable';
  /** HMAC key of the test secret; null sends unsigned. */
  signingKey: Buffer | null;
  headers: Record<string, string>;
  schemas: SchemaCache;
  /** Seconds since the epoch; a parameter for tests. */
  now?: () => number;
}

/**
 * `target` + `sendPath`. The target's path prefix and query are kept, and the result must stay
 * under that prefix: a fixture path like `/%2e%2e/admin` would otherwise climb out of it.
 */
export function joinTarget(target: string, sendPath: string): string {
  const base = new URL(target);
  const prefix = base.pathname.replace(/\/+$/, '');
  const rel = sendPath.startsWith('/') ? sendPath : `/${sendPath}`;
  let url = `${base.origin}${prefix}${rel}`;
  if (base.search.length > 1) url += `${rel.includes('?') ? '&' : '?'}${base.search.slice(1)}`;
  if (prefix) {
    const p = new URL(url).pathname;
    if (p !== prefix && !p.startsWith(`${prefix}/`)) throw new Error(`the fixture's path leaves the target's base path ${prefix}`);
  }
  return url;
}

/** A UUID derived from `name`, the same on every run (`ids: stable`). */
export function stableUuid(name: string): string {
  const h = createHash('sha256').update(name).digest();
  h[6] = (h[6] & 0x0f) | 0x80;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

function idsFor(c: PlannedCase, mode: 'fresh' | 'stable'): { deliveryId: string; eventId: string } {
  if (mode === 'fresh') return { deliveryId: randomUUID(), eventId: randomUUID() };
  return {
    deliveryId: stableUuid(`delivery|${c.rel}`),
    eventId: c.fixture.origin.eventId ?? stableUuid(`event|${c.rel}`),
  };
}

/** The request for one case, headers in the order a Hookbase delivery has them. */
export function buildRequest(c: PlannedCase, opts: SendOptions): { url: string; method: string; headers: Array<[string, string]>; body: string | undefined } {
  const method = c.fixture.request.method.toUpperCase();
  const body = fixtureBodyText(c.fixture);
  const override = new Set(Object.keys(opts.headers).map((h) => h.toLowerCase()));
  const headers: Array<[string, string]> = [];
  for (const [name, value] of Object.entries(c.fixture.request.headers)) {
    if (!override.has(name.toLowerCase())) headers.push([name, value]);
  }
  for (const [name, value] of Object.entries(opts.headers)) headers.push([name, value]);
  const { deliveryId, eventId } = idsFor(c, opts.ids);
  headers.push(['X-Delivery-ID', deliveryId], ['X-Event-ID', eventId]);
  if (opts.signingKey) {
    const ts = opts.now ? opts.now() : Math.floor(Date.now() / 1000);
    for (const [name, value] of Object.entries(signatureHeaders(opts.signingKey, deliveryId, ts, body ?? ''))) headers.push([name, value]);
  }
  for (const [name, value] of headers) {
    const problem = headerProblem(name, value);
    if (problem) throw new Error(problem);
  }
  return { url: joinTarget(opts.target, c.path), method, headers, body };
}

/** Read at most `max` bytes of the body; the rest is cancelled. */
async function readBounded(res: Response, max: number): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const room = max - total;
      chunks.push(value.length > room ? value.subarray(0, room) : value);
      total += Math.min(value.length, room);
      if (total >= max) {
        await reader.cancel();
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === 'TimeoutError') return 'timed out';
    const cause = (err as Error & { cause?: { code?: string; message?: string } }).cause;
    if (cause?.code) return `${err.message} (${cause.code})`;
    if (cause?.message) return `${err.message}: ${cause.message}`;
    return err.message;
  }
  return String(err);
}

export async function runCase(c: PlannedCase, opts: SendOptions): Promise<CaseResult> {
  const base = { case: c, method: c.fixture.request.method.toUpperCase(), url: null, status: null, latencyMs: null, excerpt: null };
  if (c.skip) return { ...base, outcome: 'skipped', failures: [c.skip] };
  let req: ReturnType<typeof buildRequest>;
  try {
    req = buildRequest(c, opts);
  } catch (err) {
    return { ...base, outcome: 'error', failures: [errorMessage(err)] };
  }
  const started = performance.now();
  let res: Response;
  let text: string;
  try {
    res = await fetch(req.url, {
      method: req.method,
      headers: req.headers,
      body: req.body,
      redirect: 'manual',
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
    text = await readBounded(res, MAX_RESPONSE_BYTES);
  } catch (err) {
    return { ...base, url: req.url, outcome: 'error', failures: [errorMessage(err)], latencyMs: Math.round(performance.now() - started) };
  }
  const latencyMs = Math.round(performance.now() - started);
  let parsed: unknown = text;
  if (text.trim() !== '') {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  // No prototype, so a check on a header named like `constructor` sees only the response.
  const headers = Object.create(null) as Record<string, string>;
  res.headers.forEach((value, name) => {
    headers[name.toLowerCase()] = value;
  });
  const snapshot: ResponseSnapshot = { status: res.status, headers, bodyText: text, body: parsed, latencyMs };
  const failures = await checkResponse(c.expect, snapshot, c.fixture, opts.schemas);
  return {
    ...base,
    url: req.url,
    outcome: failures.length > 0 ? 'failed' : 'passed',
    failures,
    status: res.status,
    latencyMs,
    excerpt: text.length > EXCERPT_BYTES ? `${text.slice(0, EXCERPT_BYTES)}…` : text,
  };
}

/**
 * Run the cases with at most `concurrency` in flight, reporting each as it finishes. With
 * `bail`, nothing new starts after the first failure; the rest are reported as skipped.
 */
export async function runCases(
  cases: PlannedCase[],
  opts: SendOptions & { concurrency: number; bail: boolean; onResult?: (r: CaseResult) => void },
): Promise<CaseResult[]> {
  const results: CaseResult[] = new Array(cases.length);
  let next = 0;
  let stopped = false;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      if (i >= cases.length) return;
      const c = cases[i];
      const r: CaseResult = stopped
        ? { case: c, outcome: 'skipped', failures: ['not run (--bail)'], method: c.fixture.request.method.toUpperCase(), url: null, status: null, latencyMs: null, excerpt: null }
        : await runCase(c, opts);
      if (opts.bail && (r.outcome === 'failed' || r.outcome === 'error')) stopped = true;
      results[i] = r;
      opts.onResult?.(r);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(opts.concurrency, cases.length)) }, worker));
  return results;
}

/**
 * Poll `url` until the app answers with a status under 500, or `timeoutMs` passes. Returns the
 * last problem on timeout, null when ready.
 */
export async function waitForReady(url: string, timeoutMs: number, intervalMs = 500): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  let last = 'no response';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(Math.min(5000, Math.max(100, deadline - Date.now()))) });
      await res.body?.cancel();
      if (res.status < 500) return null;
      last = `status ${res.status}`;
    } catch (err) {
      last = errorMessage(err);
    }
    await new Promise((r) => setTimeout(r, Math.min(intervalMs, Math.max(0, deadline - Date.now()))));
  }
  return last;
}
