import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Readable } from 'node:stream';

// `inbound sources connection ...` with the API module and prompts mocked. Every output channel is
// captured (logger, console, stdout/stderr, spinner texts) so the key-leak checks see all of it.

const KEY = 'rk_live_FAKE-qz7Xv-Wq4mJ-9dLr-T2c8';

const api = {
  getSourceConnection: vi.fn(),
  connectSource: vi.fn(),
  updateSourceConnection: vi.fn(),
  disconnectSource: vi.fn(),
  runSourceRecovery: vi.fn(),
  listSourceRecoveryItems: vi.fn(),
};
vi.mock('../lib/api.js', () => ({
  ...api,
  CONNECTION_PROVIDERS: ['stripe', 'github', 'paddle'],
  RECOVERY_ITEM_STATUSES: ['pending', 'recovered', 'gave_up'],
}));

const prompts = { confirm: vi.fn(), password: vi.fn() };
vi.mock('@inquirer/prompts', () => prompts);

vi.mock('../lib/requireAuth.js', () => ({ requireAuth: () => {} }));

const out: string[] = [];
const spinner = {
  succeed: vi.fn((m?: string) => { out.push(`[succeed] ${m ?? ''}`); }),
  fail: vi.fn((m?: string) => { out.push(`[fail] ${m ?? ''}`); }),
  stop: vi.fn(),
};
vi.mock('../lib/logger.js', () => {
  const rec = (m: string) => { out.push(m); };
  const id = (m: string) => m;
  return {
    success: rec, error: rec, warn: rec, info: rec, log: rec, dim: rec,
    bold: id, green: id, red: id, yellow: id, blue: id, cyan: id, dimText: id,
    spinner: (m: string) => { out.push(`[spinner] ${m}`); return spinner; },
    table: (headers: string[], rows: string[][]) => { out.push(headers.join(' | ')); for (const r of rows) out.push(r.join(' | ')); },
    box: (title: string, content: string) => { out.push(`[${title}]\n${content}`); },
  };
});

const cmd = await import('./source-connection.js');

const spies: Array<{ mockRestore: () => void }> = [];

/** Everything the command printed, through any channel. */
function everything(): string {
  const consoleLines = [console.log, console.error, console.warn]
    .flatMap((fn) => (fn as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) => c.map(String).join(' ')));
  const writes = [process.stdout.write, process.stderr.write]
    .flatMap((fn) => (fn as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) => String(c[0])));
  const promptConfigs = [...prompts.password.mock.calls, ...prompts.confirm.mock.calls].map((c) => JSON.stringify(c[0]));
  return [...out, ...consoleLines, ...writes, ...promptConfigs].join('\n');
}
const text = () => out.join('\n');
const printed = () => (console.log as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) => String(c[0])).join('\n');

/** Replace process.stdin for one test: a terminal, or a pipe carrying `data`. */
function setStdin(tty: boolean, data?: string) {
  const stream = Object.assign(Readable.from(data !== undefined ? [data] : []), { isTTY: tty });
  spies.push(vi.spyOn(process, 'stdin', 'get').mockReturnValue(stream as unknown as typeof process.stdin));
}

const connection = {
  id: 'c1', provider: 'stripe', environment: 'live', status: 'active', credentialHint: 'rk_live_…KEY1',
  credentialExpiresAt: null, accountLabel: 'Stripe (live mode)', remoteId: 'we_123', events: ['*'],
  priorSourceSettings: null, githubTarget: null, reconcileEnabled: true, running: false,
  nextRunAt: '2026-11-28T00:15:00Z', lastRunAt: '2026-11-28T00:00:00Z',
  lastRun: { startedAt: '2026-11-28T00:00:00Z', finishedAt: '2026-11-28T00:00:05Z', found: 3, alreadyReceived: 1, recovered: 2, requested: 0, gaveUp: 0, behind: false, stoppedReason: 'caught_up' },
  lastError: null, consecutiveFailures: 0, recoveredTotal: 2, createdAt: '2026-11-27T00:00:00Z', updatedAt: '2026-11-28T00:00:00Z',
};

