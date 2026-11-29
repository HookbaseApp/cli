/**
 * GitHub Actions output: a results table in the job summary and an error annotation per failed
 * fixture, so no separate Action is needed.
 * https://docs.github.com/actions/reference/workflow-commands-for-github-actions
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { CaseResult } from '../runner.js';
import type { RunSummary } from './summary.js';

export const MAX_ANNOTATIONS = 10;
const MAX_SUMMARY_ROWS = 100;
const MAX_CELL = 300;

/** Escaping for a workflow command's message. */
export function escapeData(s: string): string {
  return s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

/** Escaping for a workflow command's property value (`file=`, `title=`). */
export function escapeProperty(s: string): string {
  return escapeData(s).replace(/:/g, '%3A').replace(/,/g, '%2C');
}

/**
 * Text in a Markdown table cell. The summary renders Markdown and some HTML, and the text can
 * come from the app under test, so markup is neutralized as well as pipes and newlines.
 */
export function mdCell(s: string): string {
  const flat = s.replace(/\s+/g, ' ').trim();
  const cut = flat.length > MAX_CELL ? `${flat.slice(0, MAX_CELL - 1)}…` : flat;
  // Backslashes first, so the escapes added after them stay escapes.
  return cut
    .replace(/([\\`*_[\]#!|])/g, '\\$1')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** The annotation lines for failed and errored cases, at most MAX_ANNOTATIONS plus one notice. */
export function annotations(results: CaseResult[], cwd: string): string[] {
  const bad = results.filter((r) => r.outcome === 'failed' || r.outcome === 'error');
  const lines = bad.slice(0, MAX_ANNOTATIONS).map((r) => {
    const file = path.relative(cwd, r.case.file).split(path.sep).join('/');
    const title = `${r.case.fixture.origin.eventType ?? 'webhook'} ${r.outcome === 'error' ? 'could not be sent' : 'failed'}`;
    return `::error file=${escapeProperty(file)},title=${escapeProperty(title)}::${escapeData(r.failures.join('\n'))}`;
  });
  if (bad.length > MAX_ANNOTATIONS) {
    lines.push(`::notice title=${escapeProperty('Webhook tests')}::${escapeData(`${bad.length - MAX_ANNOTATIONS} more failures are not annotated; see the job summary.`)}`);
  }
  return lines;
}

export function stepSummary(results: CaseResult[], s: RunSummary, target: string): string {
  const icon = { passed: '✅', failed: '❌', error: '⚠️', skipped: '⏭️' } as const;
  const head = s.failed + s.errors > 0 ? '❌ Webhook tests failed' : '✅ Webhook tests passed';
  const out = [
    `### ${head}`,
    '',
    `${s.passed} passed, ${s.failed} failed, ${s.errors} errors, ${s.skipped} skipped against \`${target.replace(/`/g, "'")}\` in ${(s.durationMs / 1000).toFixed(1)} s.`,
    '',
  ];
  // Failures first, then the rest, so a long run still shows what broke.
  const order = { failed: 0, error: 1, skipped: 2, passed: 3 } as const;
  const rows = [...results].sort((a, b) => order[a.outcome] - order[b.outcome]);
  out.push('| | Fixture | Event type | Status | Time | Problem |', '|---|---|---|---|---|---|');
  for (const r of rows.slice(0, MAX_SUMMARY_ROWS)) {
    out.push(
      `| ${icon[r.outcome]} | ${mdCell(r.case.rel)} | ${mdCell(r.case.fixture.origin.eventType ?? '')} | ${r.status ?? ''} | ${r.latencyMs === null ? '' : `${r.latencyMs} ms`} | ${r.outcome === 'passed' ? '' : mdCell(r.failures.join('; '))} |`,
    );
  }
  if (rows.length > MAX_SUMMARY_ROWS) out.push('', `${rows.length - MAX_SUMMARY_ROWS} more fixtures not shown.`);
  out.push('');
  return out.join('\n');
}

/** Write both when running in GitHub Actions. Returns what it did, for tests. */
export function writeGithubOutput(
  results: CaseResult[],
  s: RunSummary,
  target: string,
  env: NodeJS.ProcessEnv = process.env,
  write: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
): { annotations: number; summary: boolean } {
  if (env.GITHUB_ACTIONS !== 'true') return { annotations: 0, summary: false };
  const lines = annotations(results, env.GITHUB_WORKSPACE || process.cwd());
  for (const l of lines) write(l);
  let summary = false;
  if (env.GITHUB_STEP_SUMMARY) {
    try {
      fs.appendFileSync(env.GITHUB_STEP_SUMMARY, stepSummary(results, s, target));
      summary = true;
    } catch {
      // A summary we can't write isn't a test failure.
    }
  }
  return { annotations: lines.length, summary };
}
