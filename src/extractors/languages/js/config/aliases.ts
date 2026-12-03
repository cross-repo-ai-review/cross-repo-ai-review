import path from 'node:path';
import type { AliasesByDir, PathAlias } from '../parse/tsconfig.js';
import { asString, getPath, type StaticValue } from '../static/values.js';
import type { BundlerConfig } from './bundler-config.js';

// Rsbuild keeps aliases under `source.alias`; the others under `resolve.alias`.
const ALIAS_KEYS = ['resolve.alias', 'source.alias'];

/**
 * Turns bundler `alias` settings into import-resolver aliases for the config's directory.
 * Aliases from every mode are kept, since an import may be built in either.
 */
export function bundlerAliases(configs: readonly BundlerConfig[]): AliasesByDir {
  const result: AliasesByDir = new Map();
  for (const config of configs) {
    const dir = path.posix.dirname(config.file);
    // webpack also accepts an array of configs.
    const values = config.value.type === 'array' ? config.value.items : [config.value];
    for (const value of values) {
      for (const key of ALIAS_KEYS) addAliases(result, dir, getPath(value, key));
    }
  }
  return result;
}

/** Combines alias maps; for each directory, earlier maps take precedence. */
export function mergeAliases(...maps: readonly AliasesByDir[]): AliasesByDir {
  const merged: AliasesByDir = new Map();
  for (const map of maps) {
    for (const [dir, aliases] of map) merged.set(dir, [...(merged.get(dir) ?? []), ...aliases]);
  }
  return merged;
}

function addAliases(result: AliasesByDir, dir: string, alias: StaticValue | undefined): void {
  if (alias === undefined) return;
  const pairs: [string, StaticValue][] = [];
  if (alias.type === 'object') pairs.push(...alias.entries);
  // Vite also takes `[{ find, replacement }]`; regular-expression `find`s are skipped.
  if (alias.type === 'array') {
    for (const item of alias.items) {
      const find = asString(getPath(item, 'find'));
      const replacement = getPath(item, 'replacement');
      if (find !== undefined && replacement !== undefined) pairs.push([find, replacement]);
    }
  }
  const existing = result.get(dir) ?? [];
  for (const [find, replacement] of pairs) {
    const target = targetPath(replacement, dir);
    if (target === undefined) continue;
    for (const entry of toPathAliases(find, target)) {
      if (
        !existing.some(
          (e) => e.pattern === entry.pattern && e.targets.join() === entry.targets.join(),
        )
      ) {
        existing.push(entry);
      }
    }
  }
  if (existing.length > 0) result.set(dir, existing);
}

/** Only aliases that point at files in the repo matter here; package rewrites are skipped. */
function targetPath(value: StaticValue, dir: string): string | undefined {
  if (value.type === 'path') return value.path;
  const text = asString(value);
  if (
    text === undefined ||
    !(text.startsWith('./') || text.startsWith('../') || text.startsWith('/'))
  ) {
    return undefined;
  }
  // `/src` is relative to the bundler's root, which is the config's directory.
  const resolved = path.posix.normalize(path.posix.join(dir, text.replace(/^\/+/, '')));
  return resolved === '..' || resolved.startsWith('../') ? undefined : resolved;
}

/** `@` matches `@` itself and `@/…`; a trailing `$` (webpack) means an exact match only. */
function toPathAliases(find: string, target: string): PathAlias[] {
  if (find.endsWith('$')) return [{ pattern: find.slice(0, -1), targets: [target] }];
  return [
    { pattern: find, targets: [target] },
    { pattern: `${find}/*`, targets: [`${target}/*`] },
  ];
}
