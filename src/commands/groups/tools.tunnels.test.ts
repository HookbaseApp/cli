import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Command, CommanderError } from 'commander';

const mocks = vi.hoisted(() => ({
  tunnelsListCommand: vi.fn(),
  tunnelsCreateCommand: vi.fn(),
  tunnelsConnectCommand: vi.fn(),
  tunnelsStartCommand: vi.fn(),
  tunnelsDisconnectCommand: vi.fn(),
  tunnelsDeleteCommand: vi.fn(),
  tunnelsStatusCommand: vi.fn(),
  tunnelsGetCommand: vi.fn(),
  tunnelsProxyCommand: vi.fn(),
  tunnelMonitorCommand: vi.fn(),
}));

vi.mock('../tunnels.js', () => ({
  tunnelsListCommand: mocks.tunnelsListCommand,
  tunnelsCreateCommand: mocks.tunnelsCreateCommand,
  tunnelsConnectCommand: mocks.tunnelsConnectCommand,
  tunnelsStartCommand: mocks.tunnelsStartCommand,
  tunnelsDisconnectCommand: mocks.tunnelsDisconnectCommand,
  tunnelsDeleteCommand: mocks.tunnelsDeleteCommand,
  tunnelsStatusCommand: mocks.tunnelsStatusCommand,
  tunnelsGetCommand: mocks.tunnelsGetCommand,
  tunnelsProxyCommand: mocks.tunnelsProxyCommand,
}));
vi.mock('../dashboard.js', () => ({ tunnelMonitorCommand: mocks.tunnelMonitorCommand }));

import { registerTunnelsCommands, registerToolsGroup, addTunnelStartOptions } from './tools.js';

/** A program wired like src/index.ts: positional options, hidden `tunnels` + `tunnel` alias, `listen`, `tools`. */
function buildProgram() {
  const out: string[] = [];
  const err: string[] = [];
  const program = new Command('hookbase')
    .enablePositionalOptions()
    .exitOverride()
    .configureOutput({ writeOut: (s) => out.push(s), writeErr: (s) => err.push(s) });
  registerToolsGroup(program);
  addTunnelStartOptions(program.command('listen <port>')).action(mocks.tunnelsStartCommand);
  registerTunnelsCommands(program).alias('tunnel');
  return { program, out, err };
}

async function run(...args: string[]) {
  const ctx = buildProgram();
  let error: CommanderError | undefined;
  try {
    await ctx.program.parseAsync(['node', 'hookbase', ...args]);
  } catch (e) {
    if (!(e instanceof CommanderError)) throw e;
    error = e;
  }
  return { ...ctx, error, stdout: ctx.out.join(''), stderr: ctx.err.join('') };
}

/** [port, options] of the single tunnelsStartCommand call. */
async function startCallOf(...args: string[]) {
  mocks.tunnelsStartCommand.mockClear();
  const res = await run(...args);
  expect(res.error).toBeUndefined();
  expect(mocks.tunnelsStartCommand).toHaveBeenCalledTimes(1);
  const [port, options] = mocks.tunnelsStartCommand.mock.calls[0];
  return [port, { ...options }];
}

const ALL_LISTEN_FLAGS = [
  '-n', 'my-tunnel',
  '-s', 'my-sub',
  '--filter-source', 'stripe',
  '--filter-source', 'github',
  '--filter-event', 'payment.*',
  '--filter-expr', 'payload.amount > 10',
  '--filter-skip-status', '202',
  '--json',
];

beforeEach(() => {
  vi.clearAllMocks();
});