beforeEach(() => {
  out.length = 0;
  for (const fn of [...Object.values(api), ...Object.values(prompts), spinner.succeed, spinner.fail, spinner.stop]) fn.mockReset();
  spies.push(
    vi.spyOn(console, 'log').mockImplementation(() => {}),
    vi.spyOn(console, 'error').mockImplementation(() => {}),
    vi.spyOn(console, 'warn').mockImplementation(() => {}),
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true),
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true),
  );
  api.getSourceConnection.mockResolvedValue({ status: 200, data: { connection: null } });
});

afterEach(() => {
  // The key never reaches any output channel, in any test.
  const all = everything();
  while (spies.length) spies.pop()!.mockRestore();
  expect(all).not.toContain(KEY);
});

describe('connection get', () => {
  it('shows the connection, with the key hint only', async () => {
    api.getSourceConnection.mockResolvedValue({ status: 200, data: { connection } });
    await cmd.connectionGetCommand('pay', {});
    expect(api.getSourceConnection).toHaveBeenCalledWith('pay');
    expect(text()).toContain('Stripe (live mode)');
    expect(text()).toContain('rk_live_…KEY1');
    expect(text()).toContain('found 3, recovered 2');
  });

  it('says when the source is not connected', async () => {
    await cmd.connectionGetCommand('pay', {});
    expect(text()).toContain('not connected');
    expect(text()).toContain('connection connect pay');
  });

  it('--json prints the connection, or null', async () => {
    api.getSourceConnection.mockResolvedValueOnce({ status: 200, data: { connection } });
    await cmd.connectionGetCommand('pay', { json: true });
    expect(JSON.parse(printed())).toEqual(connection);
    (console.log as unknown as { mockClear: () => void }).mockClear();
    await cmd.connectionGetCommand('pay', { json: true });
    expect(JSON.parse(printed())).toBeNull();
  });
});

