import { confirm } from '@inquirer/prompts';
import { ExitPromptError } from '@inquirer/core';
import * as api from '../lib/api.js';
import * as logger from '../lib/logger.js';
import { requireAuth } from '../lib/requireAuth.js';
import { formatOutput } from '../lib/output.js';
import { readProviderKey, keyInputProblem } from '../lib/credentialInput.js';
import { redactSecret } from '../lib/redact.js';

// Connected Sources: `inbound sources connection get|connect|update|disconnect|run|items`.
// The provider API key is never a flag value. connect and a key update read it from a masked
// prompt on a terminal, or from stdin with --credential-stdin; output only ever shows the
// connection's credentialHint, and every error line is scrubbed of the key.

/** Helper to check if an error is a prompt cancellation (Ctrl+C) */
function isPromptCancelled(error: unknown): boolean {
  return error instanceof ExitPromptError ||
    (error instanceof Error && error.name === 'ExitPromptError');
}

type OutputOptions = { json?: boolean; xml?: boolean; yaml?: boolean };

const CMD = 'hookbase inbound sources connection';

/** What each provider's key is and the permissions connect needs (the API's requirements). */
const PROVIDER_KEYS: Record<api.ConnectionProvider, { name: string; key: string; permissions: string }> = {
  stripe: {
    name: 'Stripe',
    key: 'restricted key (rk_live_… or rk_test_…)',
    permissions: 'Webhook Endpoints: Write and Events: Read',
  },
  github: {
    name: 'GitHub',
    key: 'fine-grained personal access token (github_pat_…)',
    permissions: 'Webhooks: Read and write, limited to the repository or organization',
  },
  paddle: {
    name: 'Paddle',
    key: 'API key (pdl_live_apikey_… or pdl_sdbx_apikey_…)',
    permissions: 'notification_setting.write and notification.write',
  },
};

function isConnectionProvider(value: string): value is api.ConnectionProvider {
  return (api.CONNECTION_PROVIDERS as readonly string[]).includes(value);
}

/** "Stripe" for stripe, and so on; the raw id for one this CLI doesn't know. */
export function providerName(provider: string): string {
  return isConnectionProvider(provider) ? PROVIDER_KEYS[provider].name : provider;
}

/** A connection status, coloured. */
export function formatConnectionStatus(status: string): string {
  switch (status) {
    case 'active': return logger.green('active');
    case 'pending': return logger.yellow('pending');
    case 'error': return logger.red('error');
    case 'credential_invalid': return logger.red('credential invalid');
    default: return logger.dimText(status || 'unknown');
  }
}

/** One line for a source's connection summary (sources list/get), or '-' when it has none. */
export function connectionSummaryText(connection: api.SourceConnectionSummary | null | undefined): string {
  if (!connection) return '-';
  return `${connection.provider} ${formatConnectionStatus(connection.status)}`;
}

/** How recovery got an event to its source, readably. */
export function recoveryMethodText(method: string): string {
  switch (method) {
    case 'self_ingest': return 'self-ingest (Hookbase fetched the Stripe event)';
    case 'redelivery': return 'redelivery (GitHub)';
    case 'replay': return 'replay (Paddle)';
    default: return method;
  }
}

function formatDate(dateStr: string | null | undefined): string {
  if (!dateStr) return '-';
  return new Date(dateStr).toLocaleString();
}

/** Seconds as a wait: "45 seconds", "about 37 minutes", "about 2 hours". */
export function formatWait(seconds: number): string {
  if (seconds < 90) return `${seconds} second${seconds === 1 ? '' : 's'}`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return `about ${minutes} minutes`;
  return `about ${Math.round(minutes / 60)} hours`;
}

