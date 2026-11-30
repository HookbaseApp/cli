/**
 * `hookbase fixtures pull`: write a destination's recent deliveries (or its providers' sample
 * payloads) as scrubbed fixture files for `hookbase test run`.
 */
import * as path from 'node:path';
import * as logger from '../lib/logger.js';
import { authErrorMessage, isAuthReady } from '../lib/requireAuth.js';
import { ConfigError, loadTestConfig, type PullConfig, type TestConfig } from '../lib/testing/config.js';
import { CommandExit, EXIT_API, EXIT_OK, EXIT_USAGE } from '../lib/testing/exit.js';
import { parsePath, PathSyntaxError } from '../lib/testing/path.js';
import { type DestinationPullReport, pullDestination, PullApiError, type PullOptions, type UpdateMode } from '../lib/testing/pull.js';
import { terminalSafe } from '../lib/testing/report/console.js';

export interface FixturesPullFlags {
  destination?: string[];
  mode?: string;
  eventType?: string[];
  eventId?: string[];
  route?: string[];
  provider?: string;
  perType?: string;
  limit?: string;
  includeFailed?: boolean;
  keep?: string[];
  scrub?: string[];
  out?: string;
  update?: string;
  force?: boolean;
  dryRun?: boolean;
  config?: string;
  json?: boolean;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A destination id or slug; the ref goes into the API path, so `.`, `..` and `/` must never pass. */
const DEST_REF_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
const SCRUB_KINDS = ['secret', 'email', 'phone', 'name', 'handle', 'street', 'city', 'postal', 'ip', 'dob', 'gov_id', 'card'];

/** Repeatable option collector for commander. */
export function collect(value: string, previous: string[] = []): string[] {
  return previous.concat(value);
}

function intFlag(value: string | undefined, name: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new CommandExit(EXIT_USAGE, `${name} must be a whole number from ${min} to ${max}`);
  return n;
}

function checkPath(p: string, flag: string): string {
  try {
    parsePath(p, { wildcard: true });
  } catch (err) {
    if (err instanceof PathSyntaxError) throw new CommandExit(EXIT_USAGE, `${flag} ${p}: ${err.message}`);
    throw err;
  }
  return p;
}

/** `path` or `path=kind`. A path can hold `=` inside quotes, so only a trailing `=<kind>` counts. */
export function parseScrubFlag(value: string): { path: string; kind?: string } {
  const m = /^(.*)=([a-z_]+)$/.exec(value);
  if (m && SCRUB_KINDS.includes(m[2])) return { path: checkPath(m[1], '--scrub'), kind: m[2] };
  if (m && !m[1].includes('[')) throw new CommandExit(EXIT_USAGE, `--scrub ${value}: unknown kind "${m[2]}" (one of ${SCRUB_KINDS.join(', ')})`);
  return { path: checkPath(value, '--scrub') };
}

/** Flags over the config file's `pull:` block over defaults. */
export function resolvePullOptions(flags: FixturesPullFlags, config: TestConfig, cwd: string): PullOptions {
  const pull: PullConfig = config.pull ?? {};
  const destinations = flags.destination?.length ? flags.destination : pull.destinations ?? [];
  if (destinations.length === 0) {
    throw new CommandExit(EXIT_USAGE, 'Name a destination with -d <id-or-slug> (or pull.destinations in hookbase.tests.yaml)');
  }
  for (const d of destinations) {
    if (!DEST_REF_RE.test(d)) throw new CommandExit(EXIT_USAGE, `${JSON.stringify(d)} is not a destination id or slug`);
  }
  const mode = (flags.mode ?? pull.mode ?? 'events') as PullOptions['mode'];
  if (mode !== 'events' && mode !== 'catalog') throw new CommandExit(EXIT_USAGE, '--mode must be events or catalog');
  const update = (flags.update ?? 'missing') as UpdateMode;
  if (!['missing', 'refresh', 'replace'].includes(update)) throw new CommandExit(EXIT_USAGE, '--update must be missing, refresh or replace');
  if (update === 'replace' && !flags.force && !flags.dryRun) {
    throw new CommandExit(EXIT_USAGE, '--update replace deletes the destination\'s existing fixtures first; add --force to confirm (or --dry-run to preview)');
  }
  const eventIds = flags.eventId ?? [];
  for (const id of eventIds) if (!UUID_RE.test(id)) throw new CommandExit(EXIT_USAGE, `--event-id ${id} is not an event id (a UUID)`);
  if (eventIds.length > 0 && mode === 'catalog') throw new CommandExit(EXIT_USAGE, '--event-id works with --mode events only');
  if (eventIds.length > 0 && update === 'refresh') throw new CommandExit(EXIT_USAGE, '--update refresh re-pulls the fixtures already on disk; drop --event-id');
  const routeIds = flags.route?.length ? flags.route : pull.routeIds ?? [];
  for (const id of routeIds) if (!UUID_RE.test(id)) throw new CommandExit(EXIT_USAGE, `--route ${id} is not a route id (a UUID)`);

  const scrub = flags.scrub?.length
    ? flags.scrub.map(parseScrubFlag)
    : (pull.scrub ?? []).map((s) => (typeof s === 'string' ? { path: checkPath(s, 'pull.scrub') } : { path: checkPath(s.path, 'pull.scrub'), ...(s.kind ? { kind: s.kind } : {}) }));
  const keep = (flags.keep?.length ? flags.keep : pull.keep ?? []).map((k) => checkPath(k, '--keep'));
  if (scrub.length > 100 || keep.length > 100) throw new CommandExit(EXIT_USAGE, 'At most 100 --scrub and 100 --keep paths');

  const eventTypes = flags.eventType?.length ? flags.eventType : pull.eventTypes;
  if ((eventTypes?.length ?? 0) > 50) throw new CommandExit(EXIT_USAGE, 'At most 50 event types');
  if (routeIds.length > 20) throw new CommandExit(EXIT_USAGE, 'At most 20 routes');

  return {
    destinations,
    mode,
    eventTypes,
    eventIds,
    routeIds,
    perType: intFlag(flags.perType, '--per-type', 1, 5) ?? pull.perType ?? 1,
    limit: intFlag(flags.limit, '--limit', 1, 50) ?? pull.limit ?? 20,
    includeFailed: flags.includeFailed ?? pull.includeFailed ?? false,
    keep,
    scrub,
    providerId: flags.provider ?? pull.providerId,
    out: flags.out ? path.resolve(cwd, flags.out) : config.fixtures,
    update,
    dryRun: !!flags.dryRun,
  };
}

/** Every skip reason the fixtures endpoint returns, in words. */
export const SKIP_HELP: Record<string, string> = {
  transient: 'the source keeps payloads only briefly',
  payload_expired: 'the payload is past retention',
  undecryptable: 'the payload could not be decrypted',
  transform_failed: 'the route transform failed',
  too_large: 'over 256 KB',
  filtered_out: "the route's filter doesn't pass it",
  schema_failed: "the route's schema rejects it",
  no_catalog_provider: 'the source has no catalog provider; pass --provider',
  no_sample: 'the catalog has no sample for this event type',
  route_inactive: 'the route is paused or no longer sends to this destination',
  source_missing: "the event's source no longer exists",
};

export function printPullReport(r: DestinationPullReport, opts: { out: string; dryRun: boolean }): void {
  const name = terminalSafe(r.destination ? `${r.destination.name} (${r.destination.slug})` : r.ref);
  logger.log(logger.bold(name));
  const verb = opts.dryRun ? { added: 'would add', updated: 'would update', removed: 'would remove', unchanged: 'unchanged' } : { added: 'added', updated: 'updated', removed: 'removed', unchanged: 'unchanged' };
  for (const f of r.files) {
    const mark = f.action === 'removed' ? logger.red('-') : f.action === 'unchanged' ? logger.dimText('=') : logger.green('+');
    logger.log(`  ${mark} ${path.relative(process.cwd(), path.join(opts.out, ...f.file.split('/')))} ${logger.dimText(verb[f.action])}`);
    if (f.action === 'removed' || f.action === 'unchanged') continue;
    if (f.scrubbed.length > 0) {
      const shown = f.scrubbed.slice(0, 12).map((s) => `${terminalSafe(s.path)} ${logger.dimText(`(${terminalSafe(`${s.kind}, ${s.by}`)})`)}`);
      logger.log(`      scrubbed: ${shown.join(', ')}${f.scrubbed.length > 12 ? logger.dimText(` and ${f.scrubbed.length - 12} more`) : ''}`);
    } else {
      logger.log(`      ${logger.dimText('scrubbed: nothing matched')}`);
    }
    for (const w of f.warnings) logger.log(`      ${logger.yellow('!')} ${terminalSafe(w)}`);
  }
  if (r.files.length === 0) logger.log(`  ${logger.dimText('no new fixtures')}`);
  if (r.skipped.length > 0) {
    const byReason = new Map<string, number>();
    for (const s of r.skipped) byReason.set(s.reason, (byReason.get(s.reason) ?? 0) + 1);
    const parts = [...byReason].map(([reason, n]) => `${n} ${reason}${SKIP_HELP[reason] ? ` (${SKIP_HELP[reason]})` : ''}`);
    logger.log(`  ${logger.dimText(`skipped: ${parts.join('; ')}${r.skippedOmitted ? `; ${r.skippedOmitted} more` : ''}`)}`);
  }
  if (r.pending.length > 0) logger.warn(`  ${r.pending.length} deliveries could not be rendered this time; run the pull again for them`);
  if (r.expired.length > 0) logger.warn(`  ${r.expired.length} fixtures kept as they were; their events are no longer available: ${r.expired.join(', ')}`);
}

/** Pull every destination. Throws CommandExit. */
export async function runPull(o: PullOptions, opts: { json: boolean }): Promise<DestinationPullReport[]> {
  if (!isAuthReady()) throw new CommandExit(EXIT_USAGE, `${authErrorMessage()} (or set HOOKBASE_API_KEY)`);
  const reports: DestinationPullReport[] = [];
  for (const ref of o.destinations) {
    const spin = opts.json ? null : logger.spinner(`Pulling fixtures for ${ref}…`);
    try {
      const r = await pullDestination(ref, o);
      spin?.stop();
      reports.push(r);
      if (!opts.json) printPullReport(r, { out: o.out, dryRun: o.dryRun });
    } catch (err) {
      spin?.stop();
      if (err instanceof PullApiError) {
        throw new CommandExit(EXIT_API, `${ref}: ${pullErrorText(err)}`);
      }
      throw err;
    }
  }
  return reports;
}

function pullErrorText(err: PullApiError): string {
  if (err.status === 404) return `${err.message}. Check the destination id or slug.`;
  return err.message;
}

export async function fixturesPullCommand(flags: FixturesPullFlags): Promise<void> {
  try {
    let config: TestConfig;
    try {
      config = loadTestConfig({ cwd: process.cwd(), file: flags.config });
    } catch (err) {
      if (err instanceof ConfigError) throw new CommandExit(EXIT_USAGE, err.message);
      throw err;
    }
    const o = resolvePullOptions(flags, config, process.cwd());
    const reports = await runPull(o, { json: !!flags.json });
    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ out: o.out, dryRun: o.dryRun, destinations: reports }, null, 2)}\n`);
    } else {
      const written = reports.reduce((n, r) => n + r.files.filter((f) => f.action === 'added' || f.action === 'updated').length, 0);
      logger.log('');
      if (o.dryRun) logger.info('Dry run: nothing was written.');
      else if (written > 0) {
        logger.success(`Wrote ${written} fixture${written === 1 ? '' : 's'} to ${path.relative(process.cwd(), o.out) || '.'}`);
        logger.warn('Review the files before committing them: the scrubber replaces values it recognizes, and free text can still hold personal data.');
      }
    }
    process.exitCode = EXIT_OK;
  } catch (err) {
    if (err instanceof CommandExit) {
      reportExit(err, !!flags.json);
      return;
    }
    throw err;
  }
}

/** End with the message and code; under --json the message goes to stderr so stdout stays JSON. */
export function reportExit(err: CommandExit, json: boolean): void {
  if (json) process.stderr.write(`${err.message}\n`);
  else logger.error(err.message);
  process.exitCode = err.code;
}