describe('connection connect', () => {
  const ok = { status: 201, data: { connection, warnings: ['Another webhook already delivers to this source.'] } };

  it('asks for the key at a masked prompt on a terminal', async () => {
    setStdin(true);
    prompts.password.mockResolvedValueOnce(KEY);
    api.connectSource.mockResolvedValue(ok);
    await cmd.connectionConnectCommand('pay', { provider: 'stripe' });
    expect(prompts.password).toHaveBeenCalledTimes(1);
    expect(prompts.password.mock.calls[0][0]).toMatchObject({ mask: '*' });
    expect(api.connectSource).toHaveBeenCalledWith('pay', { provider: 'stripe', credential: KEY });
    expect(text()).toContain('rk_live_…KEY1');
    expect(text()).toContain('Another webhook already delivers');
  });

  it('--json prints the connection and warnings', async () => {
    setStdin(true);
    prompts.password.mockResolvedValueOnce(KEY);
    api.connectSource.mockResolvedValue(ok);
    await cmd.connectionConnectCommand('pay', { provider: 'stripe', json: true });
    expect(JSON.parse(printed())).toEqual(ok.data);
  });

  it('--credential-stdin reads the key from a pipe', async () => {
    setStdin(false, `${KEY}\n`);
    api.connectSource.mockResolvedValue(ok);
    await cmd.connectionConnectCommand('pay', { provider: 'stripe', credentialStdin: true });
    expect(prompts.password).not.toHaveBeenCalled();
    expect(api.connectSource).toHaveBeenCalledWith('pay', { provider: 'stripe', credential: KEY });
  });

  it('--credential-stdin refuses a terminal', async () => {
    setStdin(true);
    await cmd.connectionConnectCommand('pay', { provider: 'stripe', credentialStdin: true });
    expect(text()).toContain('stdin is a terminal');
    expect(api.getSourceConnection).not.toHaveBeenCalled();
    expect(api.connectSource).not.toHaveBeenCalled();
  });

  it('errors without a terminal or --credential-stdin, before any request', async () => {
    setStdin(false, `${KEY}\n`);
    await cmd.connectionConnectCommand('pay', { provider: 'stripe' });
    expect(text()).toContain('--credential-stdin');
    expect(text()).toContain('connect pay --provider stripe --credential-stdin < key.txt');
    expect(prompts.password).not.toHaveBeenCalled();
    expect(api.getSourceConnection).not.toHaveBeenCalled();
    expect(api.connectSource).not.toHaveBeenCalled();
  });

  it('refuses a key given as --credential without printing or sending it', async () => {
    setStdin(true);
    await cmd.connectionConnectCommand('pay', { provider: 'stripe', credential: KEY });
    expect(text()).toContain('not accepted as a flag value');
    expect(api.getSourceConnection).not.toHaveBeenCalled();
    expect(api.connectSource).not.toHaveBeenCalled();
  });

  it.each([
    [{}, '--provider is required'],
    [{ provider: 'shopify' }, '--provider must be one of'],
    [{ provider: 'github' }, 'exactly one of --github-repo'],
    [{ provider: 'github', githubRepo: 'o/r', githubOrg: 'o' }, 'exactly one of --github-repo'],
    [{ provider: 'github', githubRepo: 'no-slash' }, '--github-repo must be owner/repo'],
    [{ provider: 'stripe', githubOrg: 'acme' }, 'only apply to --provider github'],
    [{ provider: 'stripe', events: 'invoice.paid,Not An Event' }, '--events entry 2 is not an event name'],
    [{ provider: 'stripe', events: '*,invoice.paid' }, 'give it alone'],
  ])('checks %j before asking for the key', async (options, message) => {
    setStdin(true);
    await cmd.connectionConnectCommand('pay', options);
    expect(text()).toContain(message);
    expect(text()).not.toContain('Not An Event');
    expect(prompts.password).not.toHaveBeenCalled();
    expect(api.connectSource).not.toHaveBeenCalled();
  });

  it('sends the GitHub target and events', async () => {
    setStdin(false, KEY);
    api.connectSource.mockResolvedValue(ok);
    await cmd.connectionConnectCommand('gh', { provider: 'GitHub', githubRepo: ' acme/api ', events: 'push, pull_request', credentialStdin: true });
    expect(api.connectSource).toHaveBeenCalledWith('gh', {
      provider: 'github', credential: KEY, events: ['push', 'pull_request'], githubRepository: 'acme/api',
    });
  });

  it('does not ask for a key when the source is already connected', async () => {
    setStdin(true);
    api.getSourceConnection.mockResolvedValue({ status: 200, data: { connection } });
    await cmd.connectionConnectCommand('pay', { provider: 'stripe' });
    expect(text()).toContain('already connected to Stripe');
    expect(prompts.password).not.toHaveBeenCalled();
    expect(api.connectSource).not.toHaveBeenCalled();
  });

  it('reports a cancelled prompt', async () => {
    setStdin(true);
    prompts.password.mockRejectedValueOnce(Object.assign(new Error('User force closed the prompt'), { name: 'ExitPromptError' }));
    await cmd.connectionConnectCommand('pay', { provider: 'stripe' });
    expect(text()).toContain('Cancelled');
    expect(api.connectSource).not.toHaveBeenCalled();
  });

  it('503 CONNECT_OUTCOME_UNKNOWN: says the outcome is unknown and to check, without retrying', async () => {
    setStdin(false, KEY);
    api.connectSource.mockResolvedValue({ status: 503, code: 'CONNECT_OUTCOME_UNKNOWN', error: 'Could not confirm the connect finished.' });
    await cmd.connectionConnectCommand('pay', { provider: 'stripe', credentialStdin: true });
    expect(api.connectSource).toHaveBeenCalledTimes(1);
    expect(text()).toContain('outcome is unknown');
    expect(text()).toContain('hookbase inbound sources connection get pay');
  });

  it('429 RATE_LIMITED: shows retryAfter and the hourly limit', async () => {
    setStdin(false, KEY);
    api.connectSource.mockResolvedValue({ status: 429, code: 'RATE_LIMITED', retryAfter: 2220, error: 'Too many connect attempts (10 an hour per organization). Try again in 37 minutes.' });
    await cmd.connectionConnectCommand('pay', { provider: 'stripe', credentialStdin: true });
    expect(text()).toContain('2220s');
    expect(text()).toContain('about 37 minutes');
    expect(text()).toContain('10 attempts an hour');
  });

  it('a network failure says the connect may have gone through', async () => {
    setStdin(false, KEY);
    api.connectSource.mockResolvedValue({ status: 0, error: 'fetch failed' });
    await cmd.connectionConnectCommand('pay', { provider: 'stripe', credentialStdin: true });
    expect(api.connectSource).toHaveBeenCalledTimes(1);
    expect(text()).toContain('may have reached Hookbase');
  });

  it('never prints the key from an error that contains it', async () => {
    setStdin(false, KEY);
    api.connectSource.mockResolvedValue({ status: 400, code: 'INVALID_CREDENTIAL', error: `That is not a restricted key: ${KEY}` });
    await cmd.connectionConnectCommand('pay', { provider: 'stripe', credentialStdin: true });
    expect(text()).toContain('[redacted]');
    expect(text()).toContain('Webhook Endpoints: Write');
  });
});