/** Split a comma-separated flag value into trimmed, non-empty items. */
function parseCsv(raw: string): string[] {
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

// The API's rules for connect's body (connectSourceSchema), checked before anything is sent: every
// connect attempt, a refused one included, counts against the 10-an-hour limit.
const EVENT_TYPE_NAME = /^[a-z0-9_]+(\.[a-z0-9_]+)*$/;
const GITHUB_REPO = /^[^/\s]+\/[^/\s]+$/;
const GITHUB_ORG = /^[^/\s]+$/;

/** --events as the API's `events`, or an error that names entries by position, not by value. */
function parseEvents(raw: string | undefined): { ok: true; events?: string[] } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true };
  const events = parseCsv(raw);
  if (events.length === 0) return { ok: false, error: '--events needs at least one event name (or "*" for every event)' };
  if (events.length > 300) return { ok: false, error: '--events takes at most 300 event names' };
  if (events.includes('*') && events.length > 1) return { ok: false, error: '--events: "*" means every event; give it alone' };
  const bad = events.findIndex((e) => e !== '*' && (e.length > 100 || !EVENT_TYPE_NAME.test(e)));
  if (bad >= 0) {
    return {
      ok: false,
      error: `--events entry ${bad + 1} is not an event name. Use the provider's names, e.g. invoice.paid (Stripe), pull_request (GitHub), transaction.completed (Paddle)`,
    };
  }
  return { ok: true, events };
}

/** The refusal for a key given as a flag value. The value is never printed or sent. */
const KEY_FLAG_REFUSED =
  'The provider key is not accepted as a flag value: it would stay in your shell history and the process list. ' +
  'Leave out --credential to type it at a masked prompt, or pipe it in with --credential-stdin.';

/** An API error for connect or a key update, with any hint lines. The key is scrubbed from both. */
export function connectionErrorLines(
  result: { error?: string; code?: string; retryAfter?: number; status: number },
  ctx: { sourceId: string; action: 'connect' | 'update'; provider?: string; key?: string }
): { message: string; hints: string[] } {
  const message = result.error ?? 'Request failed';
  const hints: string[] = [];
  const known = ctx.provider && isConnectionProvider(ctx.provider) ? PROVIDER_KEYS[ctx.provider] : undefined;
  const check = `"${CMD} get ${ctx.sourceId}"`;

  switch (result.code) {
    case 'CONNECT_OUTCOME_UNKNOWN':
      return {
        message: 'The outcome is unknown: Hookbase could not confirm that the connect finished.',
        hints: [`Wait a minute, then check with ${check}. Connect again only if the source is not connected.`],
      };
    case 'RATE_LIMITED':
      if (result.retryAfter !== undefined) hints.push(`Retry after ${formatWait(result.retryAfter)} (retryAfter: ${result.retryAfter}s).`);
      hints.push('Connect and key updates share a limit of 10 attempts an hour per organization.');
      break;
    case 'PROVIDER_RATE_LIMITED':
      if (result.retryAfter !== undefined) hints.push(`Retry after ${formatWait(result.retryAfter)} (retryAfter: ${result.retryAfter}s).`);
      break;
    case 'CONNECTION_CONFLICT':
      hints.push(`See the connection's state with ${check}.`);
      break;
    case 'INVALID_CREDENTIAL':
    case 'PROVIDER_CREDENTIAL_INVALID':
    case 'PROVIDER_PERMISSION_DENIED':
      if (known) hints.push(`${known.name} needs a ${known.key} with ${known.permissions}.`);
      break;
    default:
      // No answer, or a 5xx the API didn't explain: the request may have been carried out. It is
      // not retried; say how to find out instead of inviting a second attempt.
      if (result.status === 0 || (result.status >= 500 && !result.code)) {
        hints.push(`The ${ctx.action === 'connect' ? 'connect' : 'update'} may have reached Hookbase before this failed. Check with ${check} before trying again.`);
      }
  }

  return {
    message: redactSecret(message, ctx.key),
    hints: hints.map((h) => redactSecret(h, ctx.key)),
  };
}

/** Readable text for 409 RECONCILE_REFUSED's `reason`. */
export function reconcileRefusalText(reason: string | undefined, sourceId: string): string | undefined {
  switch (reason) {
    case 'pending':
      return 'A connect for this source is still in progress.';
    case 'credential_invalid':
      return `The provider no longer accepts the stored key. Replace it first: "${CMD} update ${sourceId} --replace-credential".`;
    case 'disabled':
      return `Recovery is turned off for this source. Turn it on with "${CMD} update ${sourceId} --reconcile on".`;
    case 'running':
      return 'A recovery run is in progress now.';
    case 'too_soon':
      return 'Recovery ran for this source in the last 5 minutes. Try again shortly.';
    default:
      return undefined;
  }
}

