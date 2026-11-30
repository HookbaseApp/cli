/**
 * `hookbase fixtures pull` (and `test run --fresh`): ask the API for a destination's scrubbed
 * fixtures and write them as files.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as api from '../api.js';
import { CommandExit, EXIT_USAGE } from './exit.js';
import {
  type FixtureFile,
  fixtureDir,
  fixtureFileName,
  fixtureFromApi,
  fixtureKey,
  listFixtureFiles,
  readFixture,
  serializeFixture,
} from './fixtureFile.js';

export type UpdateMode = 'missing' | 'refresh' | 'replace';

export interface PullOptions {
  destinations: string[];
  mode: 'events' | 'catalog';
  eventTypes?: string[];
  eventIds?: string[];
  routeIds?: string[];
  perType: number;
  limit: number;
  includeFailed: boolean;
  keep: string[];
  scrub: Array<{ path: string; kind?: string }>;
  providerId?: string;
  /** The fixtures root directory. */
  out: string;
  update: UpdateMode;
  dryRun: boolean;
  /** Seconds to sleep; a parameter for tests. */
  sleep?: (seconds: number) => Promise<void>;
}

export interface WrittenFile {
  /** Relative to the fixtures root, `/`-separated. */
  file: string;
  action: 'added' | 'updated' | 'unchanged' | 'removed';
  eventType: string | null;
  eventId: string | null;
  scrubbed: Array<{ path: string; kind: string; by: string }>;
  warnings: string[];
}

export interface DestinationPullReport {
  ref: string;
  destination: { id: string; slug: string; name: string } | null;
  files: WrittenFile[];
  skipped: api.FixturesPullResponse['skipped'];
  skippedOmitted: number;
  /** Left over when a pass made no progress. */
  pending: api.FixturesPullResponse['pending'];
  /** Refresh: fixtures whose events are gone (kept as they were). */
  expired: string[];
  scanned: number;
}

export class PullApiError extends Error {
  constructor(readonly destination: string, readonly status: number, message: string, readonly code?: string) {
    super(message);
    this.name = 'PullApiError';
  }
}

/** At most this many passes over `pending`. Each must make progress anyway. */
const MAX_PENDING_PASSES = 20;
/** The API takes at most 50 ids per request. */
const IDS_PER_REQUEST = 50;
const MAX_RETRY_AFTER_SECONDS = 60;

const defaultSleep = (s: number): Promise<void> => new Promise((r) => setTimeout(r, s * 1000));

function toRel(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join('/');
}

