/**
 * Shadow traffic (api B6, migration 0153): a shadow destination gets sampled, scrubbed copies of
 * the events its routes match, and its outcomes go to the route's shadow log instead of to
 * deliveries. This file holds the CLI's side: the sample-rate flag, how modes, reasons and statuses
 * read, and plain messages for the API's shadow error codes.
 *
 * The API stores a sample rate in basis points (api/src/utils/shadow.ts SAMPLE_RATE_BP_MAX), so a
 * rate is rounded to the nearest 0.01% here exactly as the API rounds it.
 */
import * as logger from './logger.js';

/** 10000 basis points = 100%. */
export const SAMPLE_RATE_BP_MAX = 10_000;

export type SampleRateParse =
  | { ok: true; rate: number; rounded: boolean }
  | { ok: false; error: string };

const RANGE_TEXT = 'from 0.0001 to 1, or from 0.01% to 100%';

/**
 * A --sample-rate value: a fraction (0.05) or a percentage (5%). `rate` is the fraction to send,
 * rounded to a whole basis point; `rounded` says the rounding changed it. A bare number over 1 is
 * refused rather than read as a percentage, with the percentage suggested.
 */
export function parseSampleRate(raw: string): SampleRateParse {
  const text = raw.trim();
  const match = /^(\d+(?:\.\d*)?|\.\d+)\s*(%?)$/.exec(text);
  if (!match) {
    return { ok: false, error: `"${text}" isn't a sample rate. Use a fraction such as 0.05 or a percentage such as 5%.` };
  }
  const value = Number(match[1]);
  const isPercent = match[2] === '%';
  if (!Number.isFinite(value)) {
    return { ok: false, error: `"${text}" isn't a sample rate. Use a fraction such as 0.05 or a percentage such as 5%.` };
  }
  if (value === 0) {
    return {
      ok: false,
      error: 'The sample rate must be above 0. To stop copies for a while, deactivate the route (--inactive); to stop them for good, delete the route.',
    };
  }

  let bp: number;
  let exact: number;
  if (isPercent) {
    if (value < 0.01 || value > 100) return { ok: false, error: `A sample rate must be ${RANGE_TEXT}; "${text}" is out of range.` };
    bp = Math.round(value * 100);
    exact = value / 100;
  } else {
    if (value > 1) {
      return value <= 100
        ? { ok: false, error: `A sample rate without % is a fraction from 0.0001 to 1, so "${text}" would be over 100%. Did you mean ${match[1]}%?` }
        : { ok: false, error: `A sample rate must be ${RANGE_TEXT}; "${text}" is out of range.` };
    }
    if (value < 0.0001) return { ok: false, error: `A sample rate must be ${RANGE_TEXT}; "${text}" is out of range.` };
    bp = Math.round(value * SAMPLE_RATE_BP_MAX);
    exact = value;
  }
  bp = Math.min(SAMPLE_RATE_BP_MAX, Math.max(1, bp));
  const rate = bp / SAMPLE_RATE_BP_MAX;
  return { ok: true, rate, rounded: Math.abs(rate - exact) > 1e-12 };
}

/** A fraction as the API's percentage label (shadowApi.ts sampleRatePercent): 0.05 → "5%", 0.0001 → "0.01%". */
export function formatSampleRate(rate: number | null | undefined): string {
  const r = typeof rate === 'number' && Number.isFinite(rate) ? rate : 1;
  return `${Number((r * 100).toFixed(2))}%`;
}

/** A route's mode for lists and detail views: "Live", or "Shadow · 5%". */
export function formatRouteMode(route: { mode?: string | null; sampleRate?: number | null }): string {
  return route.mode === 'shadow' ? `Shadow · ${formatSampleRate(route.sampleRate)}` : 'Live';
}

/** True for a shadow route or destination. An API from before shadow traffic sends neither field: live. */
export function isShadowRoute(route: { mode?: string | null }): boolean {
  return route.mode === 'shadow';
}

export function isShadowDestination(dest: { purpose?: string | null }): boolean {
  return dest.purpose === 'shadow';
}

/**
 * The shadow log's reasons in plain words (api shadow consumer; the docs' reasons table in
 * receive/guide/shadow-traffic.mdx). Short enough for a table cell.
 */
export const SHADOW_REASONS: Record<string, string> = {
  expired: 'Too old to send (over 15 min)',
  paused: 'Route paused after a recent failure',
  route_unavailable: 'Route or destination not found',
  inactive: 'Route or destination inactive',
  source_mismatch: 'Route moved to another source',
  url_refused: 'Destination URL not allowed',
  tunnel_unavailable: 'Tunnel not in this organization',
  scrubber_unavailable: 'Scrubbing could not run',
  payload_unavailable: 'Payload could not be read',
  undecryptable: 'Encrypted fields could not be decrypted',
  too_large: 'Payload over 256 KB',
  redaction_failed: 'Redaction policies failed',
  non_json: 'Payload is not JSON',
  transform_unavailable: 'Transform could not run',
  transform_failed: 'Transform threw an error',
  destination_config: 'Destination headers, auth or secret unusable',
  timeout: 'No response within 10 s',
  network_error: 'Network error (no response)',
  http_status: 'Receiver answered with a non-2xx status',
};