describe('connection update', () => {
  it('--reconcile off needs no key', async () => {
    api.updateSourceConnection.mockResolvedValue({ status: 200, data: { connection: { ...connection, reconcileEnabled: false } } });
    await cmd.connectionUpdateCommand('pay', { reconcile: 'off' });
    expect(api.updateSourceConnection).toHaveBeenCalledWith('pay', { reconcileEnabled: false });
    expect(api.getSourceConnection).not.toHaveBeenCalled();
    expect(prompts.password).not.toHaveBeenCalled();
    expect(text()).toContain('Recovery: off');
  });

  it('--replace-credential asks at a masked prompt', async () => {
    setStdin(true);
    api.getSourceConnection.mockResolvedValue({ status: 200, data: { connection } });
    prompts.password.mockResolvedValueOnce(KEY);
    api.updateSourceConnection.mockResolvedValue({ status: 200, data: { connection } });
    await cmd.connectionUpdateCommand('pay', { replaceCredential: true });
    expect(prompts.password.mock.calls[0][0]).toMatchObject({ mask: '*', message: expect.stringContaining('Stripe') });
    expect(api.updateSourceConnection).toHaveBeenCalledWith('pay', { credential: KEY });
    expect(text()).toContain('rk_live_…KEY1');
  });

  it('--credential-stdin with --reconcile on sends both', async () => {
    setStdin(false, `${KEY}\n`);
    api.getSourceConnection.mockResolvedValue({ status: 200, data: { connection } });
    api.updateSourceConnection.mockResolvedValue({ status: 200, data: { connection } });
    await cmd.connectionUpdateCommand('pay', { credentialStdin: true, reconcile: 'on', json: true });
    expect(api.updateSourceConnection).toHaveBeenCalledWith('pay', { credential: KEY, reconcileEnabled: true });
    expect(JSON.parse(printed())).toEqual(connection);
  });

  it('--replace-credential without a terminal errors before any request', async () => {
    setStdin(false, KEY);
    await cmd.connectionUpdateCommand('pay', { replaceCredential: true });
    expect(text()).toContain('--credential-stdin');
    expect(api.getSourceConnection).not.toHaveBeenCalled();
    expect(api.updateSourceConnection).not.toHaveBeenCalled();
  });

  it('refuses a key given as --credential', async () => {
    await cmd.connectionUpdateCommand('pay', { credential: KEY });
    expect(text()).toContain('not accepted as a flag value');
    expect(api.updateSourceConnection).not.toHaveBeenCalled();
  });

  it.each([
    [{}, 'No updates specified'],
    [{ reconcile: 'maybe' }, '--reconcile must be on or off'],
  ])('rejects %j', async (options, message) => {
    await cmd.connectionUpdateCommand('pay', options);
    expect(text()).toContain(message);
    expect(text()).not.toContain('maybe');
    expect(api.updateSourceConnection).not.toHaveBeenCalled();
  });

  it('does not ask for a key for a source that is not connected', async () => {
    setStdin(true);
    await cmd.connectionUpdateCommand('pay', { replaceCredential: true });
    expect(text()).toContain('not connected');
    expect(prompts.password).not.toHaveBeenCalled();
    expect(api.updateSourceConnection).not.toHaveBeenCalled();
  });

  it('never prints the key from an error that contains it', async () => {
    setStdin(false, KEY);
    api.getSourceConnection.mockResolvedValue({ status: 200, data: { connection } });
    api.updateSourceConnection.mockResolvedValue({ status: 422, code: 'PROVIDER_CREDENTIAL_INVALID', error: `Stripe refused ${KEY}` });
    await cmd.connectionUpdateCommand('pay', { credentialStdin: true });
    expect(text()).toContain('[redacted]');
  });
});

