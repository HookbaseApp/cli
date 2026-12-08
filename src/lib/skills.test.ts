import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('./config.js', () => ({ DEFAULT_SITE_URL: 'https://www.hookbase.app', getSiteUrl: () => 'https://www.hookbase.app' }));

const { installTarget, isValidSkillName, planInstall, resolveSkillUrl, sha256Digest, skillFile, skillsIndexUrl, writeInstall } = await import('./skills.js');
const { CommandExit } = await import('./testing/exit.js');

const entry = (url: string) => ({ name: 'demo', type: 'skill-md' as const, description: '', url, digest: `sha256:${'0'.repeat(64)}` });
const PROD_INDEX = 'https://www.hookbase.app/.well-known/agent-skills/index.json';

describe('isValidSkillName', () => {
  it.each(['a', 'demo', 'webhook-relay-setup', 'v2-skill', '0', 'a'.repeat(64)])('accepts %j', (n) => {
    expect(isValidSkillName(n)).toBe(true);
  });
  it.each(['', '-', 'a-', '-a', 'a--b', 'A', 'a_b', 'a.b', '..', 'a/b', 'a'.repeat(65), 'a\u0000', 42, null, undefined])('rejects %j', (n) => {
    expect(isValidSkillName(n)).toBe(false);
  });
});

