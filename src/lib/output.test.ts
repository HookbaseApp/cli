import { describe, it, expect } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { toYaml } from './yaml.js';
import { toXml } from './xml.js';

// --yaml and --xml print untrusted text too (a receiver's response in the shadow log), so neither
// may pass terminal escape sequences, C1 controls or bidi overrides through raw.

const RAW_UNSAFE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
const hostile = '\u001b]0;pwned\u0007\u001b[2J{"e":1}\u009b31m\u202eevil';

describe('--yaml output', () => {
  it('quotes and escapes control and bidi characters', () => {
    const out = toYaml({ responseExcerpt: hostile });
    expect(out).not.toMatch(RAW_UNSAFE);
    expect(out).toBe('responseExcerpt: "\\u001b]0;pwned\\u0007\\u001b[2J{\\"e\\":1}\\u009b31m\\u202eevil"\n');
    // The escapes are standard YAML ones, so a YAML parser reads the value back unchanged.
    expect(parseYaml(out)).toEqual({ responseExcerpt: hostile });
  });

  it('leaves ordinary values as they were', () => {
    expect(toYaml({ a: 'plain text', b: 'Ungültig — 価格', c: 'x: y' })).toBe('a: plain text\nb: Ungültig — 価格\nc: "x: y"\n');
  });
});

describe('--xml output', () => {
  it('replaces what XML cannot hold and references the rest', () => {
    const out = toXml({ responseExcerpt: hostile });
    expect(out).not.toMatch(RAW_UNSAFE);
    expect(out).toContain('<responseExcerpt>\ufffd]0;pwned\ufffd\ufffd[2J{&quot;e&quot;:1}&#x9b;31m&#x202e;evil</responseExcerpt>');
  });

  it('keeps tab, newline and ordinary text', () => {
    expect(toXml({ a: 'x\ty\nz <&>' })).toContain('<a>x\ty\nz &lt;&amp;&gt;</a>');
  });
});
