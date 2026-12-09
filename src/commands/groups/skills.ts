import type { Command } from 'commander';
import { skillsInstallCommand, skillsListCommand, skillsShowCommand } from '../skills.js';

export function registerSkillsCommands(parent: Command): Command {
  const skills = parent
    .command('skills')
    .description('Install Hookbase agent skills (SKILL.md) into your project for Claude Code and other coding agents');

  skills
    .command('list')
    .alias('ls')
    .description('List the agent skills published at www.hookbase.app')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(skillsListCommand);

  skills
    .command('show <name>')
    .description("Print a skill's SKILL.md, after checking it against the index digest")
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(skillsShowCommand);

  skills
    .command('install [names...]')
    .description('Write <dir>/<name>/SKILL.md for each skill, after checking it against the index digest')
    .option('--all', 'Install every published skill')
    .option('--dir <path>', 'Skills directory (default: .claude/skills in the current directory, read by Claude Code)')
    .option('--agents', 'Install into .agents/skills instead, read by Cursor, OpenHands, Warp and other Agent Skills tools')
    .option('--force', 'Overwrite a SKILL.md that differs from the published one')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(skillsInstallCommand);

  skills.addHelpText('after', `
Skills come from https://www.hookbase.app/.well-known/agent-skills/index.json (Agent Skills
Discovery v0.2.0). Set HOOKBASE_SITE_URL to use another site, e.g. a local build.

Examples:
  $ hookbase skills list
  $ hookbase skills show triage-failed-delivery
  $ hookbase skills install --all
  $ hookbase skills install webhook-relay-setup --agents
`);

  return skills;
}
