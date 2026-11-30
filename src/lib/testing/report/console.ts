import * as logger from '../../logger.js';
import type { CaseResult } from '../runner.js';
import type { RunSummary } from './summary.js';

/** Control characters (other than tab) replaced before an app's text reaches the terminal; line breaks become spaces. */
const TERMINAL_UNSAFE = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f]/g;

export function terminalSafe(text: string): string {
  return text.replace(TERMINAL_UNSAFE, (c) => (c === '\n' || c === '\r' ? ' ' : '?'));
}

/** One line per case as it finishes, failures indented beneath. */
export function printResult(r: CaseResult): void {
  const where = terminalSafe(r.case.rel);
  const status = r.status === null ? '' : ` ${r.status}`;
  const time = r.latencyMs === null ? '' : logger.dimText(` ${r.latencyMs} ms`);
  switch (r.outcome) {
    case 'passed':
      logger.log(`${logger.green('✓')} ${where}${logger.dimText(status)}${time}`);
      return;
    case 'skipped':
      logger.log(`${logger.yellow('○')} ${where} ${logger.dimText(`(${terminalSafe(r.failures[0] ?? 'skipped')})`)}`);
      return;
    case 'failed':
    case 'error':
      logger.log(`${logger.red('✗')} ${where}${status}${time}`);
      for (const f of r.failures) logger.log(`    ${logger.red(terminalSafe(f))}`);
      if (r.outcome === 'failed' && r.excerpt) {
        const line = terminalSafe(r.excerpt).slice(0, 300);
        logger.log(`    ${logger.dimText(`response: ${line}${r.excerpt.length > 300 ? '…' : ''}`)}`);
      }
  }
}

export function printSummary(s: RunSummary): void {
  const parts = [
    s.passed > 0 ? logger.green(`${s.passed} passed`) : '0 passed',
    s.failed > 0 ? logger.red(`${s.failed} failed`) : null,
    s.errors > 0 ? logger.red(`${s.errors} errors`) : null,
    s.skipped > 0 ? logger.yellow(`${s.skipped} skipped`) : null,
  ].filter(Boolean);
  logger.log('');
  logger.log(`${parts.join(', ')} ${logger.dimText(`(${s.total} fixture${s.total === 1 ? '' : 's'}, ${(s.durationMs / 1000).toFixed(1)} s)`)}`);
}
