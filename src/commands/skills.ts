/**
 * `hookbase skills`: list, show and install the agent skills (SKILL.md files) the Hookbase site
 * publishes, so Claude Code and other coding agents can use them in a project. See lib/skills.ts.
 */
import * as path from 'node:path';
import { getSiteUrl } from '../lib/config.js';
import * as logger from '../lib/logger.js';
import { formatOutput } from '../lib/output.js';
import {
  AGENTS_SKILLS_DIR,
  assertSkillName,
  DEFAULT_SKILLS_DIR,
  fetchSkill,
  fetchSkillIndex,
  planInstall,
  selectSkills,
  shownPath,
  writeInstall,
  type FetchedSkill,
  type InstallAction,
  type SkillIndex,
} from '../lib/skills.js';
import { CommandExit, EXIT_API, EXIT_USAGE } from '../lib/testing/exit.js';
import { terminalSafe } from '../lib/testing/report/console.js';

export interface SkillsOutputFlags {
  json?: boolean;
  xml?: boolean;
  yaml?: boolean;
}

export interface SkillsInstallFlags extends SkillsOutputFlags {
  all?: boolean;
  dir?: string;
  agents?: boolean;
  force?: boolean;
}

/** Control characters other than tab and line breaks, stripped before SKILL.md text reaches a terminal. */
const TERMINAL_UNSAFE_TEXT = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

function machine(flags: SkillsOutputFlags): boolean {
  return !!(flags.json || flags.xml || flags.yaml);
}

/**
 * Run a command body; a CommandExit ends it with its message and exit code. With toStderr (machine
 * output, or `show` whose stdout is the file) the message goes to stderr so stdout stays clean.
 */
async function run(toStderr: boolean, body: () => Promise<void>): Promise<void> {
  try {
    await body();
  } catch (err) {
    if (!(err instanceof CommandExit)) throw err;
    if (toStderr) process.stderr.write(`${err.message}\n`);
    else logger.error(err.message);
    process.exitCode = err.code;
  }
}

function printWarnings(index: SkillIndex, toStderr: boolean): void {
  for (const w of index.warnings) {
    if (toStderr) process.stderr.write(`warning: ${w}\n`);
    else logger.warn(terminalSafe(w));
  }
}

async function loadIndex(base: string, quiet: boolean): Promise<SkillIndex> {
  const spin = quiet ? null : logger.spinner('Fetching skills…');
  try {
    return await fetchSkillIndex(base);
  } finally {
    spin?.stop();
  }
}

export async function skillsListCommand(flags: SkillsOutputFlags): Promise<void> {
  const m = machine(flags);
  await run(m, async () => {
    const index = await loadIndex(getSiteUrl(), m);
    printWarnings(index, m);
    if (m) {
      const rows = index.skills.map((s) => ({ name: s.name, type: s.type, description: s.description, url: s.url, digest: s.digest }));
      console.log(formatOutput(rows, flags.xml, flags.yaml));
      return;
    }
    if (index.skills.length === 0) {
      logger.info(`No skills are published at ${index.indexUrl}`);
      return;
    }
    logger.log('');
    logger.table(['Name', 'Description'], index.skills.map((s) => [terminalSafe(s.name), terminalSafe(s.description)]));
    logger.log('');
    logger.dim('Install with "hookbase skills install <name>" or "hookbase skills install --all"');
  });
}

export async function skillsShowCommand(name: string, flags: SkillsOutputFlags): Promise<void> {
  const m = machine(flags);
  await run(true, async () => {
    assertSkillName(name);
    const base = getSiteUrl();
    const index = await loadIndex(base, true);
    printWarnings(index, true);
    const [entry] = selectSkills(index, [name], false);
    const skill = await fetchSkill(entry, index.indexUrl, base);
    const text = skill.bytes.toString('utf8');
    if (m) {
      console.log(formatOutput({ name: entry.name, url: skill.url, digest: entry.digest, content: text }, flags.xml, flags.yaml));
      return;
    }
    if (process.stdout.isTTY) {
      // A terminal gets the text without control characters; a pipe or file gets the exact bytes.
      const safe = text.replace(TERMINAL_UNSAFE_TEXT, '');
      process.stdout.write(safe.endsWith('\n') ? safe : `${safe}\n`);
    } else {
      process.stdout.write(skill.bytes);
    }
  });
}

const ACTION_LABEL: Record<InstallAction, (s: string) => string> = {
  added: logger.green,
  updated: logger.yellow,
  unchanged: logger.dimText,
};

export async function skillsInstallCommand(names: string[], flags: SkillsInstallFlags): Promise<void> {
  const m = machine(flags);
  await run(m, async () => {
    if (flags.dir !== undefined && flags.agents) throw new CommandExit(EXIT_USAGE, '--dir and --agents can\'t be used together');
    if (flags.dir !== undefined && flags.dir.trim() === '') throw new CommandExit(EXIT_USAGE, '--dir needs a path');
    if (flags.all && names.length > 0) throw new CommandExit(EXIT_USAGE, 'Name the skills to install or pass --all, not both');
    if (!flags.all && names.length === 0) {
      throw new CommandExit(EXIT_USAGE, 'Name the skills to install, or pass --all. "hookbase skills list" shows them.');
    }
    const wanted = [...new Set(names)];
    wanted.forEach(assertSkillName);
    const root = path.resolve(process.cwd(), flags.dir ?? (flags.agents ? AGENTS_SKILLS_DIR : DEFAULT_SKILLS_DIR));

    const base = getSiteUrl();
    const index = await loadIndex(base, m);
    printWarnings(index, m);
    const entries = selectSkills(index, wanted, !!flags.all);
    if (entries.length === 0) throw new CommandExit(EXIT_API, `No skills to install at ${index.indexUrl}`);

    // Download and verify every skill, and check every target, before writing any of them.
    const spin = m ? null : logger.spinner(`Downloading ${entries.length} skill${entries.length === 1 ? '' : 's'}…`);
    let fetched: FetchedSkill[];
    try {
      fetched = await Promise.all(entries.map((e) => fetchSkill(e, index.indexUrl, base)));
    } finally {
      spin?.stop();
    }
    const plans = planInstall(root, fetched, !!flags.force);
    writeInstall(root, plans);

    if (m) {
      console.log(formatOutput({
        source: index.indexUrl,
        dir: root,
        skills: plans.map((p) => ({ name: p.name, file: p.file, action: p.action, digest: p.digest })),
      }, flags.xml, flags.yaml));
      return;
    }
    const width = Math.max(...plans.map((p) => p.action.length));
    for (const p of plans) logger.log(`  ${ACTION_LABEL[p.action](p.action.padEnd(width))}  ${shownPath(p.file)}`);
    const written = plans.filter((p) => p.action !== 'unchanged').length;
    logger.log('');
    if (written > 0) logger.success(`Wrote ${written} skill${written === 1 ? '' : 's'} to ${shownPath(root)}`);
    else logger.info(`The skills in ${shownPath(root)} are already up to date`);
  });
}
