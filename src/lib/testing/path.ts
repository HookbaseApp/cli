/**
 * Paths into a JSON value, the same syntax the fixtures API takes for `keep` and `scrub`:
 * `$.a.b`, `$.items[0]`, `$["dotted.key"]`. A path without the leading `$` is read as if it had
 * `$.` in front, so `data.id` works too. `[*]` (every element) is accepted only where the caller
 * allows it.
 */

export type PathSegment = string | number | '*';

export class PathSyntaxError extends Error {
  constructor(readonly path: string, reason: string) {
    super(`Invalid path "${path}": ${reason}`);
    this.name = 'PathSyntaxError';
  }
}

/** Parse a path. Throws PathSyntaxError. */
export function parsePath(input: string, opts: { wildcard?: boolean } = {}): PathSegment[] {
  const text = input.trim();
  if (text === '') throw new PathSyntaxError(input, 'it is empty');
  let s = text;
  if (s === '$') return [];
  if (s.startsWith('$')) s = s.slice(1);
  else if (!s.startsWith('[')) s = `.${s}`;

  const out: PathSegment[] = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === '.') {
      let j = i + 1;
      while (j < s.length && s[j] !== '.' && s[j] !== '[') j++;
      const name = s.slice(i + 1, j);
      if (name === '') throw new PathSyntaxError(input, `empty name at character ${i + 1}`);
      if (name === '*') {
        if (!opts.wildcard) throw new PathSyntaxError(input, '"*" is not allowed here');
        out.push('*');
      } else {
        out.push(name);
      }
      i = j;
    } else if (c === '[') {
      const close = findBracketEnd(s, i, input);
      const inner = s.slice(i + 1, close);
      if (/^\d+$/.test(inner)) {
        out.push(Number(inner));
      } else if (inner === '*') {
        if (!opts.wildcard) throw new PathSyntaxError(input, '"[*]" is not allowed here');
        out.push('*');
      } else if (/^"(?:[^"\\]|\\.)*"$/.test(inner)) {
        try {
          out.push(JSON.parse(inner) as string);
        } catch {
          throw new PathSyntaxError(input, `bad quoted name ${inner}`);
        }
      } else if (/^'[^']*'$/.test(inner)) {
        out.push(inner.slice(1, -1));
      } else {
        throw new PathSyntaxError(input, `"[${inner}]" must be an index, [*] or a quoted name`);
      }
      i = close + 1;
    } else {
      throw new PathSyntaxError(input, `unexpected "${c}" at character ${i + 1}`);
    }
  }
  return out;
}

/** The index of the `]` closing the bracket at `open`, skipping over a quoted name. */
function findBracketEnd(s: string, open: number, input: string): number {
  let i = open + 1;
  const quote = s[i] === '"' || s[i] === "'" ? s[i] : null;
  if (quote) {
    i++;
    while (i < s.length && s[i] !== quote) i += quote === '"' && s[i] === '\\' ? 2 : 1;
    i++;
  }
  while (i < s.length && s[i] !== ']') i++;
  if (i >= s.length) throw new PathSyntaxError(input, 'a "[" is not closed');
  return i;
}

/** The value at `segments` in `root`, or `{ found: false }`. Own properties only. */
export function getAtPath(root: unknown, segments: PathSegment[]): { found: true; value: unknown } | { found: false } {
  let cur: unknown = root;
  for (const seg of segments) {
    if (seg === '*') return { found: false };
    if (typeof seg === 'number') {
      if (!Array.isArray(cur) || seg >= cur.length) return { found: false };
      cur = cur[seg];
    } else {
      if (cur === null || typeof cur !== 'object' || Array.isArray(cur) || !Object.prototype.hasOwnProperty.call(cur, seg)) {
        return { found: false };
      }
      cur = (cur as Record<string, unknown>)[seg];
    }
  }
  return { found: true, value: cur };
}

/** `$.a[0]["b.c"]` for messages. */
export function formatPath(segments: PathSegment[]): string {
  let out = '$';
  for (const seg of segments) {
    if (typeof seg === 'number') out += `[${seg}]`;
    else if (seg === '*') out += '[*]';
    else if (/^[A-Za-z_$][A-Za-z0-9_$-]*$/.test(seg)) out += `.${seg}`;
    else out += `[${JSON.stringify(seg)}]`;
  }
  return out;
}
