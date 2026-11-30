/**
 * `hookbase.tests.yaml` (or `.yml`, `.json`): what `hookbase test run` sends fixtures to and what
 * it expects back. Every field is optional; flags override the file.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Ajv, type ErrorObject } from 'ajv';
import { parseDocument } from 'yaml';
import { headerProblem, RESERVED_HEADER_NAMES } from './fixtureFile.js';
import { parsePath, PathSyntaxError } from './path.js';

export const CONFIG_FILE_NAMES = ['hookbase.tests.yaml', 'hookbase.tests.yml', 'hookbase.tests.json'] as const;
export const DEFAULT_FIXTURES_DIR = '.hookbase/fixtures';
export const DEFAULT_SECRET_ENV = 'HOOKBASE_TEST_SIGNING_SECRET';
export const DEFAULT_TIMEOUT_MS = 30_000;
export const MAX_TIMEOUT_MS = 60_000;
export const MAX_CONCURRENCY = 32;

export type StatusSpec = number | string | Array<number | string>;

export type HeaderExpectation = string | { equals?: string; matches?: string; exists?: boolean };

export interface BodyAssertion {
  path: string;
  equals?: unknown;
  exists?: boolean;
  matches?: string;
}

export interface Expectation {
  status?: StatusSpec;
  maxLatencyMs?: number;
  headers?: Record<string, HeaderExpectation>;
  body?: BodyAssertion[];
  /** JSONata over `{status, headers, body, latencyMs, fixture}`; must be truthy. */
  expr?: string;
  /** A JSON Schema file the response body must match, relative to the config file. */
  schema?: string;
}

export interface TestEntry {
  match?: { eventType?: string | string[]; file?: string | string[] };
  /** Send to this path instead of the fixture's. */
  path?: string;
  /** true, or the reason. */
  skip?: boolean | string;
  expect?: Expectation;
}

export interface PullConfig {
  destinations?: string[];
  mode?: 'events' | 'catalog';
  eventTypes?: string[];
  routeIds?: string[];
  perType?: number;
  limit?: number;
  includeFailed?: boolean;
  keep?: string[];
  scrub?: Array<string | { path: string; kind?: string }>;
  providerId?: string;
}

export type SigningConfig =
  | { mode: 'env'; secretEnv: string }
  | { mode: 'inline'; secret: string }
  | { mode: 'none' };

export interface TestConfig {
  /** The config file, or null when none was found. */
  file: string | null;
  /** Relative paths in the config resolve from here (the config's directory, else the cwd). */
  dir: string;
  target?: string;
  fixtures: string;
  signing: SigningConfig;
  ids: 'fresh' | 'stable';
  headers: Record<string, string>;
  timeoutMs: number;
  concurrency: number;
  waitFor?: { url: string; timeoutMs: number };
  pull?: PullConfig;
  defaults: { expect: Expectation };
  tests: TestEntry[];
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

// ---------------------------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------------------------

const statusSchema = {
  anyOf: [
    { type: 'integer', minimum: 100, maximum: 599 },
    { type: 'string', pattern: '^[1-5]xx$' },
    {
      type: 'array',
      minItems: 1,
      items: { anyOf: [{ type: 'integer', minimum: 100, maximum: 599 }, { type: 'string', pattern: '^[1-5]xx$' }] },
    },
  ],
};

const stringOrList = { anyOf: [{ type: 'string', minLength: 1 }, { type: 'array', items: { type: 'string', minLength: 1 } }] };

const expectSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    status: statusSchema,
    maxLatencyMs: { type: 'integer', minimum: 1 },
    headers: {
      type: 'object',
      additionalProperties: {
        anyOf: [
          { type: 'string' },
          {
            type: 'object',
            additionalProperties: false,
            properties: { equals: { type: 'string' }, matches: { type: 'string' }, exists: { type: 'boolean' } },
          },
        ],
      },
    },
    body: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['path'],
        properties: { path: { type: 'string', minLength: 1 }, equals: {}, exists: { type: 'boolean' }, matches: { type: 'string' } },
      },
    },
    expr: { type: 'string', minLength: 1 },
    schema: { type: 'string', minLength: 1 },
  },
};