/** One API call, waiting out one 429 with its retryAfter. Throws PullApiError. */
async function call(ref: string, body: api.FixturesPullRequest, sleep: (s: number) => Promise<void>): Promise<api.FixturesPullResponse> {
  let res = await api.pullDestinationFixtures(ref, body);
  if (res.status === 429 && res.retryAfter !== undefined && res.retryAfter <= MAX_RETRY_AFTER_SECONDS) {
    await sleep(Math.max(1, res.retryAfter));
    res = await api.pullDestinationFixtures(ref, body);
  }
  if (res.error || !res.data) {
    throw new PullApiError(ref, res.status, res.error ?? `Request failed (HTTP ${res.status})`, res.code);
  }
  return res.data;
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

interface Collected {
  destination: api.FixturesPullResponse['destination'] | null;
  fixtures: Map<string, FixtureFile>;
  skipped: api.FixturesPullResponse['skipped'];
  skippedOmitted: number;
  pending: api.FixturesPullResponse['pending'];
  notFound: Set<string>;
  scanned: number;
}

/**
 * Run `first` (one or more requests), then ask again by id for whatever came back pending, until
 * nothing is pending or a pass adds nothing new (a render that keeps failing comes back pending
 * every time).
 */
async function collect(ref: string, first: api.FixturesPullRequest[], again: api.FixturesPullRequest, sleep: (s: number) => Promise<void>): Promise<Collected> {
  const out: Collected = { destination: null, fixtures: new Map(), skipped: [], skippedOmitted: 0, pending: [], notFound: new Set(), scanned: 0 };
  const absorb = (r: api.FixturesPullResponse): number => {
    out.destination ??= r.destination;
    let added = 0;
    for (const f of r.fixtures) {
      const file = fixtureFromApi(f, r.destination);
      const key = fixtureKey(file);
      if (!out.fixtures.has(key)) added++;
      out.fixtures.set(key, file);
    }
    out.skipped.push(...r.skipped);
    out.skippedOmitted += r.skippedOmitted ?? 0;
    for (const id of r.notFound ?? []) out.notFound.add(id);
    out.scanned += r.scanned ?? 0;
    return added;
  };

  let pending: api.FixturesPullResponse['pending'] = [];
  for (const body of first) {
    const r = await call(ref, body, sleep);
    absorb(r);
    pending.push(...r.pending);
  }
  for (let pass = 0; pending.length > 0; pass++) {
    const ids = [...new Set(pending.map((p) => p.eventId))];
    if (pass >= MAX_PENDING_PASSES) break;
    const next: api.FixturesPullResponse['pending'] = [];
    let added = 0;
    for (const chunk of chunks(ids, IDS_PER_REQUEST)) {
      const r = await call(ref, { ...again, eventIds: chunk, limit: IDS_PER_REQUEST }, sleep);
      added += absorb(r);
      next.push(...r.pending);
    }
    // Pending entries we already have (another route's delivery of the same event) don't count.
    pending = next.filter((p) => ![...out.fixtures.values()].some((f) => f.origin.eventId === p.eventId && f.origin.route?.id === p.routeId));
    if (added === 0) break;
  }
  out.pending = pending;
  // A skip that a later pass rendered isn't a skip.
  out.skipped = out.skipped.filter((s) => !s.eventId || ![...out.fixtures.values()].some((f) => f.origin.eventId === s.eventId && f.origin.route?.id === s.routeId));
  return out;
}

interface ExistingFixture {
  abs: string;
  rel: string;
  fixture: FixtureFile;
}

/** Fixture files under `root` that came from this destination (matched by id or slug). */
function existingFor(root: string, ref: string): ExistingFixture[] {
  const out: ExistingFixture[] = [];
  for (const rel of listFixtureFiles(root)) {
    const abs = path.join(root, ...rel.split('/'));
    let fixture: FixtureFile;
    try {
      fixture = readFixture(abs);
    } catch {
      continue;
    }
    const d = fixture.origin.destination;
    if (d && (d.id === ref.toLowerCase() || d.slug === ref)) out.push({ abs, rel, fixture });
  }
  return out;
}

/** A file name not taken by another fixture, on disk or in this run (case-insensitively). */
/**
 * File names in use, compared case-insensitively: a checkout on macOS or Windows can't hold two
 * names that differ only in case. Files a replace is removing count as free.
 */
export class NameIndex {
  private readonly dirs = new Map<string, Set<string>>();

  constructor(private readonly freed: ReadonlySet<string> = new Set()) {}

  private names(dir: string): Set<string> {
    let names = this.dirs.get(dir);
    if (!names) {
      names = new Set();
      try {
        for (const n of fs.readdirSync(dir)) {
          if (!this.freed.has(path.join(dir, n))) names.add(n.toLowerCase());
        }
      } catch {
        // No directory yet: nothing taken.
      }
      this.dirs.set(dir, names);
    }
    return names;
  }

  taken(abs: string): boolean {
    return this.names(path.dirname(abs)).has(path.basename(abs).toLowerCase());
  }

  claim(abs: string): void {
    this.names(path.dirname(abs)).add(path.basename(abs).toLowerCase());
  }
}

/** The first free name of `<type>--<id8>`, `<type>--<id8>--r<route8>`, then numbered. */
function choosePath(root: string, f: FixtureFile, index: NameIndex): string {
  const dir = fixtureDir(root, f);
  const candidates = [fixtureFileName(f), fixtureFileName(f, true)];
  const last = candidates[1].replace(/\.json$/, '');
  for (let n = 2; candidates.length < 1000; n++) candidates.push(`${last}--${n}.json`);
  for (const name of candidates) {
    const abs = path.join(dir, name);
    if (!index.taken(abs)) {
      index.claim(abs);
      return abs;
    }
  }
  throw new Error(`No free file name for ${candidates[0]} in ${dir}`);
}

function describe(rel: string, f: FixtureFile, action: WrittenFile['action']): WrittenFile {
  return {
    file: rel,
    action,
    eventType: f.origin.eventType,
    eventId: f.origin.eventId,
    scrubbed: (f.scrub?.fields ?? []).map((x) => ({ path: x.path, kind: x.kind, by: x.by })),
    warnings: f.scrub?.warnings ?? [],
  };
}

/**
 * Make `dir` under `root` without following symlinks, so a committed symlink at
 * `.hookbase/fixtures/<dest>` can't make a pull write somewhere else.
 */
function ensureDirUnder(root: string, dir: string): void {
  const rel = path.relative(root, dir);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new CommandExit(EXIT_USAGE, `${dir} is outside ${root}`);
  fs.mkdirSync(root, { recursive: true });
  let cur = root;
  for (const part of rel.split(path.sep).filter(Boolean)) {
    cur = path.join(cur, part);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      fs.mkdirSync(cur);
      continue;
    }
    if (!st.isDirectory()) {
      throw new CommandExit(EXIT_USAGE, `${path.relative(process.cwd(), cur)} is not a directory (a symlink?); fixtures aren't written through it`);
    }
  }
}