/** The connection as it stands, or an error to print. */
async function currentConnection(sourceId: string): Promise<{ ok: true; connection: api.SourceConnection | null } | { ok: false; error: string }> {
  const result = await api.getSourceConnection(sourceId);
  if (result.error) return { ok: false, error: result.error };
  return { ok: true, connection: result.data?.connection ?? null };
}

function printConnection(sourceId: string, c: api.SourceConnection): void {
  logger.log('');
  logger.log(logger.bold('Source Connection'));
  logger.log('');
  logger.log(`Provider:    ${providerName(c.provider)}`);
  logger.log(`Account:     ${c.accountLabel ?? '-'}`);
  logger.log(`Environment: ${c.environment}`);
  logger.log(`Status:      ${formatConnectionStatus(c.status)}`);
  logger.log(`Key:         ${c.credentialHint}${c.credentialExpiresAt ? ` (expires ${formatDate(c.credentialExpiresAt)})` : ''}`);
  logger.log(`Webhook:     ${c.remoteId ?? '-'}`);
  if (c.githubTarget) {
    const t = c.githubTarget;
    logger.log(`GitHub:      ${t.kind === 'org' ? `organization ${t.org ?? '-'}` : `${t.owner ?? '-'}/${t.repo ?? '-'}`}`);
  }
  const events = c.events ?? [];
  logger.log(`Events:      ${events.length === 0 || (events.length === 1 && events[0] === '*') ? 'all' : events.join(', ')}`);
  logger.log(`Recovery:    ${c.reconcileEnabled ? logger.green('on') : logger.dimText('off')}${c.running ? logger.yellow(' (running now)') : ''}`);
  if (c.nextRunAt) logger.log(`Next run:    ${formatDate(c.nextRunAt)}`);
  if (c.lastRun) {
    const r = c.lastRun;
    logger.log(`Last run:    ${formatDate(r.finishedAt ?? c.lastRunAt)} (${r.stoppedReason})`);
    logger.log(`             found ${r.found}, recovered ${r.recovered}, requested ${r.requested}, gave up ${r.gaveUp}, already received ${r.alreadyReceived}`);
  } else if (c.lastRunAt) {
    logger.log(`Last run:    ${formatDate(c.lastRunAt)}`);
  }
  if (c.lastError) logger.log(`Last error:  ${logger.red(c.lastError)}`);
  logger.log(`Recovered:   ${c.recoveredTotal ?? 0} event(s) since connect`);
  logger.log(`Connected:   ${formatDate(c.createdAt)}`);
  logger.log('');
  if (c.status === 'credential_invalid') {
    logger.warn(`${providerName(c.provider)} refused the stored key. Replace it with "${CMD} update ${sourceId} --replace-credential".`);
  }
}

export async function connectionGetCommand(sourceId: string, options: OutputOptions): Promise<void> {
  requireAuth();

  const spinner = logger.spinner('Fetching connection...');
  const result = await api.getSourceConnection(sourceId);

  if (result.error) {
    spinner.fail('Failed to fetch connection');
    logger.error(result.error);
    return;
  }

  spinner.stop();

  const connection = result.data?.connection ?? null;

  if (options.json || options.xml || options.yaml) {
    console.log(formatOutput(connection, options.xml, options.yaml));
    return;
  }

  if (!connection) {
    logger.info(`Source ${sourceId} is not connected to a provider`);
    logger.dim(`Connect it with "${CMD} connect ${sourceId} --provider ${api.CONNECTION_PROVIDERS.join('|')}"`);
    return;
  }

  printConnection(sourceId, connection);
}

