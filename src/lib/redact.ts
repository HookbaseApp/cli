/** What a redacted secret reads as. */
export const REDACTED = '[redacted]';

/**
 * `text` with every occurrence of `secret` replaced by [redacted], including its JSON-escaped form
 * (an error body's `details` is JSON-stringified into the message). Unchanged when there is no secret.
 */
export function redactSecret(text: string, secret: string | undefined): string {
  if (!secret) return text;
  let out = text.split(secret).join(REDACTED);
  const escaped = JSON.stringify(secret).slice(1, -1);
  if (escaped !== secret) out = out.split(escaped).join(REDACTED);
  return out;
}