/** A log entry's reason in plain words; an unknown code is shown as it came (made terminal-safe). */
export function shadowReasonText(reason: string | null | undefined, status?: string | null): string {
  if (reason) return SHADOW_REASONS[reason] ?? sanitizeTerminalText(reason);
  if (status === 'unknown') return 'Outcome not recorded';
  return '-';
}

/** A log entry's status, coloured for a table. */
export function formatShadowStatus(status: string | null | undefined): string {
  switch (status) {
    case 'delivered': return logger.green('delivered');
    case 'failed': return logger.red('failed');
    case 'skipped': return logger.yellow('skipped');
    case 'sending': return logger.cyan('sending');
    case 'unknown': return logger.dimText('unknown');
    default: return status ? sanitizeTerminalText(status) : '-';
  }
}

// CSI (ESC [ ... final byte) and OSC (ESC ] ... BEL or ESC \) sequences, then any other escape
// (ESC, intermediate bytes, one final byte: ESC c, ESC ( B, ESC 7), are removed whole so their
// parameters don't show up as text.
const ANSI_CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const ANSI_OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g;
const ANSI_OTHER = /\x1b[ -/]*[0-~]/g;
// C0 controls, DEL and C1 controls (0x9b is the one-byte CSI some terminals honour).
const CONTROL = /[\x00-\x1f\x7f-\x9f]/g;
// Bidirectional overrides and isolates, which can make text read in a different order than it is.
const BIDI = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/**
 * Text from outside (a receiver's response, an error a transform threw) made safe to print: escape
 * sequences, control characters and bidi overrides removed, line breaks and tabs turned into
 * spaces, runs of whitespace collapsed. One line, so a table stays a table.
 */
export function sanitizeTerminalText(text: string | null | undefined): string {
  if (text === null || text === undefined) return '';
  return String(text)
    .replace(ANSI_OSC, '')
    .replace(ANSI_CSI, '')
    .replace(ANSI_OTHER, '')
    .replace(/[\r\n\t]/g, ' ')
    .replace(CONTROL, '')
    .replace(BIDI, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Text cut to `max` characters (code points, so a surrogate pair isn't split), ending in an ellipsis. */
export function truncateText(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, Math.max(1, max - 1)).join('')}…` : text;
}

/** Text ending in a full stop, so a hint can follow it. */
function sentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

/**
 * A plain message for an API error, for the shadow codes (api utils/shadowApi.ts and routes.ts);
 * any other error comes back as the API sent it. The API's own text is kept where it names
 * something specific (the refused URL's reason, the missing tunnel, the failover ids).
 */
export function shadowErrorMessage(result: { error?: string; code?: string }): string {
  const apiText = result.error ? sanitizeTerminalText(result.error) : '';
  switch (result.code) {
    case 'SHADOW_DESTINATION_HTTP_ONLY':
      return 'A shadow destination must be an HTTP destination. Leave out --type, or use --type http.';
    case 'SHADOW_STATIC_IP_UNSUPPORTED':
      return "A shadow destination can't use a static IP. Leave out --static-ip.";
    case 'SHADOW_URL_REFUSED':
      return `${sentence(apiText || "That URL can't be used by a shadow destination")} Your tunnels: hookbase tunnels list`;
    case 'SHADOW_TUNNEL_NOT_FOUND':
      return `${sentence(apiText || 'That tunnel is not in this organization')} Run "hookbase tunnels list" to see yours.`;
    case 'PURPOSE_IMMUTABLE':
      return "A destination's purpose (live or shadow) can't change after it's created. Create a new destination instead (with --shadow for a shadow one).";
    case 'ROUTE_PURPOSE_CONFLICT':
      return "A route can't move between a live and a shadow destination. Create a new route to the other destination instead.";
    case 'ROUTE_MODE_MISMATCH':
      return apiText || "A route's mode is its destination's purpose and can't be set.";
    case 'SAMPLE_RATE_INVALID':
      return `The sample rate must be ${RANGE_TEXT}.`;
    case 'SAMPLE_RATE_NOT_ALLOWED':
      return '--sample-rate applies only to a route to a shadow destination; a live route delivers every matching event.';
    case 'SHADOW_ROUTE_FAILOVER':
      return "A shadow route can't have failover destinations. Leave out --failover.";
    case 'SHADOW_FAILOVER_NOT_ALLOWED':
      return `${sentence(apiText || "A failover destination can't be a shadow destination")} Choose live destinations for --failover.`;
    case 'SHADOW_DESTINATION_NOT_ALLOWED':
      return "Replays can't target a shadow destination: it only receives sampled, scrubbed copies. Choose a live destination for --destination.";
    case 'INVALID_CURSOR':
      return 'That cursor is not valid. Pass the next cursor from the previous page exactly as printed, or leave out --cursor.';
    default:
      return result.error || 'Request failed';
  }
}