export async function connectionConnectCommand(
  sourceId: string,
  options: {
    provider?: string;
    events?: string;
    githubRepo?: string;
    githubOrg?: string;
    credentialStdin?: boolean;
    /** Hidden: registered only so a key given as a flag is refused without commander echoing it. */
    credential?: string;
  } & OutputOptions
): Promise<void> {
  requireAuth();

  if (options.credential !== undefined) {
    logger.error(KEY_FLAG_REFUSED);
    return;
  }

  // Everything the API would refuse is checked first: a refused connect still costs an attempt.
  const provider = options.provider?.trim().toLowerCase();
  if (!provider) {
    logger.error(`--provider is required (${api.CONNECTION_PROVIDERS.join(', ')})`);
    return;
  }
  if (!isConnectionProvider(provider)) {
    logger.error(`--provider must be one of ${api.CONNECTION_PROVIDERS.join(', ')}`);
    return;
  }

  const githubRepository = options.githubRepo?.trim();
  const githubOrganization = options.githubOrg?.trim();
  if (provider === 'github') {
    if (!githubRepository === !githubOrganization) {
      logger.error('GitHub needs exactly one of --github-repo owner/repo or --github-org <org>');
      return;
    }
    if (githubRepository !== undefined && (githubRepository.length > 140 || !GITHUB_REPO.test(githubRepository))) {
      logger.error('--github-repo must be owner/repo');
      return;
    }
    if (githubOrganization !== undefined && (githubOrganization.length > 39 || !GITHUB_ORG.test(githubOrganization))) {
      logger.error('--github-org must be an organization name (up to 39 characters)');
      return;
    }
  } else if (githubRepository !== undefined || githubOrganization !== undefined) {
    logger.error('--github-repo and --github-org only apply to --provider github');
    return;
  }

  const events = parseEvents(options.events);
  if (!events.ok) {
    logger.error(events.error);
    return;
  }

  const keys = PROVIDER_KEYS[provider];
  const stdinExample = `${CMD} connect ${sourceId} --provider ${provider}` +
    (githubRepository !== undefined ? ' --github-repo <owner/repo>' : githubOrganization !== undefined ? ' --github-org <org>' : '') +
    ' --credential-stdin < key.txt';
  const problem = keyInputProblem({ fromStdin: options.credentialStdin, stdinExample });
  if (problem) {
    logger.error(problem);
    return;
  }

  // Check before asking for the key, so it isn't typed for a connect the API is going to refuse.
  const existing = await currentConnection(sourceId);
  if (!existing.ok) {
    logger.error(existing.error);
    return;
  }
  if (existing.connection) {
    const c = existing.connection;
    if (c.status === 'pending') {
      logger.error(`A connect for source ${sourceId} is already in progress.`);
      logger.dim(`Check it in a minute with "${CMD} get ${sourceId}".`);
    } else {
      logger.error(`Source ${sourceId} is already connected to ${providerName(c.provider)}.`);
      logger.dim(`Replace its key with "${CMD} update ${sourceId} --replace-credential", or disconnect it first with "${CMD} disconnect ${sourceId}".`);
    }
    return;
  }

  const json = options.json || options.xml || options.yaml;
  let key: string;
  try {
    if (!options.credentialStdin && !json) {
      logger.dim(`Hookbase registers a ${keys.name} webhook for this source with a ${keys.key}.`);
      logger.dim(`The key needs ${keys.permissions}. It is stored encrypted and never shown again.`);
    }
    const read = await readProviderKey({
      fromStdin: options.credentialStdin,
      promptMessage: `${keys.name} ${keys.key}:`,
      stdinExample,
    });
    if (!read.ok) {
      logger.error(read.error);
      return;
    }
    key = read.key;
  } catch (error) {
    if (isPromptCancelled(error)) {
      logger.log('');
      logger.info('Cancelled');
      return;
    }
    throw error;
  }

  const spinner = logger.spinner(`Connecting to ${keys.name}...`);
  const result = await api.connectSource(sourceId, {
    provider,
    credential: key,
    ...(events.events ? { events: events.events } : {}),
    ...(githubRepository ? { githubRepository } : {}),
    ...(githubOrganization ? { githubOrganization } : {}),
  });

  if (result.error || !result.data) {
    spinner.fail(result.code === 'CONNECT_OUTCOME_UNKNOWN' ? 'Connect outcome unknown' : 'Failed to connect source');
    const { message, hints } = connectionErrorLines(result, { sourceId, action: 'connect', provider, key });
    logger.error(message);
    for (const hint of hints) logger.dim(hint);
    return;
  }

  spinner.succeed(`Connected to ${keys.name}`);

  if (json) {
    console.log(formatOutput(result.data, options.xml, options.yaml));
    return;
  }

  const c = result.data.connection;
  logger.log('');
  logger.box('Source Connected', [
    `Provider:    ${providerName(c.provider)}`,
    `Account:     ${c.accountLabel ?? '-'}`,
    `Environment: ${c.environment}`,
    `Key:         ${c.credentialHint}`,
    `Webhook:     ${c.remoteId ?? '-'}`,
    `Recovery:    ${c.reconcileEnabled ? 'on (runs on Pro and Business plans)' : 'off'}`,
  ].join('\n'));
  for (const warning of result.data.warnings ?? []) {
    logger.warn(warning);
  }
  logger.dim(`${keys.name} now issues this source's signing secret; the source rejects invalid signatures and drops duplicates.`);
  logger.dim(`See recovery with "${CMD} get ${sourceId}" and "${CMD} items ${sourceId}".`);
}

