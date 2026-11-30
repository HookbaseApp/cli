/**
 * The fixture file, version 1: one webhook delivery as the app under test receives it. `hookbase
 * fixtures pull` writes these and `hookbase test run` sends them.
 *
 * A fixture holds the request Hookbase delivered (after the route's redaction policies and
 * transform), scrubbed by the API. It never holds a signature, the delivery and event ids, or the
 * values of the destination's custom and auth headers: `test run` signs each send with a test
 * secret, gives it fresh ids, and takes header values from the test config.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Ajv, type ErrorObject } from 'ajv';

export const FIXTURE_SCHEMA_URL = 'https://www.hookbase.app/schemas/fixture-v1.json';
export const FIXTURE_VERSION = 1;

export type BodyEncoding = 'json' | 'text' | 'none';

export interface FixtureOrigin {
  kind: 'event' | 'catalog' | 'manual';
  eventId: string | null;
  receivedAt: string | null;
  eventType: string | null;
  source: { id: string; slug: string; name: string } | null;
  route: { id: string; name: string | null } | null;
  destination: { id: string; slug: string; name: string } | null;
  catalog: { providerId: string; eventType: string } | null;
  deliveryStatus: string | null;
}

export interface OmittedHeader {
  name: string;
  /** `headers`: one of the destination's custom headers. `auth`: from its auth config. */
  from: 'headers' | 'auth';
}

export interface FixtureRequest {
  method: string;
  /** Path and query, appended to the test target. */
  path: string;
  headers: Record<string, string>;
  omittedHeaders: OmittedHeader[];
  bodyEncoding: BodyEncoding;
  /** A JSON value (`json`), a string (`text`) or null (`none`). */
  body: unknown;
}

export interface ScrubField {
  path: string;
  kind: string;
  by: string;
  count: number;
}

export interface FixtureScrub {
  version: number;
  fields: ScrubField[];
  kept: string[];
  warnings: string[];
}

export interface FixtureFile {
  $schema?: string;
  version: 1;
  origin: FixtureOrigin;
  request: FixtureRequest;
  scrub: FixtureScrub | null;
}

/** A fixture as `POST /destinations/:destId/fixtures` returns it. */
export interface ApiFixture {
  origin: {
    kind: 'event' | 'catalog';
    eventId: string;
    eventType: string | null;
    receivedAt: string | null;
    deliveryStatus: string | null;
    source: { id: string; slug: string; name: string };
    route: { id: string; name: string | null };
    catalog: { providerId: string; eventType: string } | null;
  };
  request: FixtureRequest;
  scrub: FixtureScrub;
}

export interface ApiDestination {
  id: string;
  slug: string;
  name: string;
  method?: string | null;
  path?: string;
}

/**
 * Headers a fixture never stores: `test run` sets them on every send (ids and the signature), or
 * the HTTP client does (framing). The same names are refused in the test config's `headers:`.
 */
export const RESERVED_HEADER_NAMES: ReadonlySet<string> = new Set([
  'host', 'content-length', 'transfer-encoding', 'connection',
  'webhook-id', 'webhook-timestamp', 'webhook-signature',
  'x-hookbase-id', 'x-hookbase-timestamp', 'x-hookbase-signature', 'x-hookbase-hop',
  'x-delivery-id', 'x-event-id',
]);

const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
// What fetch refuses to send: line breaks and NUL (header injection) and characters outside Latin-1.
const HEADER_VALUE_UNSENDABLE = /[\u0000\r\n]|[^\u0000-\u00ff]/;

/**
 * Why a header can't be sent, or null. The message names the header, never its value, since a
 * value can come from a secret.
 */
export function headerProblem(name: string, value: string): string | null {
  if (!HEADER_NAME_RE.test(name)) return `${JSON.stringify(name)} is not a valid header name`;
  if (HEADER_VALUE_UNSENDABLE.test(value)) return `${name} has a value that can't be sent (a line break, NUL or a character outside Latin-1)`;
  return null;
}

/**
 * The fixture file for one API fixture. Drops the per-delivery ids the API includes, and any value
 * for a header the API lists as omitted (the API never sends those; this is a second guard).
 */
export function fixtureFromApi(api: ApiFixture, destination: ApiDestination): FixtureFile {
  const omitted = new Set((api.request.omittedHeaders ?? []).map((h) => h.name.toLowerCase()));
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(api.request.headers ?? {})) {
    const lower = name.toLowerCase();
    if (!RESERVED_HEADER_NAMES.has(lower) && !omitted.has(lower)) headers[name] = value;
  }
  return {
    $schema: FIXTURE_SCHEMA_URL,
    version: FIXTURE_VERSION,
    origin: {
      kind: api.origin.kind,
      eventId: api.origin.eventId,
      receivedAt: api.origin.receivedAt,
      eventType: api.origin.eventType,
      source: api.origin.source,
      route: api.origin.route,
      destination: { id: destination.id, slug: destination.slug, name: destination.name },
      catalog: api.origin.catalog,
      deliveryStatus: api.origin.deliveryStatus,
    },
    request: {
      method: api.request.method,
      path: api.request.path,
      headers,
      omittedHeaders: api.request.omittedHeaders ?? [],
      bodyEncoding: api.request.bodyEncoding,
      body: api.request.body,
    },
    scrub: api.scrub ?? null,
  };
}

