/**
 * Agent skills the Hookbase site publishes under Agent Skills Discovery RFC v0.2.0
 * (https://github.com/cloudflare/agent-skills-discovery-rfc), for `hookbase skills`.
 *
 * The index at /.well-known/agent-skills/index.json lists each skill's name, type, description,
 * url and digest. A `skill-md` skill is one SKILL.md file; its digest is `sha256:<hex>` over the
 * file's raw bytes, and content that doesn't match it is never shown or written. Publisher:
 * frontend-next src/lib/skills.ts and src/app/.well-known/agent-skills/index.json/route.ts.
 */
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { DEFAULT_SITE_URL } from './config.js';
import { CommandExit, EXIT_API, EXIT_USAGE } from './testing/exit.js';

const require = createRequire(import.meta.url);
const pkg = require('../../package.json') as { version: string };

export const INDEX_PATH = '/.well-known/agent-skills/index.json';
export const FETCH_TIMEOUT_MS = 15_000;
/** Redirects followed per request, each checked against the allowed origin. */
export const MAX_REDIRECTS = 3;
/** SKILL.md downloads in flight at once. */
export const MAX_PARALLEL_DOWNLOADS = 4;
export const MAX_INDEX_BYTES = 1024 * 1024;
export const MAX_SKILL_BYTES = 1024 * 1024;
/** Project skills directory Claude Code reads. */
export const DEFAULT_SKILLS_DIR = path.join('.claude', 'skills');
/** Project skills directory read by Cursor, OpenHands, Warp and other Agent Skills tools. */
export const AGENTS_SKILLS_DIR = path.join('.agents', 'skills');

const PRODUCTION_ORIGIN = new URL(DEFAULT_SITE_URL).origin;
/** RFC name rule: 1-64 of a-z, 0-9 and single hyphens, not at either end. */
const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface SkillEntry {
  name: string;
  type: 'skill-md';
  description: string;
  /** As published; may be relative to the index URL. */
  url: string;
  digest: string;
}

export interface SkillIndex {
  indexUrl: string;
  skills: SkillEntry[];
  /** Entries that were skipped, and why. */
  warnings: string[];
}

export interface FetchedSkill {
  entry: SkillEntry;
  /** Where it was fetched from. */
  url: string;
  /** Verified against entry.digest. */
  bytes: Buffer;
}

export type InstallAction = 'added' | 'updated' | 'unchanged';

export interface PlannedWrite {
  name: string;
  /** Absolute path of the SKILL.md. */
  file: string;
  action: InstallAction;
  digest: string;
  bytes: Buffer;
}

export function isValidSkillName(name: unknown): name is string {
  return typeof name === 'string' && name.length <= 64 && NAME_RE.test(name);
}

export function assertSkillName(name: string): string {
  if (!isValidSkillName(name)) {
    throw new CommandExit(
      EXIT_USAGE,
      `Invalid skill name ${JSON.stringify(name)}: use 1-64 lowercase letters, digits and single hyphens, not starting or ending with a hyphen`,
    );
  }
  return name;
}

export function sha256Digest(bytes: Uint8Array): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

/** The site's origin (scheme, host, port) from HOOKBASE_SITE_URL or the config. */
export function siteOrigin(base: string): URL {
  let u: URL;
  try {
    u = new URL(base);
  } catch {
    throw new CommandExit(EXIT_USAGE, `Site URL ${JSON.stringify(base)} is not a valid URL (set by HOOKBASE_SITE_URL or siteUrl in the config)`);
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new CommandExit(EXIT_USAGE, `Site URL ${JSON.stringify(base)} must be http or https`);
  }
  return new URL(u.origin);
}

export function skillsIndexUrl(base: string): string {
  return new URL(INDEX_PATH, siteOrigin(base)).href;
}

function fetchErrorText(err: unknown): string {
  if (err instanceof Error && err.name === 'TimeoutError') return `timed out after ${FETCH_TIMEOUT_MS / 1000} s`;
  if (err instanceof Error && err.name === 'AbortError') return 'cancelled';
  const cause = err instanceof Error ? (err.cause as { code?: string; message?: string } | undefined) : undefined;
  return cause?.code || cause?.message || (err instanceof Error ? err.message : String(err));
}