export async function connectionUpdateCommand(
  sourceId: string,
  options: {
    reconcile?: string;
    replaceCredential?: boolean;
    credentialStdin?: boolean;
    /** Hidden: see connectionConnectCommand. */
    credential?: string;
  } & OutputOptions
): Promise<void> {
  requireAuth();

  if (options.credential !== undefined) {
    logger.error(KEY_FLAG_REFUSED);
    return;
  }

  let reconcileEnabled: boolean | undefined;
  if (options.reconcile !== undefined) {
    const value = options.reconcile.trim().toLowerCase();
    if (value !== 'on' && value !== 'off') {
      logger.error('--reconcile must be on or off');
      return;
    }
    reconcileEnabled = value === 'on';
  }

  const replaceKey = !!options.replaceCredential || !!options.credentialStdin;
  if (!replaceKey && reconcileEnabled === undefined) {
    logger.error('No updates specified. Use --reconcile on|off, --replace-credential (masked prompt) or --credential-stdin');
    return;
  }

  let key: string | undefined;
  let provider: string | undefined;
  if (replaceKey) {
    const stdinExample = `${CMD} update ${sourceId} --credential-stdin < key.txt`;
    const problem = keyInputProblem({ fromStdin: options.credentialStdin, stdinExample });
    if (problem) {
      logger.error(problem);
      return;
    }

    // The provider names the key to ask for; and a source that isn't connected has no key to replace.
    const existing = await currentConnection(sourceId);
    if (!existing.ok) {
      logger.error(existing.error);
      return;
    }
    if (!existing.connection) {
      logger.error(`Source ${sourceId} is not connected, so it has no key to replace.`);
      logger.dim(`Connect it with "${CMD} connect ${sourceId} --provider ${api.CONNECTION_PROVIDERS.join('|')}".`);
      return;
    }
    provider = existing.connection.provider;
    const keys = isConnectionProvider(provider) ? PROVIDER_KEYS[provider] : undefined;

    try {
      if (!options.credentialStdin && !(options.json || options.xml || options.yaml) && keys) {
        logger.dim(`The new key must be for the same ${keys.name} account and environment (${existing.connection.environment}), with ${keys.permissions}.`);
      }
      const read = await readProviderKey({
        fromStdin: options.credentialStdin,
        promptMessage: keys ? `New ${keys.name} ${keys.key}:` : 'New provider API key:',
        stdinExample,
      });
      if (!read.ok) {
        logger.error(read.error);
        return;
      }
      key = read.key;
    } catch (error) {
      if (isPromptCancelled(error)) {
        logger.log('');
        logger.info('Cancelled');
        return;
      }
      throw error;
    }
  }

  const spinner = logger.spinner('Updating connection...');
  const result = await api.updateSourceConnection(sourceId, {
    ...(key !== undefined ? { credential: key } : {}),
    ...(reconcileEnabled !== undefined ? { reconcileEnabled } : {}),
  });

  if (result.error || !result.data) {
    spinner.fail('Failed to update connection');
    if (key !== undefined) {
      const { message, hints } = connectionErrorLines(result, { sourceId, action: 'update', provider, key });
      logger.error(message);
      for (const hint of hints) logger.dim(hint);
    } else {
      logger.error(result.error ?? 'Request failed');
    }
    return;
  }

  spinner.succeed('Connection updated');

  const c = result.data.connection;
  if (options.json || options.xml || options.yaml) {
    console.log(formatOutput(c, options.xml, options.yaml));
    return;
  }

  if (key !== undefined) logger.log(`Key:      ${c.credentialHint}`);
  logger.log(`Recovery: ${c.reconcileEnabled ? logger.green('on') : logger.dimText('off')}`);
  logger.log(`Status:   ${formatConnectionStatus(c.status)}`);
}

