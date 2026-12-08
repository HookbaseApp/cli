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
  if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
    return `timed out after ${FETCH_TIMEOUT_MS / 1000} s`;
  }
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

async function fetchBytes(url: string, what: string, maxBytes: number, accept: string): Promise<Buffer> {
  const tooLarge = () => new CommandExit(EXIT_API, `Not using ${what} from ${url}: it is larger than ${maxBytes / 1024} KiB`);
  try {
    const res = await fetch(url, {
      headers: { accept, 'user-agent': `hookbase-cli/${pkg.version}` },
      redirect: 'follow',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new CommandExit(EXIT_API, `Fetching ${what} from ${url} returned HTTP ${res.status}`);
    }
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw tooLarge();
    }
    const bytes = await readCapped(res, maxBytes);
    if (!bytes) throw tooLarge();
    return bytes;
  } catch (err) {
    if (err instanceof CommandExit) throw err;
    throw new CommandExit(EXIT_API, `Could not fetch ${what} from ${url}: ${fetchErrorText(err)}`);
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Fetch and check the index. Entries this CLI can't use are skipped with a warning. */
export async function fetchSkillIndex(base: string): Promise<SkillIndex> {
  const indexUrl = skillsIndexUrl(base);
  const bytes = await fetchBytes(indexUrl, 'the skills index', MAX_INDEX_BYTES, 'application/json');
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

/**
 * Resolve an entry's url against the index URL (RFC 3986), and allow only the configured site's
 * origin. The site's index lists absolute production URLs even when served by staging or a local
 * build, so when the site URL is overridden, production URLs are fetched from the override instead:
 * an override never reaches production.
 */
export function resolveSkillUrl(entry: SkillEntry, indexUrl: string, base: string): string {
  const site = siteOrigin(base);
  let u: URL;
  try {
    u = new URL(entry.url, indexUrl);
  } catch {
    throw new CommandExit(EXIT_API, `${entry.name}: the index gives an invalid url ${JSON.stringify(entry.url)}`);
  }
  if (u.origin === PRODUCTION_ORIGIN && site.origin !== PRODUCTION_ORIGIN) {
    u = new URL(u.pathname + u.search, site);
  }
  if (u.origin !== site.origin) {
    throw new CommandExit(EXIT_API, `${entry.name}: refusing to fetch ${u.href}; skills are only fetched from ${site.origin}`);
  }
  u.hash = '';
  return u.href;
}

/** Fetch one SKILL.md and check it against the index digest. */
export async function fetchSkill(entry: SkillEntry, indexUrl: string, base: string): Promise<FetchedSkill> {
  const url = resolveSkillUrl(entry, indexUrl, base);
  const bytes = await fetchBytes(url, `${entry.name}/SKILL.md`, MAX_SKILL_BYTES, 'text/markdown, text/plain;q=0.9, */*;q=0.1');
  const actual = sha256Digest(bytes);
  if (actual !== entry.digest) {
    throw new CommandExit(
      EXIT_API,
      `${entry.name}: SKILL.md from ${url} doesn't match the index digest (expected ${entry.digest}, got ${actual}); not using it`,
    );
  }
  return { entry, url, bytes };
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

/** Root must be a directory if it exists (it may be a symlink to one). */
function checkRoot(root: string): void {
  let st: fs.Stats;
  try {
    st = fs.statSync(root);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  if (!st.isDirectory()) throw new CommandExit(EXIT_USAGE, `${shownPath(root)} is not a directory`);
}

/**
 * Walk from root to dir. Every part below root that exists must be a real directory, not a symlink,
 * so a committed symlink can't send a write somewhere else. With create, missing parts are made.
 */
function walkUnder(root: string, dir: string, create: boolean): void {
  const rel = path.relative(root, dir);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new CommandExit(EXIT_USAGE, `${shownPath(dir)} is outside ${shownPath(root)}`);
  if (create) fs.mkdirSync(root, { recursive: true });
  let cur = root;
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
    if (!st.isDirectory()) {
      throw new CommandExit(EXIT_USAGE, `${shownPath(cur)} is not a directory (a symlink?); skills aren't written through it`);
    }
  }
}

/**
 * Decide what each verified skill does on disk, before anything is written. A SKILL.md that
 * differs from the published one (local edits, or an older version) is only replaced with force;
 * otherwise nothing is written at all.
 */
export function planInstall(root: string, skills: FetchedSkill[], force: boolean): PlannedWrite[] {
  checkRoot(root);
  const plans: PlannedWrite[] = [];
  const conflicts: string[] = [];
  for (const s of skills) {
    const file = skillFile(root, s.entry.name);
    walkUnder(root, path.dirname(file), false);
    const base = { name: s.entry.name, file, digest: s.entry.digest, bytes: s.bytes };
    let st: fs.Stats;
    try {
      st = fs.lstatSync(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      plans.push({ ...base, action: 'added' });
      continue;
    }
    if (!st.isFile()) {
      throw new CommandExit(EXIT_USAGE, `${shownPath(file)} is not a regular file (a symlink?); not writing through it`);
    }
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
}

/** Write a plan made by planInstall. New files never replace one that appeared since. */
export function writeInstall(root: string, plans: PlannedWrite[]): void {
  for (const p of plans) {
    if (p.action === 'unchanged') continue;
    const dir = path.dirname(p.file);
    walkUnder(root, dir, true);
    if (p.action === 'added') {
      try {
        fs.writeFileSync(p.file, p.bytes, { flag: 'wx' });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new CommandExit(EXIT_USAGE, `${shownPath(p.file)} appeared while installing; not overwriting it`);
        }
        throw err;
      }
      continue;
    }
    if (!fs.lstatSync(p.file).isFile()) {
      throw new CommandExit(EXIT_USAGE, `${shownPath(p.file)} is not a regular file (a symlink?); not writing through it`);
    }
    // Replace by rename, so a reader never sees half a file.
    const tmp = path.join(dir, `.SKILL.md.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
    try {
      fs.writeFileSync(tmp, p.bytes, { flag: 'wx' });
      fs.renameSync(tmp, p.file);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw err;
    }
  }
}
