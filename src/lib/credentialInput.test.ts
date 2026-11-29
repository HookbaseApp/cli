import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Readable } from 'node:stream';

// Reading a provider key: masked prompt on a terminal, stdin with --credential-stdin, never echoed.

const prompts = { password: vi.fn() };
vi.mock('@inquirer/prompts', () => prompts);

const { readProviderKey, readKeyFromStream, keyInputProblem, MAX_KEY_INPUT_BYTES } = await import('./credentialInput.js');

const KEY = 'pdl_sdbx_apikey_FAKE-qz7Xv-Wq4mJ-9dLr';
const example = 'hookbase inbound sources connection connect pay --provider paddle --credential-stdin < key.txt';

function stdin(tty: boolean, ...chunks: Array<string | Buffer>) {
  return Object.assign(Readable.from(chunks), { isTTY: tty });
}

beforeEach(() => {
  prompts.password.mockReset();
});

describe('readKeyFromStream', () => {
  it('reads all of stdin and trims the trailing newline', async () => {
    expect(await readKeyFromStream(stdin(false, 'pdl_sdbx_', Buffer.from('apikey_FAKE-qz7Xv-Wq4mJ-9dLr\n')))).toEqual({ ok: true, key: KEY });
  });

  it.each([
    ['empty', '', 'stdin was empty'],
    ['whitespace only', ' \n', 'stdin was empty'],
    ['two lines', `${KEY}\nsecond-line\n`, 'more than one line'],
    ['a space inside', `${KEY} extra`, 'spaces'],
  ])('refuses %s input without quoting it', async (_label, input, message) => {
    const res = await readKeyFromStream(stdin(false, input));
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain(message);
      expect(res.error).not.toContain(KEY);
      expect(res.error).not.toContain('second-line');
    }
  });

  it('stops at MAX_KEY_INPUT_BYTES', async () => {
    const res = await readKeyFromStream(stdin(false, 'a'.repeat(MAX_KEY_INPUT_BYTES), 'b'));
    expect(res).toEqual({ ok: false, error: expect.stringContaining(`more than ${MAX_KEY_INPUT_BYTES} bytes`) });
  });
});

describe('keyInputProblem', () => {
  it('needs a pipe for --credential-stdin', () => {
    expect(keyInputProblem({ fromStdin: true, stdinExample: example, stdin: stdin(true) })).toContain('stdin is a terminal');
    expect(keyInputProblem({ fromStdin: true, stdinExample: example, stdin: stdin(false) })).toBeNull();
  });

  it('needs a terminal for the prompt, and says how to pipe the key instead', () => {
    const problem = keyInputProblem({ stdinExample: example, stdin: stdin(false) });
    expect(problem).toContain('--credential-stdin');
    expect(problem).toContain(example);
    expect(keyInputProblem({ stdinExample: example, stdin: stdin(true) })).toBeNull();
  });
});

describe('readProviderKey', () => {
  it('prompts with a masked password prompt on a terminal', async () => {
    prompts.password.mockResolvedValueOnce(`  ${KEY}  `);
    const res = await readProviderKey({ promptMessage: 'Paddle API key:', stdinExample: example, stdin: stdin(true) });
    expect(res).toEqual({ ok: true, key: KEY });
    const cfg = prompts.password.mock.calls[0][0];
    expect(cfg).toMatchObject({ message: 'Paddle API key:', mask: '*' });
    // The validator refuses empty and multi-word input without repeating it.
    expect(cfg.validate('')).not.toBe(true);
    expect(cfg.validate(`${KEY} x`)).not.toContain(KEY);
    expect(cfg.validate(KEY)).toBe(true);
  });

  it('reads stdin with fromStdin and never prompts', async () => {
    const res = await readProviderKey({ fromStdin: true, promptMessage: 'x', stdinExample: example, stdin: stdin(false, `${KEY}\n`) });
    expect(res).toEqual({ ok: true, key: KEY });
    expect(prompts.password).not.toHaveBeenCalled();
  });

  it('errors without a terminal or --credential-stdin, and never prompts', async () => {
    const res = await readProviderKey({ promptMessage: 'x', stdinExample: example, stdin: stdin(false, `${KEY}\n`) });
    expect(res.ok).toBe(false);
    expect(prompts.password).not.toHaveBeenCalled();
  });
});