const CONFIG_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    version: { const: 1 },
    target: { type: 'string', minLength: 1 },
    fixtures: { type: 'string', minLength: 1 },
    signing: {
      anyOf: [
        { const: 'none' },
        {
          type: 'object',
          additionalProperties: false,
          properties: { secretEnv: { type: 'string', pattern: '^[A-Za-z_][A-Za-z0-9_]*$' }, secret: { type: 'string', minLength: 1 } },
        },
      ],
    },
    ids: { enum: ['fresh', 'stable'] },
    headers: { type: 'object', additionalProperties: { type: 'string' } },
    timeoutMs: { type: 'integer', minimum: 100, maximum: MAX_TIMEOUT_MS },
    concurrency: { type: 'integer', minimum: 1, maximum: MAX_CONCURRENCY },
    waitFor: {
      type: 'object',
      additionalProperties: false,
      required: ['url'],
      properties: { url: { type: 'string', minLength: 1 }, timeoutMs: { type: 'integer', minimum: 100, maximum: 600_000 } },
    },
    pull: {
      type: 'object',
      additionalProperties: false,
      properties: {
        destinations: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
        mode: { enum: ['events', 'catalog'] },
        eventTypes: { type: 'array', items: { type: 'string', minLength: 1 } },
        routeIds: { type: 'array', items: { type: 'string', minLength: 1 } },
        perType: { type: 'integer', minimum: 1, maximum: 5 },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
        includeFailed: { type: 'boolean' },
        keep: { type: 'array', items: { type: 'string', minLength: 1 } },
        scrub: {
          type: 'array',
          items: {
            anyOf: [
              { type: 'string', minLength: 1 },
              { type: 'object', additionalProperties: false, required: ['path'], properties: { path: { type: 'string' }, kind: { type: 'string' } } },
            ],
          },
        },
        providerId: { type: 'string', minLength: 1 },
      },
    },
    defaults: {
      type: 'object',
      additionalProperties: false,
      properties: { expect: expectSchema },
    },
    tests: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          match: {
            type: 'object',
            additionalProperties: false,
            properties: { eventType: stringOrList, file: stringOrList },
          },
          path: { type: 'string', pattern: '^/' },
          skip: { anyOf: [{ type: 'boolean' }, { type: 'string' }] },
          expect: expectSchema,
        },
      },
    },
  },
};

let configValidator: ReturnType<Ajv['compile']> | null = null;

function describeAjvError(e: ErrorObject): string {
  const where = e.instancePath ? e.instancePath.slice(1).replace(/\/(\d+)(?=\/|$)/g, '[$1]').replace(/\//g, '.') : '(top level)';
  if (e.keyword === 'additionalProperties') {
    return `${where}: unknown key "${(e.params as { additionalProperty: string }).additionalProperty}"`;
  }
  return `${where}: ${e.message ?? 'is invalid'}`;
}

const ANY_OF_HINTS: Array<[RegExp, string]> = [
  [/\.status$|^status$/, 'must be a status code (200), a class ("2xx") or a list of them'],
  [/^signing$/, 'must be "none" or {secretEnv: NAME} or {secret: whsec_...}'],
  [/\.headers\.[^.]+$/, 'must be a string or {equals|matches|exists}'],
  [/\.match\.(eventType|file)$/, 'must be a glob or a list of globs'],
  [/^pull\.scrub\[\d+\]$/, 'must be a path or {path, kind}'],
];

/**
 * One line per problem. A value that fits none of an anyOf's branches gets one message for the
 * anyOf, not one per branch.
 */
function summarizeAjvErrors(errors: ErrorObject[]): string[] {
  const anyOfPaths = errors.filter((e) => e.keyword === 'anyOf').map((e) => e.instancePath);
  const lines = errors
    .filter((e) => e.keyword !== 'if')
    .filter((e) => e.keyword === 'anyOf' || !anyOfPaths.some((p) => e.instancePath === p || e.instancePath.startsWith(`${p}/`)))
    .map((e) => {
      if (e.keyword !== 'anyOf') return describeAjvError(e);
      const where = describeAjvError({ ...e, message: '' }).replace(/: $/, '');
      const hint = ANY_OF_HINTS.find(([re]) => re.test(where))?.[1] ?? 'has the wrong type';
      return `${where}: ${hint}`;
    });
  return [...new Set(lines)];
}

// ---------------------------------------------------------------------------------------------
// Interpolation
// ---------------------------------------------------------------------------------------------

const VAR_RE = /\$\$\{|\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

/** Credentials of Hookbase and of the CI job, which the config can never read. */
const BLOCKED_ENV = new Set(['HOOKBASE_API_KEY', 'GITHUB_TOKEN', 'GH_TOKEN', 'CI_JOB_TOKEN']);
const BLOCKED_ENV_PREFIXES = ['ACTIONS_'];

/**
 * Whether the config may not read this variable. Config values can be sent to the target (and
 * `target` is itself a config value), so a config that could read the API key, the CI job's
 * tokens or the signing secret could send them anywhere. `secretEnvs` are the signing secret's
 * variables, read only through `signing.secretEnv`.
 */
export function isBlockedEnv(name: string, secretEnvs: readonly string[] = []): boolean {
  return BLOCKED_ENV.has(name) || BLOCKED_ENV_PREFIXES.some((p) => name.startsWith(p)) || secretEnvs.includes(name);
}

/**
 * `${VAR}` and `${VAR:-default}` in string values (not keys), after parsing, so a variable can't
 * change the file's structure. `$${` is a literal `${`. A variable that is unset (or empty, with
 * a default) takes the default; unset with no default is an error. A `blocked` variable is an
 * error whether or not it is set.
 */
export function interpolate(value: unknown, env: NodeJS.ProcessEnv, where = '', blocked: (name: string) => boolean = () => false): unknown {
  if (typeof value === 'string') {
    return value.replace(VAR_RE, (whole: string, name: string | undefined, fallback: string | undefined) => {
      if (whole === '$${') return '${';
      if (blocked(name!)) {
        throw new ConfigError(`${where || '(value)'}: the config can't read ${name}, because config values can be sent to the target`);
      }
      const v = env[name!];
      if (fallback !== undefined) return v === undefined || v === '' ? fallback : v;
      if (v === undefined) {
        throw new ConfigError(`${where || '(value)'}: environment variable ${name} is not set (use \${${name}:-default} for a default)`);
      }
      return v;
    });
  }
  if (Array.isArray(value)) return value.map((v, i) => interpolate(v, env, `${where}[${i}]`, blocked));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      Object.defineProperty(out, k, { value: interpolate(v, env, where ? `${where}.${k}` : k, blocked), enumerable: true, writable: true, configurable: true });
    }
    return out;
  }
  return value;
}