/** Write a new fixture, never over an existing file, or rewrite one in place (a regular file only). */
function write(root: string, abs: string, text: string, o: { dryRun: boolean; rewrite: boolean }): void {
  if (o.dryRun) return;
  ensureDirUnder(root, path.dirname(abs));
  const shown = path.relative(process.cwd(), abs);
  if (o.rewrite) {
    if (!fs.lstatSync(abs).isFile()) throw new CommandExit(EXIT_USAGE, `${shown} is not a regular file; not rewriting it`);
    fs.writeFileSync(abs, text);
    return;
  }
  try {
    fs.writeFileSync(abs, text, { flag: 'wx' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new CommandExit(EXIT_USAGE, `${shown} already exists (a symlink?); not overwriting it`);
    throw err;
  }
}

function baseRequest(o: PullOptions): api.FixturesPullRequest {
  const body: api.FixturesPullRequest = { mode: o.mode, perType: o.perType, limit: o.limit, includeFailed: o.includeFailed, keep: o.keep, scrub: o.scrub };
  if (o.routeIds?.length) body.routeIds = o.routeIds;
  if (o.providerId) body.providerId = o.providerId;
  return body;
}

/** Pull one destination's fixtures and write them. Throws PullApiError. */
export async function pullDestination(ref: string, o: PullOptions): Promise<DestinationPullReport> {
  const sleep = o.sleep ?? defaultSleep;
  const existing = existingFor(o.out, ref);
  const base = baseRequest(o);
  const report: DestinationPullReport = { ref, destination: null, files: [], skipped: [], skippedOmitted: 0, pending: [], expired: [], scanned: 0 };

  if (o.update === 'refresh') {
    // Ask again for exactly the fixtures on disk; rewrite only those.
    const byKey = new Map(existing.map((e) => [fixtureKey(e.fixture), e]));
    const eventIds = [...new Set(existing.filter((e) => e.fixture.origin.kind === 'event' && e.fixture.origin.eventId).map((e) => e.fixture.origin.eventId!))];
    const catalogByProvider = new Map<string, string[]>();
    for (const e of existing) {
      if (e.fixture.origin.kind !== 'catalog' || !e.fixture.origin.eventId) continue;
      const provider = e.fixture.origin.catalog?.providerId ?? '';
      catalogByProvider.set(provider, [...(catalogByProvider.get(provider) ?? []), e.fixture.origin.eventId]);
    }
    const requests: Array<{ first: api.FixturesPullRequest[]; again: api.FixturesPullRequest }> = [];
    if (eventIds.length > 0) {
      const again = { ...base, mode: 'events' as const, providerId: undefined };
      requests.push({ first: chunks(eventIds, IDS_PER_REQUEST).map((c) => ({ ...again, eventIds: c, limit: IDS_PER_REQUEST })), again });
    }
    for (const [provider, ids] of catalogByProvider) {
      const again = { ...base, mode: 'catalog' as const, ...(provider ? { providerId: provider } : {}) };
      requests.push({ first: chunks(ids, IDS_PER_REQUEST).map((c) => ({ ...again, eventIds: c, limit: IDS_PER_REQUEST })), again });
    }
    for (const r of requests) {
      const got = await collect(ref, r.first, r.again, sleep);
      report.destination ??= got.destination && { id: got.destination.id, slug: got.destination.slug, name: got.destination.name };
      report.skipped.push(...got.skipped);
      report.skippedOmitted += got.skippedOmitted;
      report.pending.push(...got.pending);
      for (const [key, f] of got.fixtures) {
        const e = byKey.get(key);
        if (!e) continue;
        const text = serializeFixture(f);
        const before = fs.readFileSync(e.abs, 'utf8');
        if (text !== before) write(o.out, e.abs, text, { dryRun: o.dryRun, rewrite: true });
        report.files.push(describe(e.rel, f, text === before ? 'unchanged' : 'updated'));
      }
      for (const id of got.notFound) {
        for (const e of existing) if (e.fixture.origin.eventId === id) report.expired.push(e.rel);
      }
    }
    return report;
  }

  const first = { ...base, ...(o.eventTypes?.length ? { eventTypes: o.eventTypes } : {}), ...(o.eventIds?.length ? { eventIds: o.eventIds } : {}) };
  const got = await collect(ref, [first], base, sleep);
  report.destination = got.destination && { id: got.destination.id, slug: got.destination.slug, name: got.destination.name };
  report.skipped = got.skipped;
  report.skippedOmitted = got.skippedOmitted;
  report.pending = got.pending;
  report.scanned = got.scanned;
  const destId = got.destination?.id;
  const mine = existing.filter((e) => !destId || e.fixture.origin.destination?.id === destId);

  const freed = new Set<string>();
  if (o.update === 'replace') {
    // Only now that the pull succeeded: remove this destination's old fixtures.
    for (const e of mine) {
      if (!o.dryRun) fs.rmSync(e.abs, { force: true });
      freed.add(e.abs);
      report.files.push(describe(e.rel, e.fixture, 'removed'));
    }
  }
  const names = new NameIndex(freed);
  const keep = o.update === 'replace' ? [] : mine;
  const haveKeys = new Set(keep.map((e) => fixtureKey(e.fixture)));
  // How many fixtures each (route, event type) group already has.
  const groupKey = (f: FixtureFile): string => `${f.origin.kind}|${f.origin.route?.id ?? ''}|${f.origin.eventType ?? ''}`;
  const groupCount = new Map<string, number>();
  for (const e of keep) groupCount.set(groupKey(e.fixture), (groupCount.get(groupKey(e.fixture)) ?? 0) + 1);
  const askedById = (o.eventIds?.length ?? 0) > 0;

  for (const [key, f] of got.fixtures) {
    if (haveKeys.has(key)) continue;
    const g = groupKey(f);
    const n = groupCount.get(g) ?? 0;
    // Fill each group up to perType; fixtures asked for by id are always written.
    if (!askedById && n >= o.perType) continue;
    groupCount.set(g, n + 1);
    const abs = choosePath(o.out, f, names);
    write(o.out, abs, serializeFixture(f), { dryRun: o.dryRun, rewrite: false });
    report.files.push(describe(toRel(o.out, abs), f, 'added'));
  }
  return report;
}
