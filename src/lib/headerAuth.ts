/**
 * Header auth (API migration 0154, api/src/ingest/header-auth.ts): a source can check a static
 * credential in a request header instead of its provider's signature. The provider still decides
 * event types and dedup ids; only the check changes. The credential is the source's signing
 * secret, so it is generated, revealed and rotated the same way.
 *
 * - bearer: `Authorization: Bearer <secret>`
 * - basic:  HTTP Basic. The API takes "username:password" or its base64 and stores (and returns)
 *           the base64 form.
 * - header: `<verificationHeader>: <secret>`
 *
 * Kept out of api.ts so command tests that mock the API module still get these helpers.
 */

export const VERIFICATION_METHODS = ['signature', 'bearer', 'basic', 'header'] as const;
export type VerificationMethod = (typeof VERIFICATION_METHODS)[number];
export type HeaderAuthMethod = Exclude<VerificationMethod, 'signature'>;

/** True for the methods that check a static credential in a header instead of a signature. */
export function isHeaderAuthMethod(method: string | null | undefined): method is HeaderAuthMethod {
  return method === 'bearer' || method === 'basic' || method === 'header';
}

/** A --verification-method value (any case), or undefined when it isn't one. */
export function parseVerificationMethod(raw: string): VerificationMethod | undefined {
  const value = raw.trim().toLowerCase();
  return (VERIFICATION_METHODS as readonly string[]).includes(value) ? (value as VerificationMethod) : undefined;
}

/** The header the sender must send, with a placeholder where the credential goes. */
export function headerTemplate(method: HeaderAuthMethod, header: string | null | undefined): string {
  if (method === 'bearer') return 'Authorization: Bearer <token>';
  if (method === 'basic') return 'Authorization: Basic <base64 of username:password>';
  return `${header || '<header>'}: <token>`;
}

/** One line for `sources get`. */
export function describeVerification(method: string | null | undefined, header: string | null | undefined): string {
  if (!isHeaderAuthMethod(method)) return 'provider signature';
  if (method === 'bearer') return 'bearer token (Authorization: Bearer <token>)';
  if (method === 'basic') return 'HTTP Basic auth (Authorization: Basic <username:password>)';
  return `token in the ${header || '?'} header`;
}

/** A short tag for tables, or null for the provider's signature. */
export function verificationTag(method: string | null | undefined, header: string | null | undefined): string | null {
  if (!isHeaderAuthMethod(method)) return null;
  return method === 'header' ? `header ${header || '?'}` : method;
}

/** "username:password" from the base64 pair the API stores for basic, or null if it isn't one. */
export function decodeBasicPair(secret: string): { username: string; password: string } | null {
  const bare = secret.trim().replace(/^basic\s+/i, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(bare)) return null;
  const decoded = Buffer.from(bare, 'base64').toString('utf8');
  const colon = decoded.indexOf(':');
  if (colon <= 0) return null;
  return { username: decoded.slice(0, colon), password: decoded.slice(colon + 1) };
}

/**
 * What the sender must send, with the credential filled in. For basic the username and password
 * are shown too, since most senders ask for those rather than a header value.
 */
export function credentialLines(method: HeaderAuthMethod, header: string | null | undefined, secret: string): string[] {
  if (method === 'bearer') return [`Header:   Authorization: Bearer ${secret}`];
  if (method === 'header') return [`Header:   ${header || '<header>'}: ${secret}`];
  const pair = decodeBasicPair(secret);
  return [
    ...(pair ? [`Username: ${pair.username}`, `Password: ${pair.password}`] : []),
    `Header:   Authorization: Basic ${secret}`,
  ];
}

/** Box titles for a shown credential. */
export const CREDENTIAL_TITLES: Record<HeaderAuthMethod, string> = {
  bearer: 'Bearer token',
  basic: 'Basic auth credentials',
  header: 'Header token',
};