/**
 * The file's text: keys in a fixed order, 2-space indent, trailing newline, so a re-pull of the
 * same event diffs only where the delivery changed. The body keeps its own key order: it is what
 * gets sent.
 */
export function serializeFixture(f: FixtureFile): string {
  const o = f.origin;
  const r = f.request;
  const ordered = {
    $schema: f.$schema ?? FIXTURE_SCHEMA_URL,
    version: f.version,
    origin: {
      kind: o.kind,
      eventId: o.eventId,
      receivedAt: o.receivedAt,
      eventType: o.eventType,
      source: o.source ? { id: o.source.id, slug: o.source.slug, name: o.source.name } : null,
      route: o.route ? { id: o.route.id, name: o.route.name } : null,
      destination: o.destination ? { id: o.destination.id, slug: o.destination.slug, name: o.destination.name } : null,
      catalog: o.catalog ? { providerId: o.catalog.providerId, eventType: o.catalog.eventType } : null,
      deliveryStatus: o.deliveryStatus,
    },
    request: {
      method: r.method,
      path: r.path,
      headers: r.headers,
      omittedHeaders: r.omittedHeaders.map((h) => ({ name: h.name, from: h.from })),
      bodyEncoding: r.bodyEncoding,
      body: r.body,
    },
    scrub: f.scrub
      ? {
          version: f.scrub.version,
          fields: f.scrub.fields.map((x) => ({ path: x.path, kind: x.kind, by: x.by, count: x.count })),
          kept: f.scrub.kept,
          warnings: f.scrub.warnings,
        }
      : null,
  };
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

/** The bytes a send carries, or undefined for no body. */
export function fixtureBodyText(f: FixtureFile): string | undefined {
  switch (f.request.bodyEncoding) {
    case 'none':
      return undefined;
    case 'text':
      return f.request.body as string;
    case 'json':
      return JSON.stringify(f.request.body);
  }
}

// ---------------------------------------------------------------------------------------------
// File names
// ---------------------------------------------------------------------------------------------

const MAX_NAME_PART = 120;

/** One path component: `[A-Za-z0-9._-]` only, never `.`/`..`/empty, bounded. */
export function safeNamePart(value: string | null | undefined, fallback: string): string {
  let s = (value ?? '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, MAX_NAME_PART);
  if (s === '' || /^\.+$/.test(s)) s = fallback;
  return s;
}

/** `<dest>/<source>`, the directory under the fixtures root for this fixture. */
export function fixtureDir(root: string, f: FixtureFile): string {
  return path.join(
    root,
    safeNamePart(f.origin.destination?.slug, 'destination'),
    safeNamePart(f.origin.source?.slug, 'source'),
  );
}

/**
 * `<eventType>--<eventId8>.json`, or `<eventType>--catalog.json` for a catalog sample. With
 * `withRoute`, a `--r<route8>` suffix tells apart the same event delivered over two routes.
 */
export function fixtureFileName(f: FixtureFile, withRoute = false): string {
  const type = safeNamePart(f.origin.eventType, 'untyped');
  const tail = f.origin.kind === 'catalog' ? 'catalog' : safeNamePart((f.origin.eventId ?? '').slice(0, 8), 'manual');
  const route = withRoute && f.origin.route ? `--r${safeNamePart(f.origin.route.id.slice(0, 8), 'route')}` : '';
  return `${type}--${tail}${route}.json`;
}

/** What identifies one fixture across pulls: the event and the route it came over. */
export function fixtureKey(f: FixtureFile): string {
  return `${f.origin.kind}|${f.origin.eventId ?? ''}|${f.origin.route?.id ?? ''}`;
}

// ---------------------------------------------------------------------------------------------
// Reading and validating
// ---------------------------------------------------------------------------------------------

/** The JSON Schema of a v1 fixture file, published at FIXTURE_SCHEMA_URL. */
export const FIXTURE_JSON_SCHEMA = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: FIXTURE_SCHEMA_URL,
  title: 'Hookbase webhook fixture (v1)',
  type: 'object',
  required: ['version', 'origin', 'request'],
  properties: {
    $schema: { type: 'string' },
    version: { const: 1 },
    origin: {
      type: 'object',
      required: ['kind'],
      properties: {
        kind: { enum: ['event', 'catalog', 'manual'] },
        eventId: { type: ['string', 'null'] },
        receivedAt: { type: ['string', 'null'] },
        eventType: { type: ['string', 'null'] },
        source: {
          anyOf: [
            { type: 'null' },
            { type: 'object', required: ['id', 'slug'], properties: { id: { type: 'string' }, slug: { type: 'string' }, name: { type: 'string' } } },
          ],
        },
        route: {
          anyOf: [
            { type: 'null' },
            { type: 'object', required: ['id'], properties: { id: { type: 'string' }, name: { type: ['string', 'null'] } } },
          ],
        },
        destination: {
          anyOf: [
            { type: 'null' },
            { type: 'object', required: ['id', 'slug'], properties: { id: { type: 'string' }, slug: { type: 'string' }, name: { type: 'string' } } },
          ],
        },
        catalog: {
          anyOf: [
            { type: 'null' },
            { type: 'object', required: ['providerId', 'eventType'], properties: { providerId: { type: 'string' }, eventType: { type: 'string' } } },
          ],
        },
        deliveryStatus: { type: ['string', 'null'] },
      },
    },
    request: {
      type: 'object',
      required: ['method', 'path', 'bodyEncoding'],
      properties: {
        method: { type: 'string', pattern: '^[A-Za-z]+$' },
        path: { type: 'string', pattern: '^/' },
        headers: { type: 'object', additionalProperties: { type: 'string' } },
        omittedHeaders: {
          type: 'array',
          items: { type: 'object', required: ['name', 'from'], properties: { name: { type: 'string' }, from: { enum: ['headers', 'auth'] } } },
        },
        bodyEncoding: { enum: ['json', 'text', 'none'] },
        body: {},
      },
      allOf: [
        { if: { properties: { bodyEncoding: { const: 'text' } } }, then: { required: ['body'], properties: { body: { type: 'string' } } } },
        { if: { properties: { bodyEncoding: { const: 'json' } } }, then: { required: ['body'] } },
      ],
    },
    scrub: {
      anyOf: [
        { type: 'null' },
        {
          type: 'object',
          properties: {
            version: { type: 'integer' },
            fields: {
              type: 'array',
              items: {
                type: 'object',
                properties: { path: { type: 'string' }, kind: { type: 'string' }, by: { type: 'string' }, count: { type: 'integer' } },
              },
            },
            kept: { type: 'array', items: { type: 'string' } },
            warnings: { type: 'array', items: { type: 'string' } },
          },
        },
      ],
    },
  },
} as const;

let validator: ReturnType<Ajv['compile']> | null = null;

function formatAjvError(e: ErrorObject): string {
  const where = e.instancePath ? e.instancePath.slice(1).replace(/\//g, '.') : '(root)';
  return `${where}: ${e.message ?? 'is invalid'}`;
}

/** Problems with a parsed fixture, or [] if it is a valid v1 fixture. */
export function validateFixture(value: unknown): string[] {
  validator ??= new Ajv({ allErrors: true, strict: false }).compile(FIXTURE_JSON_SCHEMA);
  if (validator(value)) {
    const problems: string[] = [];
    for (const [name, header] of Object.entries((value as FixtureFile).request.headers ?? {})) {
      if (RESERVED_HEADER_NAMES.has(name.toLowerCase())) {
        problems.push(`request.headers: "${name}" is set by test run on every send; remove it from the fixture`);
        continue;
      }
      const problem = headerProblem(name, header);
      if (problem) problems.push(`request.headers: ${problem}`);
    }
    return problems;
  }
  return (validator.errors ?? []).filter((e) => e.keyword !== 'if').map(formatAjvError);
}

export class FixtureFileError extends Error {
  constructor(readonly file: string, readonly problems: string[]) {
    super(`${file}: ${problems.join('; ')}`);
    this.name = 'FixtureFileError';
  }
}

/** Read and validate one fixture file. Throws FixtureFileError. */
export function readFixture(file: string): FixtureFile {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new FixtureFileError(file, [`can't be read (${(err as NodeJS.ErrnoException).code ?? 'error'})`]);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    throw new FixtureFileError(file, [`is not valid JSON (${(err as Error).message})`]);
  }
  const problems = validateFixture(value);
  if (problems.length > 0) throw new FixtureFileError(file, problems);
  const f = value as FixtureFile;
  f.request.headers ??= {};
  f.request.omittedHeaders ??= [];
  f.scrub ??= null;
  if (f.request.bodyEncoding === 'none') f.request.body = null;
  return f;
}

/** Every `*.json` file under `root`, sorted, as paths relative to `root` with `/` separators. */
export function listFixtureFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, rel: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), childRel);
      else if (entry.isFile() && entry.name.endsWith('.json')) out.push(childRel);
    }
  };
  walk(root, '');
  return out.sort();
}
