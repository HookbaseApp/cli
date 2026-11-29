/**
 * Checking an app's response against an `expect` block.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Ajv } from 'ajv';
import addFormatsModule from 'ajv-formats';
import type { BodyAssertion, Expectation, StatusSpec } from './config.js';
import { compileRegex, ConfigError } from './config.js';
import type { FixtureFile } from './fixtureFile.js';
import { formatPath, getAtPath, parsePath } from './path.js';

const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;

export interface ResponseSnapshot {
  status: number;
  /** Lower-cased names. */
  headers: Record<string, string>;
  bodyText: string;
  /** The body parsed as JSON, or the text when it isn't JSON. */
  body: unknown;
  latencyMs: number;
}

/** Does `status` satisfy the spec? `2xx` means 200–299, as Hookbase counts a delivery delivered. */
export function statusMatches(status: number, spec: StatusSpec): boolean {
  const items = Array.isArray(spec) ? spec : [spec];
  return items.some((item) => {
    if (typeof item === 'number') return status === item;
    const cls = Number(item[0]);
    return Math.floor(status / 100) === cls;
  });
}

export function describeStatusSpec(spec: StatusSpec): string {
  return (Array.isArray(spec) ? spec : [spec]).join(' or ');
}

/** A JSON value or text, bounded, for failure messages. */
export function preview(value: unknown, max = 120): string {
  let s: string;
  if (typeof value === 'string') s = JSON.stringify(value);
  else if (value === undefined) s = 'undefined';
  else {
    try {
      s = JSON.stringify(value) ?? String(value);
    } catch {
      s = String(value);
    }
  }
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err && typeof err === 'object' && 'message' in err) return String((err as { message: unknown }).message);
  return String(err);
}

function checkBodyAssertion(a: BodyAssertion, body: unknown): string | null {
  const segments = parsePath(a.path);
  const where = formatPath(segments);
  const at = getAtPath(body, segments);
  if (a.exists !== undefined) {
    if (a.exists && !at.found) return `body ${where} is missing`;
    if (!a.exists && at.found) return `body ${where} exists (${preview(at.value)}) but should not`;
    return null;
  }
  if (!at.found) return `body ${where} is missing`;
  if ('equals' in a) {
    return isDeepStrictEqual(at.value, a.equals) ? null : `body ${where} is ${preview(at.value)}, expected ${preview(a.equals)}`;
  }
  if (a.matches !== undefined) {
    const v = at.value;
    const text = typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v);
    return compileRegex(a.matches, `body ${where}`).test(text) ? null : `body ${where} is ${preview(v)}, which doesn't match ${a.matches}`;
  }
  return null;
}

/** Response-body schemas, compiled once per file per run. */
export class SchemaCache {
  private ajv: Ajv | null = null;
  private readonly compiled = new Map<string, ReturnType<Ajv['compile']>>();

  constructor(private readonly baseDir: string) {}

  /** Throws ConfigError for a missing or invalid schema file. */
  get(file: string): ReturnType<Ajv['compile']> {
    const abs = path.resolve(this.baseDir, file);
    let v = this.compiled.get(abs);
    if (v) return v;
    let schema: unknown;
    try {
      schema = JSON.parse(fs.readFileSync(abs, 'utf8'));
    } catch (err) {
      throw new ConfigError(`expect.schema ${file}: ${errorText(err)}`);
    }
    if (!this.ajv) {
      this.ajv = new Ajv({ allErrors: true, strict: false });
      addFormats(this.ajv);
    }
    try {
      v = this.ajv.compile(schema as object);
    } catch (err) {
      throw new ConfigError(`expect.schema ${file} is not a valid JSON Schema: ${errorText(err)}`);
    }
    this.compiled.set(abs, v);
    return v;
  }
}

/**
 * Every way the response falls short of `expect`, or [] when it passes. Throws ConfigError only
 * for a schema file that can't be used.
 */
export async function checkResponse(
  expect: Expectation,
  res: ResponseSnapshot,
  fixture: FixtureFile,
  schemas: SchemaCache,
): Promise<string[]> {
  const failures: string[] = [];
  const status = expect.status ?? '2xx';
  if (!statusMatches(res.status, status)) {
    failures.push(`status ${res.status}, expected ${describeStatusSpec(status)}`);
  }
  if (expect.maxLatencyMs !== undefined && res.latencyMs > expect.maxLatencyMs) {
    failures.push(`took ${res.latencyMs} ms, more than ${expect.maxLatencyMs} ms`);
  }
  for (const [name, want] of Object.entries(expect.headers ?? {})) {
    const got = res.headers[name.toLowerCase()];
    if (typeof want === 'string' || want.equals !== undefined) {
      const value = typeof want === 'string' ? want : want.equals!;
      if (got !== value) failures.push(`header ${name} is ${got === undefined ? 'missing' : preview(got)}, expected ${preview(value)}`);
    } else if (want.exists !== undefined) {
      if (want.exists && got === undefined) failures.push(`header ${name} is missing`);
      if (!want.exists && got !== undefined) failures.push(`header ${name} is present but should not be`);
    } else if (want.matches !== undefined) {
      if (got === undefined) failures.push(`header ${name} is missing`);
      else if (!compileRegex(want.matches, `header ${name}`).test(got)) failures.push(`header ${name} is ${preview(got)}, which doesn't match ${want.matches}`);
    }
  }
  for (const a of expect.body ?? []) {
    const f = checkBodyAssertion(a, res.body);
    if (f) failures.push(f);
  }
  if (expect.schema) {
    const validate = schemas.get(expect.schema);
    if (!validate(res.body)) {
      const errs = (validate.errors ?? []).slice(0, 3).map((e) => `${e.instancePath || '(body)'} ${e.message ?? 'is invalid'}`);
      failures.push(`body doesn't match ${expect.schema}: ${errs.join('; ')}`);
    }
  }
  if (expect.expr) {
    try {
      const jsonata = (await import('jsonata')).default;
      const result = await jsonata(expect.expr).evaluate({
        status: res.status,
        headers: res.headers,
        body: res.body,
        latencyMs: res.latencyMs,
        fixture,
      });
      if (!result) failures.push(`expr ${preview(expect.expr, 80)} was ${preview(result)}`);
    } catch (err) {
      failures.push(`expr ${preview(expect.expr, 80)} failed: ${errorText(err)}`);
    }
  }
  return failures;
}