describe('skillFile', () => {
  it('is <root>/<name>/SKILL.md', () => {
    expect(skillFile('/p/.claude/skills', 'demo')).toBe(path.resolve('/p/.claude/skills/demo/SKILL.md'));
  });
  it.each(['../x', '..', 'a/../../b'])('throws a usage CommandExit for %j', (name) => {
    let thrown: unknown;
    try {
      skillFile('/p/.claude/skills', name);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(CommandExit);
    expect((thrown as InstanceType<typeof CommandExit>).code).toBe(2);
  });
});

describe('sha256Digest', () => {
  it('formats sha256:<hex> over the raw bytes', () => {
    expect(sha256Digest(Buffer.from(''))).toBe('sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });
});

describe('skillsIndexUrl', () => {
  it('uses the origin of the site URL', () => {
    expect(skillsIndexUrl('https://www.hookbase.app/')).toBe(PROD_INDEX);
    expect(skillsIndexUrl('http://127.0.0.1:4000/docs?x=1')).toBe('http://127.0.0.1:4000/.well-known/agent-skills/index.json');
  });
  it.each(['not a url', 'file:///etc', 'ftp://example.com'])('rejects %j', (base) => {
    expect(() => skillsIndexUrl(base)).toThrow(CommandExit);
  });
});

describe('resolveSkillUrl', () => {
  it('keeps an absolute same-origin url and drops the fragment', () => {
    expect(resolveSkillUrl(entry('https://www.hookbase.app/skills/demo/SKILL.md#top'), PROD_INDEX, 'https://www.hookbase.app'))
      .toBe('https://www.hookbase.app/skills/demo/SKILL.md');
  });
  it('resolves path-absolute and relative urls against the index URL', () => {
    expect(resolveSkillUrl(entry('/skills/demo/SKILL.md'), PROD_INDEX, 'https://www.hookbase.app')).toBe('https://www.hookbase.app/skills/demo/SKILL.md');
    expect(resolveSkillUrl(entry('demo/SKILL.md'), PROD_INDEX, 'https://www.hookbase.app')).toBe('https://www.hookbase.app/.well-known/agent-skills/demo/SKILL.md');
  });
  it('moves production urls onto an overridden site, keeping the path and query', () => {
    const local = 'http://localhost:3000';
    expect(resolveSkillUrl(entry('https://www.hookbase.app/skills/demo/SKILL.md?v=2'), `${local}/.well-known/agent-skills/index.json`, local))
      .toBe('http://localhost:3000/skills/demo/SKILL.md?v=2');
  });
  it('refuses other origins, including another port or scheme on the same host', () => {
    const local = 'http://localhost:3000';
    const idx = `${local}/.well-known/agent-skills/index.json`;
    expect(() => resolveSkillUrl(entry('https://evil.example/SKILL.md'), idx, local)).toThrow(/refusing to fetch/);
    expect(() => resolveSkillUrl(entry('http://localhost:3001/skills/demo/SKILL.md'), idx, local)).toThrow(/refusing to fetch/);
    expect(() => resolveSkillUrl(entry('https://hookbase.app/skills/demo/SKILL.md'), PROD_INDEX, 'https://www.hookbase.app')).toThrow(/refusing to fetch/);
  });
});

describe('writeInstall', () => {
  let tmp: string;
  const skill = (name: string, text: string) => {
    const bytes = Buffer.from(text);
    return { entry: { name, type: 'skill-md' as const, description: '', url: `/skills/${name}/SKILL.md`, digest: sha256Digest(bytes) }, url: '', bytes };
  };
  const errorOf = (fn: () => unknown) => {
    try {
      fn();
    } catch (err) {
      return err as InstanceType<typeof CommandExit>;
    }
    throw new Error('expected a throw');
  };
  const tmpFiles = (dir: string): string[] =>
    fs.readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith('.tmp'));

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-skills-lib-'));
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('writes new files and reports the names, leaving no temp files', () => {
    const target = installTarget(tmp, {});
    const plans = planInstall(target, [skill('one', '# one\n'), skill('two', '# two\n')], false);
    expect(writeInstall(target, plans)).toEqual(['one', 'two']);
    expect(fs.readFileSync(path.join(tmp, '.claude/skills/two/SKILL.md'), 'utf8')).toBe('# two\n');
    expect(tmpFiles(tmp)).toEqual([]);
  });

  it('names the skills already written when a later one fails', () => {
    const target = installTarget(tmp, {});
    const plans = planInstall(target, [skill('one', '# one\n'), skill('two', '# two\n'), skill('three', '# three\n')], false);
    fs.mkdirSync(path.join(tmp, '.claude/skills'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '.claude/skills/two'), 'in the way');
    const err = errorOf(() => writeInstall(target, plans));
    expect(err).toBeInstanceOf(CommandExit);
    expect(err.code).toBe(2);
    expect(err.message).toMatch(/^two: /);
    expect(err.message).toContain(`${path.join('.claude', 'skills', 'two')} is not a directory. Already written: one.`);
    expect(fs.existsSync(path.join(tmp, '.claude/skills/three'))).toBe(false);
  });

  it('never replaces a file that appeared after planning, and says nothing was written', () => {
    const target = installTarget(tmp, { dir: 'skills' });
    const plans = planInstall(target, [skill('one', '# one\n')], false);
    fs.mkdirSync(path.join(tmp, 'skills/one'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'skills/one/SKILL.md'), 'theirs');
    const err = errorOf(() => writeInstall(target, plans));
    expect(err.code).toBe(2);
    expect(err.message).toContain('appeared while installing; not overwriting it. No SKILL.md was written.');
    expect(fs.readFileSync(path.join(tmp, 'skills/one/SKILL.md'), 'utf8')).toBe('theirs');
    expect(tmpFiles(tmp)).toEqual([]);
  });

  it('replaces a changed file only with force, by rename', () => {
    const target = installTarget(tmp, { agents: true });
    fs.mkdirSync(path.join(tmp, '.agents/skills/one'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '.agents/skills/one/SKILL.md'), 'edited');
    expect(errorOf(() => planInstall(target, [skill('one', '# one\n')], false)).message).toContain('use --force to overwrite');
    const plans = planInstall(target, [skill('one', '# one\n')], true);
    expect(plans.map((p) => p.action)).toEqual(['updated']);
    writeInstall(target, plans);
    expect(fs.readFileSync(path.join(tmp, '.agents/skills/one/SKILL.md'), 'utf8')).toBe('# one\n');
    expect(tmpFiles(tmp)).toEqual([]);
  });
});
