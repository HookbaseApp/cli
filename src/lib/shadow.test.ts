import { describe, it, expect } from 'vitest';
import {
  parseSampleRate, formatSampleRate, formatRouteMode, sanitizeTerminalText, truncateText,
  shadowReasonText, shadowErrorMessage, SHADOW_REASONS,
} from './shadow.js';

// The API's rules: api/src/utils/shadow.ts sampleRateToBp (round to a basis point, 1..10000) and
// shadowApi.ts sampleRatePercent (origin/main, 2026-12-04).

const rate = (raw: string) => {
  const p = parseSampleRate(raw);
  if (!p.ok) throw new Error(`expected ${raw} to parse: ${p.error}`);
  return p;
};
const refused = (raw: string) => {
  const p = parseSampleRate(raw);
  if (p.ok) throw new Error(`expected ${raw} to be refused, got ${p.rate}`);
  return p.error;
};

describe('parseSampleRate', () => {
  it('reads a fraction', () => {
    expect(rate('0.05')).toEqual({ ok: true, rate: 0.05, rounded: false });
    expect(rate('1').rate).toBe(1);
    expect(rate('1.0').rate).toBe(1);
    expect(rate('.5').rate).toBe(0.5);
    expect(rate('0.0001').rate).toBe(0.0001);
  });

  it('reads a percentage and sends it as a fraction', () => {
    expect(rate('5%')).toEqual({ ok: true, rate: 0.05, rounded: false });
    expect(rate('100%').rate).toBe(1);
    expect(rate('0.01%').rate).toBe(0.0001);
    expect(rate('2.5%').rate).toBe(0.025);
    expect(rate(' 5 % ').rate).toBe(0.05);
    expect(rate('1%').rate).toBe(0.01);
  });

  it('accepts the bounds and refuses just past them', () => {
    expect(refused('0.00009')).toMatch(/0\.0001 to 1, or from 0\.01% to 100%/);
    expect(refused('0.009%')).toMatch(/out of range/);
    expect(refused('100.01%')).toMatch(/out of range/);
    expect(refused('101')).toMatch(/out of range/);
  });

  it('refuses a bare number over 1 and suggests the percentage', () => {
    expect(refused('5')).toMatch(/Did you mean 5%\?/);
    expect(refused('12.5')).toMatch(/Did you mean 12\.5%\?/);
    expect(refused('100')).toMatch(/Did you mean 100%\?/);
  });

  it('refuses 0 and points at --inactive', () => {
    expect(refused('0')).toMatch(/--inactive/);
    expect(refused('0%')).toMatch(/--inactive/);
    expect(refused('0.0')).toMatch(/above 0/);
  });

  it('refuses what is not a number', () => {
    for (const bad of ['', 'abc', '-0.5', '5%%', '1e-2', '0x10', '5 percent', '%5', 'NaN', 'Infinity']) {
      expect(refused(bad)).toMatch(/isn't a sample rate/);
    }
  });

  it('rounds to a basis point as the API does, and says so', () => {
    expect(rate('0.12344')).toEqual({ ok: true, rate: 0.1234, rounded: true });
    expect(rate('0.12346')).toEqual({ ok: true, rate: 0.1235, rounded: true });
    expect(rate('33.333%')).toEqual({ ok: true, rate: 0.3333, rounded: true });
    expect(rate('0.29').rounded).toBe(false); // 0.29 * 10000 is 2899.9999999999995
    expect(rate('0.00016').rate).toBe(0.0002);
    // Same float rounding as the API's Math.round(value * 10000): 0.00015 * 10000 is 1.4999999999999998.
    expect(rate('0.00015').rate).toBe(0.0001);
  });
});

describe('formatting', () => {
  it('labels a rate like the API', () => {
    expect(formatSampleRate(1)).toBe('100%');
    expect(formatSampleRate(0.05)).toBe('5%');
    expect(formatSampleRate(0.025)).toBe('2.5%');
    expect(formatSampleRate(0.0001)).toBe('0.01%');
    expect(formatSampleRate(0.3333)).toBe('33.33%');
    expect(formatSampleRate(null)).toBe('100%');
  });

  it('labels a route mode', () => {
    expect(formatRouteMode({ mode: 'shadow', sampleRate: 0.05 })).toBe('Shadow · 5%');
    expect(formatRouteMode({ mode: 'live', sampleRate: null })).toBe('Live');
    expect(formatRouteMode({})).toBe('Live');
  });

  it('has plain words for every reason the shadow consumer records', () => {
    const reasons = [
      'expired', 'paused', 'route_unavailable', 'inactive', 'source_mismatch', 'url_refused',
      'tunnel_unavailable', 'scrubber_unavailable', 'payload_unavailable', 'undecryptable', 'too_large',
      'redaction_failed', 'non_json', 'transform_unavailable', 'transform_failed', 'destination_config',
      'timeout', 'network_error', 'http_status',
    ];
    expect(Object.keys(SHADOW_REASONS).sort()).toEqual([...reasons].sort());
    expect(shadowReasonText('timeout')).toBe('No response within 10 s');
    expect(shadowReasonText(null, 'delivered')).toBe('-');
    expect(shadowReasonText(null, 'unknown')).toBe('Outcome not recorded');
    expect(shadowReasonText('new_reason\x1b[31m')).toBe('new_reason');
  });
});

describe('sanitizeTerminalText', () => {
  it('removes escape sequences whole, not just the ESC byte', () => {
    expect(sanitizeTerminalText('\x1b[31mred\x1b[0m text')).toBe('red text');
    expect(sanitizeTerminalText('a\x1b]8;;https://evil.test\x07link\x1b]8;;\x07b')).toBe('alinkb');
    expect(sanitizeTerminalText('title\x1b]0;pwned\x1b\\ok')).toBe('titleok');
    expect(sanitizeTerminalText('clear\x1b[2J\x1b[Hscreen')).toBe('clearscreen');
    expect(sanitizeTerminalText('x\x1bcy')).toBe('xy'); // ESC c resets the terminal
    expect(sanitizeTerminalText('a\x1b(Bb\x1b7c')).toBe('abc');
    expect(sanitizeTerminalText('trailing\x1b')).toBe('trailing');
  });

  it('removes C0, DEL, C1 and bidi controls and keeps one line', () => {
    expect(sanitizeTerminalText('a\x00b\x07c\x7fd\x9b2Je')).toBe('abcd2Je');
    expect(sanitizeTerminalText('line1\r\nline2\tend')).toBe('line1 line2 end');
    expect(sanitizeTerminalText('abc\u202edcba\u2066x\u2069\u200f')).toBe('abcdcbax');
    expect(sanitizeTerminalText('  many   spaces  ')).toBe('many spaces');
  });

  it('keeps ordinary text, including non-ASCII', () => {
    expect(sanitizeTerminalText('{"error":"Ungültig — 価格"}')).toBe('{"error":"Ungültig — 価格"}');
    expect(sanitizeTerminalText(null)).toBe('');
  });

  it('truncates by code point', () => {
    expect(truncateText('abcdef', 4)).toBe('abc…');
    expect(truncateText('abc', 4)).toBe('abc');
    expect(truncateText('😀😀😀😀😀', 3)).toBe('😀😀…');
  });
});

describe('shadowErrorMessage', () => {
  it('maps every shadow code to a plain message', () => {
    const codes: Array<[string, RegExp]> = [
      ['SHADOW_DESTINATION_HTTP_ONLY', /must be an HTTP destination.*--type/],
      ['SHADOW_STATIC_IP_UNSUPPORTED', /can't use a static IP.*--static-ip/],
      ['PURPOSE_IMMUTABLE', /can't change after it's created/],
      ['ROUTE_PURPOSE_CONFLICT', /can't move between a live and a shadow destination/],
      ['SAMPLE_RATE_INVALID', /0\.0001 to 1, or from 0\.01% to 100%/],
      ['SAMPLE_RATE_NOT_ALLOWED', /--sample-rate applies only to a route to a shadow destination/],
      ['SHADOW_ROUTE_FAILOVER', /can't have failover destinations.*--failover/],
      ['SHADOW_DESTINATION_NOT_ALLOWED', /Replays can't target a shadow destination/],
      ['INVALID_CURSOR', /cursor is not valid/],
    ];
    for (const [code, expected] of codes) {
      expect(shadowErrorMessage({ error: 'raw api text', code })).toMatch(expected);
    }
  });

  it('keeps the API text where it names something specific', () => {
    expect(shadowErrorMessage({
      code: 'SHADOW_URL_REFUSED',
      error: "A shadow destination can't point at a Hookbase URL other than one of your tunnels (https://api.hookbase.app/t/<subdomain>)",
    })).toBe("A shadow destination can't point at a Hookbase URL other than one of your tunnels (https://api.hookbase.app/t/<subdomain>). Your tunnels: hookbase tunnels list");
    expect(shadowErrorMessage({ code: 'SHADOW_TUNNEL_NOT_FOUND', error: 'No tunnel "dev" in this organization.' }))
      .toBe('No tunnel "dev" in this organization. Run "hookbase tunnels list" to see yours.');
    expect(shadowErrorMessage({ code: 'SHADOW_FAILOVER_NOT_ALLOWED', error: "A failover destination can't be a shadow destination: d1" }))
      .toBe("A failover destination can't be a shadow destination: d1. Choose live destinations for --failover.");
    expect(shadowErrorMessage({ code: 'ROUTE_MODE_MISMATCH', error: 'mode is "live"' })).toBe('mode is "live"');
  });

  it('passes any other error through', () => {
    expect(shadowErrorMessage({ code: 'FEATURE_DISABLED', error: 'Shadow destinations are only available on Pro and Business plans.' }))
      .toBe('Shadow destinations are only available on Pro and Business plans.');
    expect(shadowErrorMessage({ error: 'Route not found' })).toBe('Route not found');
    expect(shadowErrorMessage({})).toBe('Request failed');
  });
});