describe('connection disconnect', () => {
  const removed = { status: 200, data: { success: true, remoteRemoved: true, retrying: false, message: null } };

  it('asks first and honours a no', async () => {
    prompts.confirm.mockResolvedValueOnce(false);
    await cmd.connectionDisconnectCommand('pay', {});
    expect(prompts.confirm).toHaveBeenCalledTimes(1);
    expect(api.disconnectSource).not.toHaveBeenCalled();
    expect(text()).toContain('Cancelled');
  });

  it('disconnects after a yes and says the webhook was removed', async () => {
    prompts.confirm.mockResolvedValueOnce(true);
    api.disconnectSource.mockResolvedValue(removed);
    await cmd.connectionDisconnectCommand('pay', {});
    expect(api.disconnectSource).toHaveBeenCalledWith('pay');
    expect(text()).toContain('webhook was removed');
  });

  it('--yes skips the prompt; says when the removal is being retried', async () => {
    api.disconnectSource.mockResolvedValue({ status: 200, data: { success: true, remoteRemoved: false, retrying: true, message: null } });
    await cmd.connectionDisconnectCommand('pay', { yes: true });
    expect(prompts.confirm).not.toHaveBeenCalled();
    expect(text()).toContain('keeps retrying');
  });

  it('shows the API message when the webhook must be deleted at the provider', async () => {
    api.disconnectSource.mockResolvedValue({ status: 200, data: { success: true, remoteRemoved: false, retrying: false, message: 'Delete the webhook in Stripe.' } });
    await cmd.connectionDisconnectCommand('pay', { yes: true });
    expect(text()).toContain('Delete the webhook in Stripe.');
  });

  it('--json prints the result', async () => {
    api.disconnectSource.mockResolvedValue(removed);
    await cmd.connectionDisconnectCommand('pay', { yes: true, json: true });
    expect(JSON.parse(printed())).toEqual(removed.data);
  });
});

