/** Exit codes shared by `hookbase test run`, `hookbase fixtures pull` and `hookbase skills`. */
export const EXIT_OK = 0;
/** A fixture failed its expectations or couldn't be sent. */
export const EXIT_FAILED = 1;
/** Bad config, flags or fixture files; a missing secret; nothing to run. */
export const EXIT_USAGE = 2;
/** The Hookbase API refused or failed (pull, `--fresh`). */
export const EXIT_API = 3;

/** Thrown inside a command to end it with a message and an exit code. */
export class CommandExit extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
    this.name = 'CommandExit';
  }
}
