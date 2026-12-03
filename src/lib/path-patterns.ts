import { hasControlCharacters } from './text.js';

/**
 * Path patterns for the hub's "blocked paths" hard limit. A pattern is matched
 * against the whole path from the repo root, with `/` as the separator:
 *
 * - `*` is any run of characters inside one name, `?` is one character there,
 * - `**` is any run of characters including `/`, and `**` followed by `/` also matches no folder
 *   at all, so `**` + `/.env` matches `.env` and `app/.env`,
 * - a pattern with no `/` matches a file or folder name at any depth, as in `.gitignore`, so
 *   `*.pem` means the same as `**` + `/*.pem`,
 * - case does not matter, because this is a safety limit and blocking too much is the safe error.
 */

const MAX_LENGTH = 200;

/** Why a pattern cannot be used, or `undefined` when it can. */
export function patternProblem(pattern: string): string | undefined {
  if (pattern.length === 0 || pattern.length > MAX_LENGTH)
    return `must be 1 to ${String(MAX_LENGTH)} characters`;
  if (hasControlCharacters(pattern)) return 'must not contain control characters';
  if (/[,{}\\]/.test(pattern)) return 'must not contain a comma, a brace or a backslash';
  if (pattern.startsWith('/')) return 'must be a path from the repo root, without a leading /';
  if (pattern.split('/').includes('..')) return 'must stay inside the repo';
  return undefined;
}

/** A path longer than this is not looked at: it counts as blocked, the safe answer. */
const MAX_PATH = 4096;

/** The folders and name of a pattern, lower-cased. A pattern with no `/` matches at any depth. */
function compile(pattern: string): string[] {
  const text = pattern.replace(/^\.\//, '').toLowerCase();
  const segments: string[] = [];
  for (const segment of text.split('/')) {
    if (segment === '') continue;
    // Two stars together are only a "any folders" mark when they are a whole segment.
    const mark = /^\*{2,}$/.test(segment) ? '**' : segment;
    if (mark === '**' && segments[segments.length - 1] === '**') continue;
    segments.push(mark);
  }
  return text.includes('/') ? segments : ['**', ...segments];
}

/** `*` and `?` inside one name. Linear in the product of the two lengths, with no backtracking blow-up. */
function nameMatches(pattern: string, name: string): boolean {
  let p = 0;
  let n = 0;
  let star = -1;
  let mark = 0;
  while (n < name.length) {
    const c = pattern.charAt(p);
    if (p < pattern.length && c === '*') {
      star = p++;
      mark = n;
    } else if (p < pattern.length && (c === '?' || c === name.charAt(n))) {
      p++;
      n++;
    } else if (star !== -1) {
      p = star + 1;
      n = ++mark;
    } else {
      return false;
    }
  }
  while (pattern.charAt(p) === '*') p++;
  return p === pattern.length;
}

/**
 * Whether the segments of a path match the segments of a pattern. A table over (pattern segment,
 * path segment), so the work is bounded by the two sizes whatever the pattern looks like. `**`
 * matches any number of folders, and as the last segment at least one.
 */
function matches(pattern: readonly string[], path: readonly string[]): boolean {
  const rows = pattern.length;
  const cols = path.length;
  // next[j]: the rest of the pattern, from the row below, matches path[j..].
  let next = Array.from({ length: cols + 1 }, (_, j) => j === cols);
  for (let i = rows - 1; i >= 0; i--) {
    const segment = pattern.at(i) ?? '';
    const row = new Array<boolean>(cols + 1).fill(false);
    if (segment === '**') {
      const last = i === rows - 1;
      for (let j = cols; j >= 0; j--)
        row[j] = last ? j < cols : (next[j] ?? false) || (j < cols && (row[j + 1] ?? false));
    } else {
      for (let j = cols - 1; j >= 0; j--)
        row[j] = (next[j + 1] ?? false) && nameMatches(segment, path[j] ?? '');
    }
    next = row;
  }
  return next[0] ?? false;
}

/** The path as the patterns see it: forward slashes, no leading `./` or `/`. */
export const normalizePath = (path: string): string =>
  path.replaceAll('\\', '/').replace(/^(?:\.?\/)+/, '');

/** A function telling whether a path matches any of the patterns. Patterns that cannot be used are ignored. */
export function pathMatcher(patterns: readonly string[]): (path: string) => boolean {
  const compiled = patterns.filter((p) => patternProblem(p) === undefined).map(compile);
  return (path) => {
    if (compiled.length === 0) return false;
    const normal = normalizePath(path);
    if (normal.length > MAX_PATH) return true;
    const segments = normal
      .toLowerCase()
      .split('/')
      .filter((s) => s !== '');
    return compiled.some((pattern) => matches(pattern, segments));
  };
}
