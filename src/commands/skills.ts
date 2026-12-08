/**
 * `hookbase skills`: list, show and install the agent skills (SKILL.md files) the Hookbase site
 * publishes, so Claude Code and other coding agents can use them in a project. See lib/skills.ts.
 */
import { getSiteUrl } from '../lib/config.js';
import * as logger from '../lib/logger.js';
import { formatOutput } from '../lib/output.js';
import {
  assertSkillName,
  fetchSkill,
  fetchSkillIndex,
  fetchSkills,
  fsErrorExit,
  installTarget,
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

/**
 * Stripped before SKILL.md text reaches a terminal: control characters other than tab and newline
 * (carriage return included, which can overwrite a line), DEL, C1 controls, and the bidi embedding,
 * override and isolate controls that can make text read differently from what it is.
 */
const TERMINAL_UNSAFE_TEXT = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;
/** Bidi controls, removed from list cells on top of terminalSafe(). */
const BIDI_CONTROLS = /[\u202a-\u202e\u2066-\u2069]/g;
/**
 * Raw in JSON.stringify output but unsafe on a terminal: DEL, C1 controls (0x9b can start an escape
 * sequence) and bidi controls. They can only occur inside JSON strings, so a \uXXXX escape keeps the
 * value the same. The YAML and XML formatters already escape these.
 */
const JSON_TERMINAL_UNSAFE = /[\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029]/g;

function machine(flags: SkillsOutputFlags): boolean {
  return !!(flags.json || flags.xml || flags.yaml);
}

/** --json/--xml/--yaml output, with nothing that can drive a terminal left raw. */
function machineOutput(data: unknown, flags: SkillsOutputFlags): string {
  const out = formatOutput(data, flags.xml, flags.yaml);
  if (flags.xml || flags.yaml) return out;
  return out.replace(JSON_TERMINAL_UNSAFE, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function cell(text: string): string {
  return terminalSafe(text).replace(BIDI_CONTROLS, '');
}

/**
 * Run a command body; a CommandExit, or a file-system error (ENOTDIR, EACCES, ENOSPC, ...), ends it
 * with a one-line message and its exit code. With toStderr (machine output, or `show` whose stdout
 * is the file) the message goes to stderr so stdout stays clean.
 */
async function run(toStderr: boolean, body: () => Promise<void>): Promise<void> {
  try {
    await body();
  } catch (caught) {
    const err = caught instanceof CommandExit ? caught : fsErrorExit(caught);
    if (!err) throw caught;
    const message = terminalSafe(err.message);
    if (toStderr) process.stderr.write(`${message}\n`);
    else logger.error(message);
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
      console.log(machineOutput(rows, flags));
      return;
    }
    if (index.skills.length === 0) {
      logger.info(`No skills are published at ${index.indexUrl}`);
      return;
    }
    logger.log('');
    logger.table(['Name', 'Description'], index.skills.map((s) => [cell(s.name), cell(s.description)]));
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
      console.log(machineOutput({ name: entry.name, url: skill.url, digest: entry.digest, content: text }, flags));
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
    const target = installTarget(process.cwd(), { dir: flags.dir, agents: flags.agents });

    const base = getSiteUrl();
    const index = await loadIndex(base, m);
    printWarnings(index, m);
    const entries = selectSkills(index, wanted, !!flags.all);
    if (entries.length === 0) throw new CommandExit(EXIT_API, `No skills to install at ${index.indexUrl}`);

    // Download and verify every skill, and check every target, before writing any of them.
    const spin = m ? null : logger.spinner(`Downloading ${entries.length} skill${entries.length === 1 ? '' : 's'}…`);
    let fetched: FetchedSkill[];
    try {
      fetched = await fetchSkills(entries, index.indexUrl, base);
    } finally {
      spin?.stop();
    }
    const plans = planInstall(target, fetched, !!flags.force);
    writeInstall(target, plans);

    if (m) {
      console.log(machineOutput({
        source: index.indexUrl,
        dir: target.root,
        skills: plans.map((p) => ({ name: p.name, file: p.file, action: p.action, digest: p.digest })),
      }, flags));
      return;
    }
    const width = Math.max(...plans.map((p) => p.action.length));
    for (const p of plans) logger.log(`  ${ACTION_LABEL[p.action](p.action.padEnd(width))}  ${shownPath(p.file)}`);
    const written = plans.filter((p) => p.action !== 'unchanged').length;
    logger.log('');
    if (written > 0) logger.success(`Wrote ${written} skill${written === 1 ? '' : 's'} to ${shownPath(target.root)}`);
    else logger.info(`The skills in ${shownPath(target.root)} are already up to date`);
  });
}