describe('tunnels <port> shorthand', () => {
  it('dispatches "tunnel <port>" to listen with the same port and options', async () => {
    const viaListen = await startCallOf('listen', '3000', ...ALL_LISTEN_FLAGS);
    expect(viaListen).toEqual(['3000', {
      name: 'my-tunnel',
      subdomain: 'my-sub',
      filterSource: ['stripe', 'github'],
      filterEvent: ['payment.*'],
      filterExpr: 'payload.amount > 10',
      filterSkipStatus: '202',
      json: true,
    }]);

    expect(await startCallOf('tunnel', '3000', ...ALL_LISTEN_FLAGS)).toEqual(viaListen);
    expect(await startCallOf('tunnels', '3000', ...ALL_LISTEN_FLAGS)).toEqual(viaListen);
    expect(await startCallOf('tunnel', ...ALL_LISTEN_FLAGS, '3000')).toEqual(viaListen);
    expect(await startCallOf('tools', 'tunnels', '3000', ...ALL_LISTEN_FLAGS)).toEqual(viaListen);
  });

  it('applies the same defaults as listen', async () => {
    const viaListen = await startCallOf('listen', '3000');
    expect(viaListen).toEqual(['3000', { filterSource: [], filterEvent: [], filterSkipStatus: '204' }]);
    expect(await startCallOf('tunnel', '3000')).toEqual(viaListen);
  });

  it('accepts the port as --port', async () => {
    const viaListen = await startCallOf('listen', '8080', ...ALL_LISTEN_FLAGS);
    expect(await startCallOf('tunnel', '--port', '8080', ...ALL_LISTEN_FLAGS)).toEqual(viaListen);
    expect(await startCallOf('tunnel', ...ALL_LISTEN_FLAGS, '--port=8080')).toEqual(viaListen);
    expect(await startCallOf('tunnels', '--port', '8080', ...ALL_LISTEN_FLAGS)).toEqual(viaListen);
  });

  it('refuses a port given both ways', async () => {
    const res = await run('tunnel', '3000', '--port', '4000');
    expect(res.error?.code).toBe('hookbase.tunnelPort');
    expect(res.stderr).toContain('give the port once');
    expect(mocks.tunnelsStartCommand).not.toHaveBeenCalled();
  });

  it('gives a clear error for a bare argument that is neither a port nor a subcommand', async () => {
    const res = await run('tunnel', 'lst');
    expect(res.error?.code).toBe('hookbase.tunnelPort');
    expect(res.error?.exitCode).toBe(1);
    expect(res.stderr).toContain('"lst" is neither a port number nor a tunnels command');
    expect(res.stderr).toContain('list, create, connect, start, get, status, disconnect, delete, proxy, monitor');
    expect(mocks.tunnelsStartCommand).not.toHaveBeenCalled();
  });

  it.each([['0'], ['65536'], ['99999999'], ['3000.5'], ['-1']])('rejects the out-of-range or malformed port %s', async (bad) => {
    const res = await run('tunnel', '--port', bad);
    expect(res.error?.code).toBe('hookbase.tunnelPort');
    expect(res.stderr).toContain(`invalid port "${bad}"`);
    expect(mocks.tunnelsStartCommand).not.toHaveBeenCalled();
  });

  it('rejects an out-of-range bare port', async () => {
    const res = await run('tunnel', '70000');
    expect(res.stderr).toContain('invalid port "70000"');
    expect(mocks.tunnelsStartCommand).not.toHaveBeenCalled();
  });

  it('shows the group help with no port and no subcommand', async () => {
    for (const args of [['tunnel'], ['tunnels'], ['tunnel', '--json']]) {
      const res = await run(...args);
      expect(res.error?.code).toBe('commander.help');
      expect(res.stderr).toContain('Usage: hookbase tunnels|tunnel [port] [options] | <command> [options]');
      expect(res.stderr).toContain('list|ls');
    }
    expect(mocks.tunnelsStartCommand).not.toHaveBeenCalled();
  });

  it('documents the shorthand in --help', async () => {
    const res = await run('tunnel', '--help');
    expect(res.error?.code).toBe('commander.helpDisplayed');
    expect(res.stdout).toContain('--port <port>');
    expect(res.stdout).toMatch(/shorthand for\s+"hookbase listen <port>"/);
    expect(res.stdout).toMatch(/help \[command\]\s+display help for command/);
    expect(res.stdout).toContain('--filter-skip-status <code>');
  });
});

