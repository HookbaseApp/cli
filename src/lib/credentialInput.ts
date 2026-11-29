import { password } from '@inquirer/prompts';

/**
 * Reading a provider API key (Connected Sources) without it ever being a flag value, where shell
 * history and `ps` would keep it: a masked prompt on a terminal, or stdin with --credential-stdin
 * for scripts. Nothing here echoes the key, and no error message quotes the input.
 */

/** More than any provider key (the API takes at most 300 characters); bounds the stdin read. */
export const MAX_KEY_INPUT_BYTES = 4096;

export type KeyInput = { ok: true; key: string } | { ok: false; error: string };

/** The stdin the reader uses: a stream plus the TTY flag Node sets on a terminal. */
export type KeyStdin = AsyncIterable<string | Buffer> & { isTTY?: boolean };

/** A key read from a prompt or stdin, trimmed. The error never contains what was read. */
function checkKey(raw: string, emptyError = 'Enter the key.'): KeyInput {
  const key = raw.trim();
  if (!key) return { ok: false, error: emptyError };
  if (/\s/.test(key)) return { ok: false, error: 'The key contains spaces or more than one line; give the key alone.' };
  return { ok: true, key };
}

/** All of `stream`, trimmed, up to MAX_KEY_INPUT_BYTES. */
export async function readKeyFromStream(stream: KeyStdin): Promise<KeyInput> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    size += buf.length;
    if (size > MAX_KEY_INPUT_BYTES) {
      return { ok: false, error: `stdin has more than ${MAX_KEY_INPUT_BYTES} bytes; pipe in the key alone.` };
    }
    chunks.push(buf);
  }
  return checkKey(Buffer.concat(chunks).toString('utf8'), 'stdin was empty; pipe in the key.');
}

/**
 * Why the key can't be read, or null when it can: --credential-stdin needs a pipe or file on stdin,
 * and without it there has to be a terminal to prompt on. Checked before any request is made.
 */
export function keyInputProblem(opts: { fromStdin?: boolean; stdinExample: string; stdin?: KeyStdin }): string | null {
  const stdin = opts.stdin ?? (process.stdin as unknown as KeyStdin);
  if (opts.fromStdin) {
    return stdin.isTTY
      ? '--credential-stdin reads the key from a pipe or a file, but stdin is a terminal. Leave out --credential-stdin to type it at a masked prompt.'
      : null;
  }
  if (!stdin.isTTY) {
    return `No terminal to prompt for the key on. Pipe it in with --credential-stdin, e.g.\n  ${opts.stdinExample}\n` +
      'The key is never taken as a flag value, so it stays out of shell history and the process list.';
  }
  return null;
}

/**
 * The provider key: from stdin with `fromStdin` (--credential-stdin), else a masked prompt when
 * stdin is a terminal, else an error saying how to give it (see keyInputProblem). `promptMessage`
 * labels the prompt; `stdinExample` is a command line shown when there is no terminal to prompt on.
 */
export async function readProviderKey(opts: {
  fromStdin?: boolean;
  promptMessage: string;
  stdinExample: string;
  stdin?: KeyStdin;
}): Promise<KeyInput> {
  const stdin = opts.stdin ?? (process.stdin as unknown as KeyStdin);
  const problem = keyInputProblem({ ...opts, stdin });
  if (problem) return { ok: false, error: problem };
  if (opts.fromStdin) return readKeyFromStream(stdin);

  // Ctrl+C rejects with ExitPromptError; the caller reports it as cancelled.
  const typed = await password({
    message: opts.promptMessage,
    mask: '*',
    validate: (value) => {
      const checked = checkKey(value);
      return checked.ok ? true : checked.error;
    },
  });
  return checkKey(typed);
}
