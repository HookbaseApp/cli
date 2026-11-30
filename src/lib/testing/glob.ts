/**
 * Glob matching for event types and fixture file paths.
 */

/**
 * `*` matches any run of characters (dots included), as the fixtures API does. Two pointers with
 * one backtrack point: linear-ish on any input, never a regex.
 */
export function globMatch(text: string, pattern: string): boolean {
  let t = 0;
  let p = 0;
  let star = -1;
  let mark = 0;
  while (t < text.length) {
    if (p < pattern.length && pattern[p] === '*') {
      star = p++;
      mark = t;
    } else if (p < pattern.length && pattern[p] === text[t]) {
      p++;
      t++;
    } else if (star !== -1) {
      p = star + 1;
      t = ++mark;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === '*') p++;
  return p === pattern.length;
}

/** True when there are no patterns, or `eventType` matches one. A missing type matches only `*`. */
export function matchesEventType(eventType: string | null | undefined, patterns: readonly string[] | undefined): boolean {
  if (!patterns || patterns.length === 0) return true;
  return patterns.some((p) => globMatch(eventType ?? '', p) && (eventType != null || /^\*+$/.test(p)));
}

const fileGlobCache = new Map<string, RegExp>();

/**
 * A file glob as a regex over `/`-separated relative paths: `**` crosses directories, `*` and `?`
 * stay within one. A pattern with no `/` also matches the file's base name, so `charge.*` finds
 * `stripe-app/shop/charge.succeeded--1a2b3c4d.json`.
 */
function fileGlobRegex(pattern: string): RegExp {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        i++;
        if (pattern[i + 1] === '/') {
          i++;
          re += '(?:[^/]*/)*';
        } else {
          re += '.*';
        }
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${re}$`);
}

export function matchesFileGlob(relPath: string, pattern: string): boolean {
  const normalized = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  let re = fileGlobCache.get(normalized);
  if (!re) {
    re = fileGlobRegex(normalized);
    fileGlobCache.set(normalized, re);
  }
  if (re.test(relPath)) return true;
  if (!normalized.includes('/')) {
    const base = relPath.slice(relPath.lastIndexOf('/') + 1);
    return re.test(base);
  }
  return false;
}