describe('tunnels subcommands still dispatch', () => {
  const first = (fn: ReturnType<typeof vi.fn>) => {
    expect(fn).toHaveBeenCalledTimes(1);
    return fn.mock.calls[0];
  };

  it.each(['tunnel', 'tunnels'])('list / ls via "%s"', async (group) => {
    for (const sub of ['list', 'ls']) {
      mocks.tunnelsListCommand.mockClear();
      await run(group, sub, '--json');
      expect(first(mocks.tunnelsListCommand)[0]).toEqual({ json: true });
    }
    expect(mocks.tunnelsStartCommand).not.toHaveBeenCalled();
  });

  it('create keeps its own -n/-s (not swallowed by the group options)', async () => {
    await run('tunnel', 'create', '-n', 'foo', '-s', 'bar', '-y');
    expect(first(mocks.tunnelsCreateCommand)[0]).toEqual({ name: 'foo', subdomain: 'bar', yes: true });
    expect(mocks.tunnelsStartCommand).not.toHaveBeenCalled();
  });

  it('start / s receive the port and their options from the start subcommand', async () => {
    for (const sub of ['start', 's']) {
      mocks.tunnelsStartCommand.mockClear();
      await run('tunnel', sub, '3000', '-n', 'x', '--filter-event', 'a.*');
      const [port, options, cmd] = first(mocks.tunnelsStartCommand);
      expect(port).toBe('3000');
      expect(options).toEqual({ name: 'x', filterSource: [], filterEvent: ['a.*'], filterSkipStatus: '204' });
      expect((cmd as Command).name()).toBe('start');
    }
  });

  it('connect / monitor take a tunnel id and a port', async () => {
    await run('tunnel', 'connect', 'tun_1', '3000');
    expect(first(mocks.tunnelsConnectCommand).slice(0, 2)).toEqual(['tun_1', '3000']);
    await run('tunnel', 'monitor', 'tun_1', '3000');
    expect(first(mocks.tunnelMonitorCommand).slice(0, 2)).toEqual(['tun_1', '3000']);
  });

  it('get/show, status, disconnect, delete/rm, proxy', async () => {
    for (const sub of ['get', 'show']) {
      mocks.tunnelsGetCommand.mockClear();
      await run('tunnel', sub, 'tun_1');
      expect(first(mocks.tunnelsGetCommand)[0]).toBe('tun_1');
    }
    await run('tunnel', 'status', 'tun_1');
    expect(first(mocks.tunnelsStatusCommand)[0]).toBe('tun_1');
    await run('tunnel', 'disconnect', 'tun_1', '-y');
    expect(first(mocks.tunnelsDisconnectCommand).slice(0, 2)).toEqual(['tun_1', { yes: true }]);
    for (const sub of ['delete', 'rm']) {
      mocks.tunnelsDeleteCommand.mockClear();
      await run('tunnel', sub, 'tun_1', '-y');
      expect(first(mocks.tunnelsDeleteCommand).slice(0, 2)).toEqual(['tun_1', { yes: true }]);
    }
    await run('tunnel', 'proxy', '3000', '--hosts', 'api.example.com');
    expect(first(mocks.tunnelsProxyCommand).slice(0, 2)).toEqual(['3000', { hosts: 'api.example.com' }]);
    expect(mocks.tunnelsStartCommand).not.toHaveBeenCalled();
  });

  it('a subcommand missing its argument still errors as before instead of falling back to the shorthand', async () => {
    const res = await run('tunnel', 'connect', 'tun_1');
    expect(res.error?.code).toBe('commander.missingArgument');
    expect(mocks.tunnelsConnectCommand).not.toHaveBeenCalled();
    expect(mocks.tunnelsStartCommand).not.toHaveBeenCalled();
  });

  it('"tunnel help <sub>" still shows the subcommand help', async () => {
    const res = await run('tunnel', 'help', 'start');
    expect(res.stdout).toContain('Usage: hookbase tunnels start|s [options] <port>');
    const groupHelp = await run('tunnel', 'help');
    expect(groupHelp.stdout).toContain('Usage: hookbase tunnels|tunnel [port] [options] | <command> [options]');
    expect(mocks.tunnelsStartCommand).not.toHaveBeenCalled();
  });
});