export async function connectionDisconnectCommand(
  sourceId: string,
  options: { yes?: boolean } & OutputOptions
): Promise<void> {
  requireAuth();

  try {
    if (!options.yes) {
      const confirmed = await confirm({
        message: `Disconnect source ${sourceId} from its provider? Hookbase deletes the webhook it registered and the stored key, ` +
          'and recovery stops. The source keeps its signing secret and settings.',
        default: false,
      });
      if (!confirmed) {
        logger.info('Cancelled');
        return;
      }
    }
  } catch (error) {
    if (isPromptCancelled(error)) {
      logger.log('');
      logger.info('Cancelled');
      return;
    }
    throw error;
  }

  const spinner = logger.spinner('Disconnecting source...');
  const result = await api.disconnectSource(sourceId);

  if (result.error || !result.data) {
    spinner.fail('Failed to disconnect source');
    logger.error(result.error ?? 'Request failed');
    if (result.code === 'CONNECTION_CONFLICT') {
      logger.dim('A connect that stopped part-way is released after 15 minutes.');
    }
    return;
  }

  spinner.succeed('Source disconnected');

  const data = result.data;
  if (options.json || options.xml || options.yaml) {
    console.log(formatOutput(data, options.xml, options.yaml));
    return;
  }

  if (data.remoteRemoved) {
    logger.success('The provider webhook was removed.');
  } else if (data.retrying) {
    logger.warn('The provider webhook could not be removed yet; Hookbase keeps retrying in the background.');
    if (data.message) logger.dim(data.message);
  } else {
    logger.warn(data.message ?? 'The provider webhook was not removed. Delete it in the provider\'s webhook settings.');
  }
  logger.dim('The source keeps its signing secret and settings.');
}

export async function connectionRunCommand(sourceId: string, options: OutputOptions): Promise<void> {
  requireAuth();

  const spinner = logger.spinner('Requesting a recovery run...');
  const result = await api.runSourceRecovery(sourceId);

  if (result.error || !result.data) {
    spinner.fail('Recovery not started');
    const refusal = result.status === 409 ? reconcileRefusalText(result.reason, sourceId) : undefined;
    logger.error(refusal ?? result.error ?? 'Request failed');
    return;
  }

  spinner.succeed('Recovery queued');

  if (options.json || options.xml || options.yaml) {
    console.log(formatOutput(result.data, options.xml, options.yaml));
    return;
  }

  logger.dim(`A run starts within the next minute. See its result with "${CMD} get ${sourceId}".`);
}

export async function connectionItemsCommand(
  sourceId: string,
  options: { status?: string; limit?: string } & OutputOptions
): Promise<void> {
  requireAuth();

  if (options.status !== undefined && !(api.RECOVERY_ITEM_STATUSES as readonly string[]).includes(options.status)) {
    logger.error(`--status must be one of ${api.RECOVERY_ITEM_STATUSES.join(', ')}`);
    return;
  }
  let limit: number | undefined;
  if (options.limit !== undefined) {
    limit = Number(options.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      logger.error('--limit must be a whole number from 1 to 100');
      return;
    }
  }

  const spinner = logger.spinner('Fetching recovery items...');
  const result = await api.listSourceRecoveryItems(sourceId, { status: options.status, limit });

  if (result.error) {
    spinner.fail('Failed to fetch recovery items');
    logger.error(result.error);
    return;
  }

  spinner.stop();

  const items = result.data?.items || [];

  if (options.json || options.xml || options.yaml) {
    console.log(formatOutput(items, options.xml, options.yaml));
    return;
  }

  if (items.length === 0) {
    logger.info('No recovery items found');
    logger.dim('Recovery lists the events the provider failed to deliver; items are kept for 35 days after their last change.');
    return;
  }

  logger.table(
    ['Provider Event', 'Method', 'Status', 'Attempts', 'First Seen', 'Recovered', 'Event'],
    items.map((i) => [
      i.providerEventId,
      i.method,
      i.status === 'recovered' ? logger.green('recovered') : i.status === 'gave_up' ? logger.red('gave up') : logger.yellow(i.status),
      String(i.attempts ?? 0),
      formatDate(i.firstSeenAt),
      formatDate(i.recoveredAt),
      i.eventId ?? '-',
    ])
  );

  logger.log('');
  logger.dim(`Showing ${items.length} item(s), newest first (--limit, max 100)`);
}