describe('connection run', () => {
  it('queues a run', async () => {
    api.runSourceRecovery.mockResolvedValue({ status: 202, data: { queued: true } });
    await cmd.connectionRunCommand('pay', {});
    expect(api.runSourceRecovery).toHaveBeenCalledWith('pay');
    expect(text()).toContain('Recovery queued');
  });

  it.each([
    ['too_soon', 'in the last 5 minutes'],
    ['credential_invalid', 'connection update pay --replace-credential'],
    ['disabled', 'update pay --reconcile on'],
    ['running', 'in progress now'],
    ['pending', 'connect for this source is still in progress'],
  ])('409 reason %s reads as text', async (reason, message) => {
    api.runSourceRecovery.mockResolvedValue({ status: 409, code: 'RECONCILE_REFUSED', reason, error: 'refused' });
    await cmd.connectionRunCommand('pay', {});
    expect(text()).toContain(message);
  });

  it('falls back to the API message for an unknown reason', async () => {
    api.runSourceRecovery.mockResolvedValue({ status: 409, code: 'RECONCILE_REFUSED', reason: 'new_reason', error: 'Something new.' });
    await cmd.connectionRunCommand('pay', {});
    expect(text()).toContain('Something new.');
  });
});

describe('connection items', () => {
  const item = {
    providerEventId: 'evt_1', method: 'self_ingest', status: 'recovered', attempts: 1, providerRef: null,
    eventId: 'e1', firstSeenAt: '2026-11-28T00:00:00Z', lastAttemptAt: null, recoveredAt: '2026-11-28T00:01:00Z',
  };

  it('passes --status and --limit and prints a table', async () => {
    api.listSourceRecoveryItems.mockResolvedValue({ status: 200, data: { items: [item] } });
    await cmd.connectionItemsCommand('pay', { status: 'recovered', limit: '10' });
    expect(api.listSourceRecoveryItems).toHaveBeenCalledWith('pay', { status: 'recovered', limit: 10 });
    expect(text()).toContain('Provider Event');
    expect(text()).toContain('evt_1 | self_ingest | recovered');
  });

  it('--json prints the items', async () => {
    api.listSourceRecoveryItems.mockResolvedValue({ status: 200, data: { items: [item] } });
    await cmd.connectionItemsCommand('pay', { json: true });
    expect(api.listSourceRecoveryItems).toHaveBeenCalledWith('pay', { status: undefined, limit: undefined });
    expect(JSON.parse(printed())).toEqual([item]);
  });

  it.each([
    [{ status: 'done' }, '--status must be one of'],
    [{ limit: '0' }, '--limit must be a whole number from 1 to 100'],
    [{ limit: '101' }, '--limit must be a whole number from 1 to 100'],
    [{ limit: 'ten' }, '--limit must be a whole number from 1 to 100'],
  ])('rejects %j', async (options, message) => {
    await cmd.connectionItemsCommand('pay', options);
    expect(text()).toContain(message);
    expect(api.listSourceRecoveryItems).not.toHaveBeenCalled();
  });
});

describe('a key typed into an option', () => {
  // Through the real command tree: commander's own "unknown option" error must not print the key.
  async function parse(...args: string[]) {
    const { Command } = await import('commander');
    const { registerSourcesCommands } = await import('./groups/inbound.js');
    const program = new Command().exitOverride().configureOutput({
      writeOut: (s) => { out.push(s); },
      writeErr: (s) => { out.push(s); },
    });
    registerSourcesCommands(program);
    await expect(program.parseAsync(['sources', 'connection', ...args], { from: 'user' })).rejects.toThrow();
  }

  it.each([
    [['connect', 'pay', '--provider', 'stripe', `--credential-stdin=${KEY}`], "unknown option '--credential-stdin=…'"],
    [['connect', 'pay', '--provider', 'stripe', `--key=${KEY}`], "unknown option '--key=…'"],
    [['connect', 'pay', '--provider', 'stripe', `-k${KEY}`], "unknown option '-k…'"],
    [['update', 'pay', `--replace-credential=${KEY}`], "unknown option '--replace-credential=…'"],
  ])('%j: the error names the flag only', async (args, message) => {
    await parse(...args);
    expect(text()).toContain(message);
    expect(api.connectSource).not.toHaveBeenCalled();
    expect(api.updateSourceConnection).not.toHaveBeenCalled();
  });
});
