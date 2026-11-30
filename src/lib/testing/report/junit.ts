/**
 * JUnit XML, the format CI systems (GitHub test reporters, GitLab, Jenkins, CircleCI) read: one
 * suite per destination, one case per fixture.
 */
import * as path from 'node:path';
import { escapeXml } from '../../xml.js';
import type { CaseResult } from '../runner.js';
import { suiteName } from './summary.js';

/**
 * Characters XML 1.0 can't hold even escaped: C0 controls other than tab/LF/CR, lone surrogates,
 * U+FFFE and U+FFFF. A response excerpt can contain any of them.
 */
const XML_INVALID = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

export function xmlText(value: string): string {
  return escapeXml(value.replace(XML_INVALID, '\ufffd'));
}

function seconds(ms: number | null): string {
  return ((ms ?? 0) / 1000).toFixed(3);
}

function caseXml(r: CaseResult, suite: string, cwd: string): string {
  const name = xmlText(r.case.rel);
  const cls = xmlText(`${suite}.${r.case.fixture.origin.source?.slug ?? 'source'}`);
  const open = `    <testcase name="${name}" classname="${cls}" file="${xmlText(path.relative(cwd, r.case.file).split(path.sep).join('/'))}" time="${seconds(r.latencyMs)}"`;
  const detail = (): string => {
    const lines = [
      `${r.method} ${r.url ?? r.case.path}`,
      ...(r.status !== null ? [`status ${r.status}`] : []),
      ...r.failures.map((f) => `- ${f}`),
      ...(r.excerpt ? ['', 'response:', r.excerpt] : []),
    ];
    return xmlText(lines.join('\n'));
  };
  switch (r.outcome) {
    case 'passed':
      return `${open}/>`;
    case 'skipped':
      return `${open}>\n      <skipped message="${xmlText(r.failures[0] ?? 'skipped')}"/>\n    </testcase>`;
    case 'failed':
      return `${open}>\n      <failure message="${xmlText(r.failures[0] ?? 'failed')}" type="AssertionError">${detail()}</failure>\n    </testcase>`;
    case 'error':
      return `${open}>\n      <error message="${xmlText(r.failures[0] ?? 'error')}" type="RequestError">${detail()}</error>\n    </testcase>`;
  }
}

export function junitXml(results: CaseResult[], opts: { name?: string; durationMs: number; timestamp?: Date; cwd?: string }): string {
  const suites = new Map<string, CaseResult[]>();
  for (const r of results) {
    const s = suiteName(r);
    suites.set(s, [...(suites.get(s) ?? []), r]);
  }
  const count = (rs: CaseResult[], o: CaseResult['outcome']): number => rs.filter((r) => r.outcome === o).length;
  const stamp = (opts.timestamp ?? new Date()).toISOString().replace(/\.\d{3}Z$/, '');
  const body: string[] = [];
  for (const [suite, rs] of suites) {
    const time = rs.reduce((t, r) => t + (r.latencyMs ?? 0), 0);
    body.push(
      `  <testsuite name="${xmlText(suite)}" tests="${rs.length}" failures="${count(rs, 'failed')}" errors="${count(rs, 'error')}" skipped="${count(rs, 'skipped')}" time="${seconds(time)}" timestamp="${stamp}">`,
      ...rs.map((r) => caseXml(r, suite, opts.cwd ?? process.cwd())),
      '  </testsuite>',
    );
  }
  const name = xmlText(opts.name ?? 'hookbase webhook tests');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites name="${name}" tests="${results.length}" failures="${count(results, 'failed')}" errors="${count(results, 'error')}" skipped="${count(results, 'skipped')}" time="${seconds(opts.durationMs)}">`,
    ...body,
    '</testsuites>',
    '',
  ].join('\n');
}