/** Read a body, stopping once it passes maxBytes. Null when it is too large. */
async function readCapped(res: Response, maxBytes: number): Promise<Buffer | null> {
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/**
 * The site-origin rule for every URL fetched: production URLs move onto an overridden site (the
 * site's index lists absolute www.hookbase.app URLs even when served by staging or a local build,
 * so an override never reaches production), and then only the configured site's origin is allowed.
 * Null when the URL is on another origin.
 */
function allowedUrl(u: URL, site: URL): URL | null {
  let out = u;
  if (out.origin === PRODUCTION_ORIGIN && site.origin !== PRODUCTION_ORIGIN) out = new URL(out.pathname + out.search, site);
  if (out.origin !== site.origin) return null;
  out = new URL(out.href);
  out.hash = '';
  return out;
}

/**
 * GET a URL on the site's origin and read at most maxBytes. Redirects are followed by hand (at
 * most MAX_REDIRECTS), each target checked against the same origin rule, so a redirect can't take
 * a fetch to another host. Times out after FETCH_TIMEOUT_MS; `signal` cancels it early.
 */
async function fetchBytes(
  url: string,
  what: string,
  o: { site: URL; maxBytes: number; accept: string; signal?: AbortSignal },
): Promise<Buffer> {
  const tooLarge = (at: string) => new CommandExit(EXIT_API, `Not using ${what} from ${at}: it is larger than ${o.maxBytes / 1024} KiB`);
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const signal = o.signal ? AbortSignal.any([timeout, o.signal]) : timeout;
  let current = url;
  try {
    for (let hops = 0; ; hops++) {
      if (new URL(current).origin !== o.site.origin) {
        throw new CommandExit(EXIT_API, `Refusing to fetch ${current} for ${what}; skills are only fetched from ${o.site.origin}`);
      }
      const res = await fetch(current, {
        headers: { accept: o.accept, 'user-agent': `hookbase-cli/${pkg.version}` },
        redirect: 'manual',
        signal,
      });
      if (res.url && new URL(res.url).origin !== o.site.origin) {
        await res.body?.cancel().catch(() => {});
        throw new CommandExit(EXIT_API, `Refusing ${what}: ${current} was answered from ${res.url}; skills are only fetched from ${o.site.origin}`);
      }
      if (REDIRECT_STATUSES.has(res.status)) {
        await res.body?.cancel().catch(() => {});
        const location = res.headers.get('location');
        if (!location) throw new CommandExit(EXIT_API, `Fetching ${what} from ${current} returned HTTP ${res.status} without a Location`);
        if (hops >= MAX_REDIRECTS) throw new CommandExit(EXIT_API, `Fetching ${what} from ${url} redirected more than ${MAX_REDIRECTS} times`);
        let target: URL;
        try {
          target = new URL(location, current);
        } catch {
          throw new CommandExit(EXIT_API, `Fetching ${what} from ${current} redirected to an invalid URL ${JSON.stringify(location)}`);
        }
        const next = allowedUrl(target, o.site);
        if (!next) {
          throw new CommandExit(EXIT_API, `Refusing to follow ${current} to ${target.href} for ${what}; skills are only fetched from ${o.site.origin}`);
        }
        current = next.href;
        continue;
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new CommandExit(EXIT_API, `Fetching ${what} from ${current} returned HTTP ${res.status}`);
      }
      const declared = Number(res.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > o.maxBytes) {
        await res.body?.cancel().catch(() => {});
        throw tooLarge(current);
      }
      const bytes = await readCapped(res, o.maxBytes);
      if (!bytes) throw tooLarge(current);
      return bytes;
    }
  } catch (err) {
    if (err instanceof CommandExit) throw err;
    throw new CommandExit(EXIT_API, `Could not fetch ${what} from ${current}: ${fetchErrorText(err)}`);
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Fetch and check the index. Entries this CLI can't use are skipped with a warning. */
export async function fetchSkillIndex(base: string): Promise<SkillIndex> {
  const site = siteOrigin(base);
  const indexUrl = skillsIndexUrl(base);
  const bytes = await fetchBytes(indexUrl, 'the skills index', { site, maxBytes: MAX_INDEX_BYTES, accept: 'application/json' });
  let doc: unknown;
  try {
    doc = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new CommandExit(EXIT_API, `The skills index at ${indexUrl} is not valid JSON`);
  }
  if (!isObject(doc) || !Array.isArray(doc.skills)) {
    throw new CommandExit(EXIT_API, `The skills index at ${indexUrl} has no "skills" list`);
  }

  const skills: SkillEntry[] = [];
  const warnings: string[] = [];
  const seen = new Set<string>();
  doc.skills.forEach((raw: unknown, i: number) => {
    if (!isObject(raw)) {
      warnings.push(`index entry ${i} is not an object; skipped`);
      return;
    }
    const { name, type, description, url, digest } = raw;
    if (!isValidSkillName(name)) {
      warnings.push(`index entry ${i} has an invalid name ${JSON.stringify(name)}; skipped`);
      return;
    }
    if (type !== 'skill-md') {
      warnings.push(`${name}: type ${JSON.stringify(type)} isn't supported (only skill-md); skipped`);
      return;
    }
    if (typeof url !== 'string' || url === '' || typeof description !== 'string') {
      warnings.push(`${name}: missing url or description; skipped`);
      return;
    }
    if (typeof digest !== 'string' || !DIGEST_RE.test(digest)) {
      warnings.push(`${name}: digest ${JSON.stringify(digest)} is not sha256:<64 hex>; skipped`);
      return;
    }
    if (seen.has(name)) {
      warnings.push(`${name}: listed more than once; later entries skipped`);
      return;
    }
    seen.add(name);
    skills.push({ name, type, description, url, digest });
  });
  return { indexUrl, skills, warnings };
}

/** Resolve an entry's url against the index URL (RFC 3986) under the site-origin rule (allowedUrl). */
export function resolveSkillUrl(entry: SkillEntry, indexUrl: string, base: string): string {
  const site = siteOrigin(base);
  let u: URL;
  try {
    u = new URL(entry.url, indexUrl);
  } catch {
    throw new CommandExit(EXIT_API, `${entry.name}: the index gives an invalid url ${JSON.stringify(entry.url)}`);
  }
  const allowed = allowedUrl(u, site);
  if (!allowed) {
    throw new CommandExit(EXIT_API, `${entry.name}: refusing to fetch ${u.href}; skills are only fetched from ${site.origin}`);
  }
  return allowed.href;
}

/** Fetch one SKILL.md and check it against the index digest. */
export async function fetchSkill(entry: SkillEntry, indexUrl: string, base: string, signal?: AbortSignal): Promise<FetchedSkill> {
  const url = resolveSkillUrl(entry, indexUrl, base);
  const bytes = await fetchBytes(url, `${entry.name}/SKILL.md`, {
    site: siteOrigin(base),
    maxBytes: MAX_SKILL_BYTES,
    accept: 'text/markdown, text/plain;q=0.9, */*;q=0.1',
    signal,
  });
  const actual = sha256Digest(bytes);
  if (actual !== entry.digest) {
    throw new CommandExit(
      EXIT_API,
      `${entry.name}: SKILL.md from ${url} doesn't match the index digest (expected ${entry.digest}, got ${actual}); not using it`,
    );
  }
  return { entry, url, bytes };
}

/**
 * Fetch and verify every entry, MAX_PARALLEL_DOWNLOADS at a time. The first failure cancels the
 * downloads in flight and stops new ones, and is what this throws. Results keep the entries' order.
 */
export async function fetchSkills(entries: SkillEntry[], indexUrl: string, base: string): Promise<FetchedSkill[]> {
  const results: FetchedSkill[] = new Array(entries.length);
  const cancel = new AbortController();
  let failure: unknown = null;
  let next = 0;
  const worker = async () => {
    while (failure === null && next < entries.length) {
      const i = next++;
      try {
        results[i] = await fetchSkill(entries[i], indexUrl, base, cancel.signal);
      } catch (err) {
        if (failure === null) {
          failure = err;
          cancel.abort();
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL_DOWNLOADS, entries.length) }, worker));
  if (failure !== null) throw failure;
  return results;
}

/** The named entries, in the order given, or every entry for --all. */
export function selectSkills(index: SkillIndex, names: string[], all: boolean): SkillEntry[] {
  if (all) return index.skills;
  const byName = new Map(index.skills.map((s) => [s.name, s]));
  const missing = names.filter((n) => !byName.has(n));
  if (missing.length > 0) {
    const available = index.skills.map((s) => s.name).join(', ') || 'none';
    throw new CommandExit(EXIT_USAGE, `No skill named ${missing.join(', ')} at ${index.indexUrl}. Available: ${available}`);
  }
  return names.map((n) => byName.get(n)!);
}

/** A path for messages: relative to the working directory when it's inside it. */
export function shownPath(abs: string): string {
  const rel = path.relative(process.cwd(), abs);
  if (rel === '') return '.';
  return rel.startsWith('..') || path.isAbsolute(rel) ? abs : rel;
}

/** `<root>/<name>/SKILL.md`, for a valid name only, and never outside root. */
export function skillFile(root: string, name: string): string {
  assertSkillName(name);
  const file = path.resolve(root, name, 'SKILL.md');
  const rel = path.relative(path.resolve(root), file);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new CommandExit(EXIT_USAGE, `${shownPath(file)} is outside ${shownPath(root)}`);
  }
  return file;
}

/**
 * Where skills are installed. Everything below `top` must be a real directory, never a symlink.
 * For the default .claude/skills and .agents/skills, `top` is the working directory, so a symlinked
 * .claude in a cloned repo can't send writes elsewhere. A --dir path is the user's choice, so it is
 * taken as it resolves and only what's below it is checked.
 */
export interface InstallTarget {
  root: string;
  top: string;
}

export function installTarget(cwd: string, o: { dir?: string; agents?: boolean }): InstallTarget {
  if (o.dir !== undefined) {
    const root = path.resolve(cwd, o.dir);
    return { root, top: root };
  }
  return { root: path.resolve(cwd, o.agents ? AGENTS_SKILLS_DIR : DEFAULT_SKILLS_DIR), top: path.resolve(cwd) };
}

const FS_ERRORS: Record<string, string> = {
  ENOTDIR: 'part of the path is a file, not a directory',
  EISDIR: 'it is a directory',
  EACCES: 'permission denied',
  EPERM: 'operation not permitted',
  EROFS: 'read-only file system',
  ENOSPC: 'no space left on the device',
  EDQUOT: 'disk quota exceeded',
  EEXIST: 'it already exists',
  ELOOP: 'too many levels of symlinks',
  ENAMETOOLONG: 'the path is too long',
};

/** A file-system error as a one-line usage exit, naming the path. Null for anything else. */
export function fsErrorExit(err: unknown): CommandExit | null {
  const e = err as NodeJS.ErrnoException | null;
  if (!(e instanceof Error) || typeof e.code !== 'string' || typeof e.syscall !== 'string') return null;
  const where = typeof e.path === 'string' ? shownPath(path.resolve(e.path)) : e.syscall;
  return new CommandExit(EXIT_USAGE, `${where}: ${FS_ERRORS[e.code] ?? e.message} (${e.code})`);
}

function asExit(err: unknown): CommandExit {
  if (err instanceof CommandExit) return err;
  const fsExit = fsErrorExit(err);
  if (fsExit) return fsExit;
  throw err;
}

/** `top` must be a directory if it exists (it may be a symlink to one: it is taken as it resolves). */
function checkTop(top: string): void {
  let st: fs.Stats;
  try {
    st = fs.statSync(top);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  if (!st.isDirectory()) throw new CommandExit(EXIT_USAGE, `${shownPath(top)} is not a directory`);
}

/**
 * Walk from top to dir with lstat. Every part below top that exists must be a real directory, not
 * a symlink, so a committed symlink can't send a write somewhere else. With create, missing parts
 * are made.
 */
function walkUnder(top: string, dir: string, create: boolean): void {
  const rel = path.relative(top, dir);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new CommandExit(EXIT_USAGE, `${shownPath(dir)} is outside ${shownPath(top)}`);
  if (create) fs.mkdirSync(top, { recursive: true });
  let cur = top;
  for (const part of rel.split(path.sep).filter(Boolean)) {
    cur = path.join(cur, part);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      if (!create) return;
      fs.mkdirSync(cur);
      continue;
    }
    if (st.isSymbolicLink()) throw new CommandExit(EXIT_USAGE, `${shownPath(cur)} is a symlink; skills aren't written through it`);
    if (!st.isDirectory()) throw new CommandExit(EXIT_USAGE, `${shownPath(cur)} is not a directory`);
  }
}

/**
 * Decide what each verified skill does on disk, before anything is written. A SKILL.md that
 * differs from the published one (local edits, or an older version) is only replaced with force;
 * otherwise nothing is written at all.
 */
export function planInstall(target: InstallTarget, skills: FetchedSkill[], force: boolean): PlannedWrite[] {
  try {
    checkTop(target.top);
    walkUnder(target.top, target.root, false);
    const plans: PlannedWrite[] = [];
    const conflicts: string[] = [];
    for (const s of skills) {
      const file = skillFile(target.root, s.entry.name);
      walkUnder(target.top, path.dirname(file), false);
      const base = { name: s.entry.name, file, digest: s.entry.digest, bytes: s.bytes };
      let st: fs.Stats;
      try {
        st = fs.lstatSync(file);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        plans.push({ ...base, action: 'added' });
        continue;
      }
      if (st.isSymbolicLink()) throw new CommandExit(EXIT_USAGE, `${shownPath(file)} is a symlink; not writing through it`);
      if (!st.isFile()) throw new CommandExit(EXIT_USAGE, `${shownPath(file)} is not a regular file`);
      if (sha256Digest(fs.readFileSync(file)) === s.entry.digest) {
        plans.push({ ...base, action: 'unchanged' });
      } else if (force) {
        plans.push({ ...base, action: 'updated' });
      } else {
        conflicts.push(shownPath(file));
      }
    }
    if (conflicts.length > 0) {
      const verb = conflicts.length === 1 ? 'differs' : 'differ';
      throw new CommandExit(
        EXIT_USAGE,
        `${conflicts.join(', ')} ${verb} from the published skill (local edits, or an older version). Nothing was written; use --force to overwrite.`,
      );
    }
    return plans;
  } catch (err) {
    throw asExit(err);
  }
}

/** Put a new file in place, never over one that appeared since planning. */
function linkNew(tmp: string, file: string): void {
  try {
    fs.linkSync(tmp, file);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') throw new CommandExit(EXIT_USAGE, `${shownPath(file)} appeared while installing; not overwriting it`);
    // File systems without hard links: an exclusive copy still never replaces a file.
    if (code === 'EPERM' || code === 'ENOTSUP' || code === 'EOPNOTSUPP' || code === 'ENOSYS') {
      fs.copyFileSync(tmp, file, fs.constants.COPYFILE_EXCL);
      return;
    }
    throw err;
  }
}

function writeOne(target: InstallTarget, p: PlannedWrite): void {
  const dir = path.dirname(p.file);
  walkUnder(target.top, dir, true);
  if (p.action === 'updated') {
    const st = fs.lstatSync(p.file);
    if (st.isSymbolicLink()) throw new CommandExit(EXIT_USAGE, `${shownPath(p.file)} is a symlink; not writing through it`);
    if (!st.isFile()) throw new CommandExit(EXIT_USAGE, `${shownPath(p.file)} is not a regular file`);
  }
  // Write a temp file beside it, then link (new) or rename (update) it into place, so a reader
  // never sees half a file.
  const tmp = path.join(dir, `.SKILL.md.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  fs.writeFileSync(tmp, p.bytes, { flag: 'wx' });
  try {
    if (p.action === 'added') linkNew(tmp, p.file);
    else fs.renameSync(tmp, p.file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/**
 * Write a plan made by planInstall. If a write fails, the error says which skills were already
 * written. Returns the names written.
 */
export function writeInstall(target: InstallTarget, plans: PlannedWrite[]): string[] {
  const written: string[] = [];
  for (const p of plans) {
    if (p.action === 'unchanged') continue;
    try {
      writeOne(target, p);
    } catch (err) {
      const exit = asExit(err);
      const done = written.length > 0 ? `Already written: ${written.join(', ')}.` : 'No SKILL.md was written.';
      throw new CommandExit(exit.code, `${p.name}: ${exit.message}. ${done}`);
    }
    written.push(p.name);
  }
  return written;
}