// ---------------------------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------------------------

/** The config file to use: the one named, else the first of CONFIG_FILE_NAMES in `cwd`. */
export function findConfigFile(cwd: string, explicit?: string): string | null {
  if (explicit) {
    const file = path.resolve(cwd, explicit);
    if (!fs.existsSync(file)) throw new ConfigError(`Config file not found: ${explicit}`);
    return file;
  }
  for (const name of CONFIG_FILE_NAMES) {
    const file = path.join(cwd, name);
    if (fs.existsSync(file)) return file;
  }
  return null;
}

function parseConfigText(file: string, text: string): unknown {
  if (file.endsWith('.json')) {
    try {
      return JSON.parse(text);
    } catch (err) {
      throw new ConfigError(`${path.basename(file)} is not valid JSON: ${(err as Error).message}`);
    }
  }
  const doc = parseDocument(text, { prettyErrors: true, uniqueKeys: true });
  if (doc.errors.length > 0) {
    throw new ConfigError(`${path.basename(file)}: ${doc.errors.map((e) => e.message).join('\n')}`);
  }
  // maxAliasCount bounds alias expansion ("billion laughs"); going over it throws.
  try {
    return doc.toJS({ maxAliasCount: 100 }) ?? {};
  } catch (err) {
    throw new ConfigError(`${path.basename(file)}: ${(err as Error).message}`);
  }
}

function asList(v: string | string[] | undefined): string[] | undefined {
  if (v === undefined) return undefined;
  return Array.isArray(v) ? v : [v];
}

function checkPaths(expect: Expectation | undefined, where: string): void {
  for (const [i, a] of (expect?.body ?? []).entries()) {
    try {
      parsePath(a.path);
    } catch (err) {
      if (err instanceof PathSyntaxError) throw new ConfigError(`${where}.body[${i}].path: ${err.message}`);
      throw err;
    }
    const checks = ['equals', 'exists', 'matches'].filter((k) => k in a);
    if (checks.length !== 1) throw new ConfigError(`${where}.body[${i}]: give exactly one of equals, exists or matches`);
    if (a.matches !== undefined) compileRegex(a.matches, `${where}.body[${i}].matches`);
  }
  for (const [name, h] of Object.entries(expect?.headers ?? {})) {
    if (typeof h === 'object') {
      const checks = ['equals', 'exists', 'matches'].filter((k) => k in h);
      if (checks.length !== 1) throw new ConfigError(`${where}.headers.${name}: give exactly one of equals, exists or matches`);
      if (h.matches !== undefined) compileRegex(h.matches, `${where}.headers.${name}.matches`);
    }
  }
}

