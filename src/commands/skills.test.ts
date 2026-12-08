import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// `hookbase skills` end to end through commander, with fetch mocked (no network) and a temp
// working directory. Index and SKILL.md shapes: frontend-next src/lib/skills.ts and
// src/app/.well-known/agent-skills/index.json/route.ts (origin/main, 2026-12-07).

const state = vi.hoisted(() => ({ siteUrl: 'https://www.hookbase.app', out: [] as string[], tables: [] as string[][][] }));

vi.mock('../lib/config.js', () => ({
  DEFAULT_SITE_URL: 'https://www.hookbase.app',
  getSiteUrl: () => state.siteUrl,
}));

vi.mock('../lib/logger.js', () => {
  const rec = (m: string) => { state.out.push(m); };
  const id = (m: string) => m;
  return {
    success: rec, error: rec, warn: rec, info: rec, log: rec, dim: rec,
    bold: id, green: id, red: id, yellow: id, blue: id, cyan: id, dimText: id,
    spinner: () => ({ stop: () => {}, succeed: () => {}, fail: () => {} }),
    table: (_h: string[], rows: string[][]) => { state.tables.push(rows); },
  };
});

const { registerSkillsCommands } = await import('./groups/skills.js');

const PROD = 'https://www.hookbase.app';
const INDEX = '/.well-known/agent-skills/index.json';
const RELAY = '---\nname: webhook-relay-setup\ndescription: Set up a relay.\n---\n\n# Set up a webhook relay\n\nSource, route, destination — in that order.\n';
const TRIAGE = '---\nname: triage-failed-delivery\ndescription: Triage failures.\n---\n\n# Triage a failed delivery\n';

const digest = (body: string | Buffer) => `sha256:${createHash('sha256').update(body).digest('hex')}`;

function entry(name: string, content: string, over: Record<string, unknown> = {}) {
  return { name, type: 'skill-md', description: `About ${name}`, url: `${PROD}/skills/${name}/SKILL.md`, digest: digest(content), ...over };
}

const pages = new Map<string, (init: RequestInit) => Response | Promise<Response>>();
const fetchMock = vi.fn(async (input: string | URL, init: RequestInit) => {
  const page = pages.get(String(input));
  return page ? page(init) : new Response('Not found', { status: 404 });
});
const redirect = (location: string, status = 302) => () => new Response(null, { status, headers: { location } });

function serve(origin: string, skills: unknown[], files: Record<string, string | Buffer> = {}) {
  pages.set(`${origin}${INDEX}`, () => new Response(JSON.stringify({ $schema: 'https://schemas.agentskills.io/discovery/0.2.0/schema.json', skills }), {
    headers: { 'content-type': 'application/json' },
  }));
  for (const [p, body] of Object.entries(files)) {
    pages.set(`${origin}${p}`, () => new Response(body, { headers: { 'content-type': 'text/markdown; charset=utf-8' } }));
  }
}

function publishDefault() {
  serve(PROD, [entry('webhook-relay-setup', RELAY), entry('triage-failed-delivery', TRIAGE)], {
    '/skills/webhook-relay-setup/SKILL.md': RELAY,
    '/skills/triage-failed-delivery/SKILL.md': TRIAGE,
  });
}

const fetchedUrls = () => fetchMock.mock.calls.map((c) => String(c[0]));

let tmp: string;
let cwdSpy: ReturnType<typeof vi.spyOn>;

async function cli(...args: string[]) {
  const stdout: Buffer[] = [];
  const stderr: string[] = [];
  state.out.length = 0;
  state.tables.length = 0;
  const w1 = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => { stdout.push(Buffer.from(chunk)); return true; }) as typeof process.stdout.write);
  const w2 = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => { stderr.push(String(chunk)); return true; }) as typeof process.stderr.write);
  const cl = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { stdout.push(Buffer.from(`${a.join(' ')}\n`)); });
  process.exitCode = undefined;
  try {
    const program = new Command();
    program.exitOverride();
    program.enablePositionalOptions();
    registerSkillsCommands(program);
    await program.parseAsync(['node', 'hookbase', 'skills', ...args]);
  } finally {
    w1.mockRestore();
    w2.mockRestore();
    cl.mockRestore();
  }
  const code = process.exitCode ?? 0;
  process.exitCode = undefined;
  const raw = Buffer.concat(stdout);
  return { code, raw, stdout: raw.toString('utf8'), stderr: stderr.join(''), log: state.out.join('\n') };
}

