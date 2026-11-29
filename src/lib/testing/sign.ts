/**
 * Standard Webhooks signing, as Hookbase signs deliveries to a destination: `webhook-id`,
 * `webhook-timestamp` and `webhook-signature: v1,<base64 HMAC-SHA256 of "id.timestamp.body">`,
 * plus the `x-hookbase-*` aliases with the same values. Every Hookbase SDK's verifier accepts it.
 */
import { createHmac, randomBytes } from 'node:crypto';

export class SigningSecretError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SigningSecretError';
  }
}

/** The key bytes of a `whsec_` secret: Standard Webhooks base64, or the legacy 64-hex form. */
export function decodeSigningSecret(secret: string): Buffer {
  const trimmed = secret.trim();
  if (!trimmed.startsWith('whsec_')) {
    throw new SigningSecretError('The signing secret must start with "whsec_" (generate one with "hookbase test init")');
  }
  const raw = trimmed.slice('whsec_'.length);
  if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, 'hex');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) {
    throw new SigningSecretError('The signing secret after "whsec_" must be base64');
  }
  const key = Buffer.from(raw, 'base64');
  if (key.length < 16) throw new SigningSecretError('The signing secret is too short (at least 16 bytes of key)');
  return key;
}

/** A new test secret, in the format Hookbase gives destinations: `whsec_` + 32 random bytes. */
export function generateSigningSecret(): string {
  return `whsec_${randomBytes(32).toString('base64')}`;
}

export function signatureHeaders(key: Buffer, messageId: string, timestamp: number, body: string): Record<string, string> {
  const sig = createHmac('sha256', key).update(`${messageId}.${timestamp}.${body}`).digest('base64');
  return {
    'webhook-id': messageId,
    'webhook-timestamp': String(timestamp),
    'webhook-signature': `v1,${sig}`,
    'x-hookbase-id': messageId,
    'x-hookbase-timestamp': String(timestamp),
    'x-hookbase-signature': `v1,${sig}`,
  };
}