/** `"re"` or `"/re/flags"`. Throws ConfigError. */
export function compileRegex(source: string, where: string): RegExp {
  const m = /^\/([\s\S]*)\/([dgimsuvy]*)$/.exec(source);
  try {
    return m ? new RegExp(m[1], m[2].replace(/[gy]/g, '')) : new RegExp(source);
  } catch (err) {
    // The engine's message repeats the pattern, which can hold an interpolated value: keep the reason only.
    const reason = /: ([^:]+)$/.exec((err as Error).message)?.[1];
    throw new ConfigError(`${where}: invalid regular expression${reason ? ` (${reason})` : ''}`);
  }
}

/**
 * Load the test config. With no file, every setting is its default and `target` must come from
 * `--target`. Throws ConfigError.
 */
export function loadTestConfig(opts: { cwd: string; file?: string; env?: NodeJS.ProcessEnv }): TestConfig {
  const env = opts.env ?? process.env;
  const file = findConfigFile(opts.cwd, opts.file);
  let raw: unknown = {};
  if (file) {
    raw = parseConfigText(file, fs.readFileSync(file, 'utf8'));
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ConfigError(`${path.basename(file)} must be a mapping of settings`);
    }
    const rawSecretEnv = (raw as { signing?: { secretEnv?: unknown } }).signing?.secretEnv;
    if (typeof rawSecretEnv === 'string' && rawSecretEnv.includes('$')) {
      throw new ConfigError(`signing.secretEnv: give the variable's name itself (e.g. ${DEFAULT_SECRET_ENV}), not a \${...} reference`);
    }
    const secretEnvs = [DEFAULT_SECRET_ENV, ...(typeof rawSecretEnv === 'string' ? [rawSecretEnv] : [])];
    raw = interpolate(raw, env, '', (name) => isBlockedEnv(name, secretEnvs));
    configValidator ??= new Ajv({ allErrors: true, strict: false }).compile(CONFIG_SCHEMA);
    if (!configValidator(raw)) {
      throw new ConfigError(`${path.basename(file)}:\n  ${summarizeAjvErrors(configValidator.errors ?? []).join('\n  ')}`);
    }
  }
  const c = raw as {
    target?: string;
    fixtures?: string;
    signing?: 'none' | { secretEnv?: string; secret?: string };
    ids?: 'fresh' | 'stable';
    headers?: Record<string, string>;
    timeoutMs?: number;
    concurrency?: number;
    waitFor?: { url: string; timeoutMs?: number };
    pull?: PullConfig;
    defaults?: { expect?: Expectation };
    tests?: TestEntry[];
  };
  const dir = file ? path.dirname(file) : opts.cwd;

  let signing: SigningConfig;
  if (c.signing === 'none') signing = { mode: 'none' };
  else if (c.signing?.secret !== undefined && c.signing.secretEnv !== undefined) {
    throw new ConfigError('signing: give secretEnv or secret, not both');
  } else if (c.signing?.secret !== undefined) signing = { mode: 'inline', secret: c.signing.secret };
  else signing = { mode: 'env', secretEnv: c.signing?.secretEnv ?? DEFAULT_SECRET_ENV };
  if (signing.mode === 'env' && isBlockedEnv(signing.secretEnv)) {
    throw new ConfigError(`signing.secretEnv: ${signing.secretEnv} is a credential, not a test signing secret`);
  }

  const headers = c.headers ?? {};
  for (const [name, value] of Object.entries(headers)) {
    if (RESERVED_HEADER_NAMES.has(name.toLowerCase())) {
      throw new ConfigError(`headers.${name}: test run sets this header itself`);
    }
    const problem = headerProblem(name, value);
    if (problem) throw new ConfigError(`headers: ${problem}`);
  }

  const tests = (c.tests ?? []).map((t, i) => {
    checkPaths(t.expect, `tests[${i}].expect`);
    return {
      ...t,
      match: t.match ? { eventType: asList(t.match.eventType), file: asList(t.match.file) } : undefined,
    };
  });
  checkPaths(c.defaults?.expect, 'defaults.expect');

  return {
    file,
    dir,
    target: c.target,
    fixtures: path.resolve(dir, c.fixtures ?? DEFAULT_FIXTURES_DIR),
    signing,
    ids: c.ids ?? 'fresh',
    headers,
    timeoutMs: c.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    concurrency: c.concurrency ?? 1,
    waitFor: c.waitFor ? { url: c.waitFor.url, timeoutMs: c.waitFor.timeoutMs ?? 60_000 } : undefined,
    pull: c.pull,
    defaults: { expect: { status: '2xx', ...(c.defaults?.expect ?? {}) } },
    tests,
  };
}