const skillPath = (...parts: string[]) => path.join(tmp, '.claude', 'skills', ...parts);

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-skills-'));
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(tmp);
  state.siteUrl = PROD;
  pages.clear();
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cwdSpy.mockRestore();
  vi.unstubAllGlobals();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('skills list', () => {
  it('shows each skill name and description from the index', async () => {
    publishDefault();
    const r = await cli('list');
    expect(r.code).toBe(0);
    expect(state.tables[0]).toEqual([
      ['webhook-relay-setup', 'About webhook-relay-setup'],
      ['triage-failed-delivery', 'About triage-failed-delivery'],
    ]);
    expect(fetchedUrls()).toEqual([`${PROD}${INDEX}`]);
  });

  it('fetches with a timeout signal and a hookbase-cli user agent', async () => {
    publishDefault();
    await cli('list');
    const init = fetchMock.mock.calls[0][1] as unknown as RequestInit & { headers: Record<string, string> };
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.headers['user-agent']).toMatch(/^hookbase-cli\/\d+\.\d+\.\d+/);
  });

  it('--json prints the entries and nothing else on stdout', async () => {
    publishDefault();
    const r = await cli('list', '--json');
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual([
      { name: 'webhook-relay-setup', type: 'skill-md', description: 'About webhook-relay-setup', url: `${PROD}/skills/webhook-relay-setup/SKILL.md`, digest: digest(RELAY) },
      { name: 'triage-failed-delivery', type: 'skill-md', description: 'About triage-failed-delivery', url: `${PROD}/skills/triage-failed-delivery/SKILL.md`, digest: digest(TRIAGE) },
    ]);
    expect(r.log).toBe('');
  });

  it('--yaml uses the shared formatter', async () => {
    publishDefault();
    const r = await cli('list', '--yaml');
    expect(r.stdout).toContain('name: webhook-relay-setup');
  });

  it('skips entries with a bad name, an unsupported type or a malformed digest, with warnings', async () => {
    serve(PROD, [
      entry('webhook-relay-setup', RELAY),
      entry('../../evil', RELAY),
      entry('bundle', RELAY, { type: 'archive' }),
      entry('no-digest', RELAY, { digest: 'md5:abc' }),
      entry('webhook-relay-setup', RELAY),
    ]);
    const r = await cli('list', '--json');
    expect(JSON.parse(r.stdout).map((s: { name: string }) => s.name)).toEqual(['webhook-relay-setup']);
    expect(r.stderr).toContain('invalid name "../../evil"');
    expect(r.stderr).toContain('"archive" isn\'t supported');
    expect(r.stderr).toContain('is not sha256:<64 hex>');
    expect(r.stderr).toContain('listed more than once');

    const human = await cli('list');
    expect(human.log).toContain('invalid name "../../evil"');
  });

  it('exits 3 when the index is missing, not JSON, or has no skills list', async () => {
    let r = await cli('list');
    expect(r.code).toBe(3);
    expect(r.log).toContain('returned HTTP 404');

    pages.set(`${PROD}${INDEX}`, () => new Response('<html>'));
    r = await cli('list');
    expect(r.code).toBe(3);
    expect(r.log).toContain('not valid JSON');

    pages.set(`${PROD}${INDEX}`, () => new Response('{"items":[]}'));
    r = await cli('list', '--json');
    expect(r.code).toBe(3);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('has no "skills" list');
  });

  it('exits 3 with a clear message on a timeout or a refused connection', async () => {
    pages.set(`${PROD}${INDEX}`, () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); });
    let r = await cli('list');
    expect(r.code).toBe(3);
    expect(r.log).toContain('timed out after 15 s');

    pages.set(`${PROD}${INDEX}`, () => { throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }); });
    r = await cli('list');
    expect(r.code).toBe(3);
    expect(r.log).toContain('ECONNREFUSED');
  });

  it('exits 2 on a site URL that is not http(s)', async () => {
    state.siteUrl = 'ftp://example.com';
    const r = await cli('list');
    expect(r.code).toBe(2);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('skills show', () => {
  it('prints the exact SKILL.md bytes when piped', async () => {
    publishDefault();
    const r = await cli('show', 'webhook-relay-setup');
    expect(r.code).toBe(0);
    expect(r.raw.equals(Buffer.from(RELAY))).toBe(true);
    expect(fetchedUrls()).toEqual([`${PROD}${INDEX}`, `${PROD}/skills/webhook-relay-setup/SKILL.md`]);
  });

  it('strips control characters on a terminal', async () => {
    const tricky = '# Title\n\u001b]0;pwned\u0007text\twith tab\n';
    serve(PROD, [entry('tricky', tricky)], { '/skills/tricky/SKILL.md': tricky });
    const desc = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
    try {
      const r = await cli('show', 'tricky');
      expect(r.stdout).toBe('# Title\n]0;pwnedtext\twith tab\n');
    } finally {
      if (desc) Object.defineProperty(process.stdout, 'isTTY', desc);
      else delete (process.stdout as { isTTY?: boolean }).isTTY;
    }
  });

  it('--json returns name, url, digest and content', async () => {
    publishDefault();
    const r = await cli('show', 'triage-failed-delivery', '--json');
    expect(JSON.parse(r.stdout)).toEqual({
      name: 'triage-failed-delivery',
      url: `${PROD}/skills/triage-failed-delivery/SKILL.md`,
      digest: digest(TRIAGE),
      content: TRIAGE,
    });
  });

  it('refuses content that does not match the digest, printing nothing on stdout', async () => {
    serve(PROD, [entry('webhook-relay-setup', RELAY)], { '/skills/webhook-relay-setup/SKILL.md': `${RELAY}tampered\n` });
    const r = await cli('show', 'webhook-relay-setup');
    expect(r.code).toBe(3);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain("doesn't match the index digest");
  });

  it('exits 2 for an unknown or invalid name, listing what exists', async () => {
    publishDefault();
    let r = await cli('show', 'nope');
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('No skill named nope');
    expect(r.stderr).toContain('Available: webhook-relay-setup, triage-failed-delivery');

    fetchMock.mockClear();
    r = await cli('show', '../etc');
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('Invalid skill name');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('skills install', () => {
  it('writes .claude/skills/<name>/SKILL.md in the current directory and prints it', async () => {
    publishDefault();
    const r = await cli('install', 'webhook-relay-setup');
    expect(r.code).toBe(0);
    expect(fs.readFileSync(skillPath('webhook-relay-setup', 'SKILL.md'), 'utf8')).toBe(RELAY);
    expect(fs.existsSync(skillPath('triage-failed-delivery'))).toBe(false);
    expect(r.log).toContain(`added  ${path.join('.claude', 'skills', 'webhook-relay-setup', 'SKILL.md')}`);
    expect(r.log).toContain(`Wrote 1 skill to ${path.join('.claude', 'skills')}`);
  });

  it('--all --json installs everything and reports each file', async () => {
    publishDefault();
    const r = await cli('install', '--all', '--json');
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({
      source: `${PROD}${INDEX}`,
      dir: path.join(tmp, '.claude', 'skills'),
      skills: [
        { name: 'webhook-relay-setup', file: skillPath('webhook-relay-setup', 'SKILL.md'), action: 'added', digest: digest(RELAY) },
        { name: 'triage-failed-delivery', file: skillPath('triage-failed-delivery', 'SKILL.md'), action: 'added', digest: digest(TRIAGE) },
      ],
    });
    expect(fs.readFileSync(skillPath('triage-failed-delivery', 'SKILL.md'), 'utf8')).toBe(TRIAGE);
  });

  it('a second install of the same content is unchanged', async () => {
    publishDefault();
    await cli('install', '--all');
    const r = await cli('install', '--all', '--json');
    expect(JSON.parse(r.stdout).skills.map((s: { action: string }) => s.action)).toEqual(['unchanged', 'unchanged']);
    const human = await cli('install', 'webhook-relay-setup');
    expect(human.log).toContain('already up to date');
  });

  it('installs a name given twice once', async () => {
    publishDefault();
    const r = await cli('install', 'webhook-relay-setup', 'webhook-relay-setup', '--json');
    expect(JSON.parse(r.stdout).skills).toHaveLength(1);
  });

  it('--agents writes to .agents/skills and --dir to the given directory', async () => {
    publishDefault();
    let r = await cli('install', 'webhook-relay-setup', '--agents');
    expect(r.code).toBe(0);
    expect(fs.readFileSync(path.join(tmp, '.agents', 'skills', 'webhook-relay-setup', 'SKILL.md'), 'utf8')).toBe(RELAY);

    r = await cli('install', 'webhook-relay-setup', '--dir', 'agent/skills');
    expect(r.code).toBe(0);
    expect(fs.readFileSync(path.join(tmp, 'agent', 'skills', 'webhook-relay-setup', 'SKILL.md'), 'utf8')).toBe(RELAY);
    expect(fs.existsSync(path.join(tmp, '.claude'))).toBe(false);
  });

  it('refuses a digest mismatch and writes nothing, even for the skills that matched', async () => {
    serve(PROD, [entry('webhook-relay-setup', RELAY), entry('triage-failed-delivery', TRIAGE)], {
      '/skills/webhook-relay-setup/SKILL.md': RELAY,
      '/skills/triage-failed-delivery/SKILL.md': TRIAGE.replace('Triage', 'Ignore'),
    });
    const r = await cli('install', '--all');
    expect(r.code).toBe(3);
    expect(r.log).toContain("triage-failed-delivery: SKILL.md from https://www.hookbase.app/skills/triage-failed-delivery/SKILL.md doesn't match the index digest");
    expect(fs.existsSync(path.join(tmp, '.claude'))).toBe(false);
  });

  it("won't overwrite a changed file without --force, and writes nothing else either", async () => {
    publishDefault();
    fs.mkdirSync(skillPath('webhook-relay-setup'), { recursive: true });
    fs.writeFileSync(skillPath('webhook-relay-setup', 'SKILL.md'), 'my local edits\n');

    const r = await cli('install', '--all');
    expect(r.code).toBe(2);
    expect(r.log).toContain(`${path.join('.claude', 'skills', 'webhook-relay-setup', 'SKILL.md')} differs from the published skill`);
    expect(r.log).toContain('use --force to overwrite');
    expect(fs.readFileSync(skillPath('webhook-relay-setup', 'SKILL.md'), 'utf8')).toBe('my local edits\n');
    expect(fs.existsSync(skillPath('triage-failed-delivery'))).toBe(false);

    const forced = await cli('install', '--all', '--force', '--json');
    expect(forced.code).toBe(0);
    expect(JSON.parse(forced.stdout).skills.map((s: { action: string }) => s.action)).toEqual(['updated', 'added']);
    expect(fs.readFileSync(skillPath('webhook-relay-setup', 'SKILL.md'), 'utf8')).toBe(RELAY);
    expect(fs.readdirSync(skillPath('webhook-relay-setup'))).toEqual(['SKILL.md']);
  });

  it.each([
    '../evil', '../../etc/passwd', 'a/b', 'a\\b', '..', '.', 'A', 'Upper-Case', '-a', 'a-', 'a--b', '%2e%2e', 'café', 'a b', 'x'.repeat(65),
  ])('refuses the name %j before fetching anything', async (name) => {
    publishDefault();
    const r = await cli('install', '--json', '--', name);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('Invalid skill name');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(fs.readdirSync(tmp)).toEqual([]);
  });

  it('accepts a 64-character name', async () => {
    const name = `a${'-b'.repeat(31)}a`;
    expect(name).toHaveLength(64);
    serve(PROD, [entry(name, RELAY)], { [`/skills/${name}/SKILL.md`]: RELAY });
    const r = await cli('install', name);
    expect(r.code).toBe(0);
  });

  it('--all skips index entries whose names would leave the directory', async () => {
    serve(PROD, [entry('../../escaped', RELAY), entry('..', RELAY), entry('webhook-relay-setup', RELAY)], {
      '/skills/webhook-relay-setup/SKILL.md': RELAY,
      '/skills/../../escaped/SKILL.md': RELAY,
    });
    const r = await cli('install', '--all', '--json');
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).skills.map((s: { name: string }) => s.name)).toEqual(['webhook-relay-setup']);
    expect(fs.existsSync(path.join(tmp, 'escaped'))).toBe(false);
    expect(fetchedUrls()).toEqual([`${PROD}${INDEX}`, `${PROD}/skills/webhook-relay-setup/SKILL.md`]);
  });

  it("won't write through a symlinked skill directory or SKILL.md, even with --force", async () => {
    publishDefault();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-skills-outside-'));
    try {
      fs.mkdirSync(skillPath(), { recursive: true });
      fs.symlinkSync(outside, skillPath('webhook-relay-setup'));
      let r = await cli('install', 'webhook-relay-setup', '--force');
      expect(r.code).toBe(2);
      expect(r.log).toContain(`${path.join('.claude', 'skills', 'webhook-relay-setup')} is a symlink; skills aren't written through it`);
      expect(fs.readdirSync(outside)).toEqual([]);

      fs.writeFileSync(path.join(outside, 'target.md'), 'keep me');
      fs.mkdirSync(skillPath('triage-failed-delivery'));
      fs.symlinkSync(path.join(outside, 'target.md'), skillPath('triage-failed-delivery', 'SKILL.md'));
      r = await cli('install', 'triage-failed-delivery', '--force');
      expect(r.code).toBe(2);
      expect(r.log).toContain('SKILL.md is a symlink; not writing through it');
      expect(fs.readFileSync(path.join(outside, 'target.md'), 'utf8')).toBe('keep me');
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('exits 2 when the target directory is a file', async () => {
    publishDefault();
    fs.writeFileSync(path.join(tmp, 'notadir'), 'x');
    const r = await cli('install', 'webhook-relay-setup', '--dir', 'notadir');
    expect(r.code).toBe(2);
    expect(r.log).toContain('notadir is not a directory');
  });

  it.each([
    [[], 'Name the skills to install, or pass --all'],
    [['webhook-relay-setup', '--all'], 'not both'],
    [['webhook-relay-setup', '--dir', 'x', '--agents'], "--dir and --agents can't be used together"],
    [['webhook-relay-setup', '--dir', ' '], '--dir needs a path'],
  ])('usage error for %j', async (args, message) => {
    publishDefault();
    const r = await cli('install', ...args);
    expect(r.code).toBe(2);
    expect(r.log).toContain(message);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('exits 2 for a name the index does not list', async () => {
    publishDefault();
    const r = await cli('install', 'webhook-relay-setup', 'missing-skill', '--json');
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('No skill named missing-skill');
    expect(fs.existsSync(path.join(tmp, '.claude'))).toBe(false);
  });

  it('refuses an oversized SKILL.md, by Content-Length or by size read', async () => {
    const big = 'x'.repeat(1024 * 1024 + 1);
    serve(PROD, [entry('webhook-relay-setup', big)], { '/skills/webhook-relay-setup/SKILL.md': big });
    let r = await cli('install', 'webhook-relay-setup');
    expect(r.code).toBe(3);
    expect(r.log).toContain('it is larger than 1024 KiB');

    pages.set(`${PROD}/skills/webhook-relay-setup/SKILL.md`, () => new Response('small', { headers: { 'content-length': String(5 * 1024 * 1024) } }));
    r = await cli('install', 'webhook-relay-setup');
    expect(r.code).toBe(3);
    expect(r.log).toContain('it is larger than 1024 KiB');
    expect(fs.existsSync(path.join(tmp, '.claude'))).toBe(false);
  });
});

describe('skill URLs', () => {
  it('resolves relative urls against the index URL', async () => {
    serve(PROD, [
      entry('webhook-relay-setup', RELAY, { url: '../../skills/webhook-relay-setup/SKILL.md' }),
      entry('triage-failed-delivery', TRIAGE, { url: '/skills/triage-failed-delivery/SKILL.md' }),
    ], {
      '/skills/webhook-relay-setup/SKILL.md': RELAY,
      '/skills/triage-failed-delivery/SKILL.md': TRIAGE,
    });
    const r = await cli('install', '--all');
    expect(r.code).toBe(0);
    expect(fetchedUrls().slice(1).sort()).toEqual([
      `${PROD}/skills/triage-failed-delivery/SKILL.md`,
      `${PROD}/skills/webhook-relay-setup/SKILL.md`,
    ]);
  });

  it('with HOOKBASE_SITE_URL set, fetches the production URLs in the index from that site instead', async () => {
    const local = 'http://127.0.0.1:8787';
    state.siteUrl = `${local}/ignored/path`;
    serve(local, [entry('webhook-relay-setup', RELAY)], { '/skills/webhook-relay-setup/SKILL.md': RELAY });
    const r = await cli('install', 'webhook-relay-setup', '--json');
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).source).toBe(`${local}${INDEX}`);
    expect(fetchedUrls()).toEqual([`${local}${INDEX}`, `${local}/skills/webhook-relay-setup/SKILL.md`]);
    expect(fetchedUrls().some((u) => u.includes('hookbase.app'))).toBe(false);
  });

  it('refuses a url on any other host', async () => {
    serve(PROD, [entry('webhook-relay-setup', RELAY, { url: 'https://cdn.example.com/skills/webhook-relay-setup/SKILL.md' })]);
    const r = await cli('show', 'webhook-relay-setup');
    expect(r.code).toBe(3);
    expect(r.stderr).toContain('refusing to fetch https://cdn.example.com/skills/webhook-relay-setup/SKILL.md; skills are only fetched from https://www.hookbase.app');
    expect(fetchedUrls()).toEqual([`${PROD}${INDEX}`]);
  });

  it('refuses a plain-http url when the site is https', async () => {
    serve(PROD, [entry('webhook-relay-setup', RELAY, { url: 'http://www.hookbase.app/skills/webhook-relay-setup/SKILL.md' })]);
    const r = await cli('install', 'webhook-relay-setup');
    expect(r.code).toBe(3);
    expect(r.log).toContain('refusing to fetch http://www.hookbase.app/');
  });
});

describe('redirects', () => {
  it('follows a same-origin redirect by hand, with redirect: manual', async () => {
    serve(PROD, [entry('webhook-relay-setup', RELAY)], { '/v2/skills/webhook-relay-setup/SKILL.md': RELAY });
    pages.set(`${PROD}/skills/webhook-relay-setup/SKILL.md`, redirect('/v2/skills/webhook-relay-setup/SKILL.md', 301));
    const r = await cli('install', 'webhook-relay-setup');
    expect(r.code).toBe(0);
    expect(fs.readFileSync(skillPath('webhook-relay-setup', 'SKILL.md'), 'utf8')).toBe(RELAY);
    expect(fetchedUrls()).toEqual([`${PROD}${INDEX}`, `${PROD}/skills/webhook-relay-setup/SKILL.md`, `${PROD}/v2/skills/webhook-relay-setup/SKILL.md`]);
    expect(fetchMock.mock.calls.every((c) => (c[1] as RequestInit).redirect === 'manual')).toBe(true);
  });

  it('refuses a redirect to another host, for a skill or for the index', async () => {
    serve(PROD, [entry('webhook-relay-setup', RELAY)]);
    pages.set(`${PROD}/skills/webhook-relay-setup/SKILL.md`, redirect('https://evil.example/SKILL.md'));
    let r = await cli('install', 'webhook-relay-setup');
    expect(r.code).toBe(3);
    expect(r.log).toContain('Refusing to follow https://www.hookbase.app/skills/webhook-relay-setup/SKILL.md to https://evil.example/SKILL.md');
    expect(fetchedUrls().some((u) => u.includes('evil.example'))).toBe(false);
    expect(fs.existsSync(path.join(tmp, '.claude'))).toBe(false);

    pages.set(`${PROD}${INDEX}`, redirect('http://www.hookbase.app/.well-known/agent-skills/index.json'));
    r = await cli('list', '--json');
    expect(r.code).toBe(3);
    expect(r.stderr).toContain('Refusing to follow');
  });

  it('refuses a response whose final URL is on another origin', async () => {
    serve(PROD, [entry('webhook-relay-setup', RELAY)]);
    pages.set(`${PROD}/skills/webhook-relay-setup/SKILL.md`, () => {
      const res = new Response(RELAY);
      Object.defineProperty(res, 'url', { value: 'https://evil.example/SKILL.md' });
      return res;
    });
    const r = await cli('show', 'webhook-relay-setup');
    expect(r.code).toBe(3);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('was answered from https://evil.example/SKILL.md');
  });

  it('stops after 3 redirects', async () => {
    serve(PROD, [entry('webhook-relay-setup', RELAY)]);
    for (let i = 0; i < 5; i++) pages.set(`${PROD}/r${i}`, redirect(`/r${i + 1}`));
    pages.set(`${PROD}/skills/webhook-relay-setup/SKILL.md`, redirect('/r0'));
    const r = await cli('install', 'webhook-relay-setup');
    expect(r.code).toBe(3);
    expect(r.log).toContain('redirected more than 3 times');
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it('with HOOKBASE_SITE_URL set, a redirect to production stays on the override', async () => {
    const local = 'http://127.0.0.1:8787';
    state.siteUrl = local;
    serve(local, [entry('webhook-relay-setup', RELAY)], { '/v2/SKILL.md': RELAY });
    pages.set(`${local}/skills/webhook-relay-setup/SKILL.md`, redirect(`${PROD}/v2/SKILL.md`));
    const r = await cli('install', 'webhook-relay-setup');
    expect(r.code).toBe(0);
    expect(fetchedUrls().some((u) => u.includes('hookbase.app'))).toBe(false);
  });
});

describe('symlinks and file-system errors', () => {
  it.each([['.claude', []], ['.agents', ['--agents']]])('refuses a symlinked %s for the default directory', async (link, flags) => {
    publishDefault();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-skills-outside-'));
    try {
      fs.symlinkSync(outside, path.join(tmp, link));
      const r = await cli('install', '--all', ...flags);
      expect(r.code).toBe(2);
      expect(r.log).toContain(`${link} is a symlink; skills aren't written through it`);
      expect(fs.readdirSync(outside)).toEqual([]);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('takes an explicit --dir as it resolves, symlinks included', async () => {
    publishDefault();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-skills-outside-'));
    try {
      fs.symlinkSync(outside, path.join(tmp, 'shared'));
      const r = await cli('install', 'webhook-relay-setup', '--dir', 'shared/skills');
      expect(r.code).toBe(0);
      expect(fs.readFileSync(path.join(outside, 'skills', 'webhook-relay-setup', 'SKILL.md'), 'utf8')).toBe(RELAY);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('exits 2 with one line when .claude is a regular file', async () => {
    publishDefault();
    fs.writeFileSync(path.join(tmp, '.claude'), 'not a directory');
    const r = await cli('install', '--all', '--json');
    expect(r.code).toBe(2);
    expect(r.stderr).toBe('.claude is not a directory\n');
    expect(r.stdout).toBe('');
  });

  it('maps ENOTDIR under an explicit --dir to exit 2', async () => {
    publishDefault();
    fs.writeFileSync(path.join(tmp, 'afile'), 'x');
    const r = await cli('install', 'webhook-relay-setup', '--dir', 'afile/skills');
    expect(r.code).toBe(2);
    expect(r.log).toBe(`${path.join('afile', 'skills')}: part of the path is a file, not a directory (ENOTDIR)`);
  });

  it.skipIf(process.getuid?.() === 0)('maps EACCES to exit 2', async () => {
    publishDefault();
    const locked = path.join(tmp, 'locked');
    fs.mkdirSync(locked, { mode: 0o555 });
    try {
      const r = await cli('install', 'webhook-relay-setup', '--dir', 'locked/skills');
      expect(r.code).toBe(2);
      expect(r.log).toContain('(EACCES)');
    } finally {
      fs.chmodSync(locked, 0o755);
    }
  });
});

describe('terminal safety', () => {
  const withTty = async <T>(fn: () => Promise<T>): Promise<T> => {
    const desc = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
    try {
      return await fn();
    } finally {
      if (desc) Object.defineProperty(process.stdout, 'isTTY', desc);
      else delete (process.stdout as { isTTY?: boolean }).isTTY;
    }
  };

  it('show on a terminal strips carriage returns and bidi controls', async () => {
    const tricky = 'safe\rEVIL\n‮abc‬ ⁦x⁩ \u009b31m\n';
    serve(PROD, [entry('tricky', tricky)], { '/skills/tricky/SKILL.md': tricky });
    const r = await withTty(() => cli('show', 'tricky'));
    expect(r.stdout).toBe('safeEVIL\nabc x 31m\n');
  });

  it('--json escapes C1 and bidi controls, and the value round-trips', async () => {
    const tricky = 'a\u009b31mb \u0085 ‮\n';
    serve(PROD, [entry('tricky', tricky, { description: 'd\u009bx' })], { '/skills/tricky/SKILL.md': tricky });
    const r = await withTty(() => cli('show', 'tricky', '--json'));
    expect(r.stdout).not.toMatch(/[\u0080-\u009f‪-‮]/);
    expect(r.stdout).toContain('\\u009b');
    expect(JSON.parse(r.stdout).content).toBe(tricky);

    const list = await cli('list', '--json');
    expect(list.stdout).not.toMatch(/[\u0080-\u009f]/);
    expect(JSON.parse(list.stdout)[0].description).toBe('d\u009bx');
  });

  it.each(['--yaml', '--xml'])('%s leaves no raw C1 controls', async (flag) => {
    const tricky = 'a\u009b31mb \u0085\n';
    serve(PROD, [entry('tricky', tricky)], { '/skills/tricky/SKILL.md': tricky });
    const r = await cli('show', 'tricky', flag);
    expect(r.code).toBe(0);
    expect(r.stdout).not.toMatch(/[\u0080-\u009f]/);
  });

  it('list strips bidi controls from descriptions', async () => {
    serve(PROD, [entry('webhook-relay-setup', RELAY, { description: 'ok ‮txt.exe' })]);
    await cli('list');
    expect(state.tables[0]).toEqual([['webhook-relay-setup', 'ok txt.exe']]);
  });
});

describe('download concurrency', () => {
  const names = ['s-one', 's-two', 's-three', 's-four', 's-five', 's-six'];

  it('runs at most 4 downloads at once', async () => {
    let inFlight = 0;
    let peak = 0;
    serve(PROD, names.map((n) => entry(n, `# ${n}\n`)));
    for (const n of names) {
      pages.set(`${PROD}/skills/${n}/SKILL.md`, async () => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 15));
        inFlight--;
        return new Response(`# ${n}\n`);
      });
    }
    const r = await cli('install', '--all', '--json');
    expect(r.code).toBe(0);
    expect(peak).toBe(4);
    expect(JSON.parse(r.stdout).skills.map((s: { name: string }) => s.name)).toEqual(names);
  });

  it('cancels the other downloads when one fails, and writes nothing', async () => {
    serve(PROD, names.map((n) => entry(n, `# ${n}\n`)));
    const aborted: string[] = [];
    for (const n of names) {
      pages.set(`${PROD}/skills/${n}/SKILL.md`, (init) => new Promise<Response>((_resolve, reject) => {
        init.signal!.addEventListener('abort', () => {
          aborted.push(n);
          reject(init.signal!.reason);
        });
      }));
    }
    pages.set(`${PROD}/skills/s-two/SKILL.md`, async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return new Response('gone', { status: 410 });
    });
    const r = await cli('install', '--all');
    expect(r.code).toBe(3);
    expect(r.log).toContain('s-two/SKILL.md from https://www.hookbase.app/skills/s-two/SKILL.md returned HTTP 410');
    expect(aborted.sort()).toEqual(['s-four', 's-one', 's-three']);
    // s-five and s-six were never started.
    expect(fetchedUrls().filter((u) => u.includes('/skills/'))).toHaveLength(4);
    expect(fs.existsSync(path.join(tmp, '.claude'))).toBe(false);
  });
});
