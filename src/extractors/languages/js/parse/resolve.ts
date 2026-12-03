import { builtinModules } from 'node:module';
import path from 'node:path';
import type { AliasesByDir, PathAlias } from './tsconfig.js';

/** Where an import specifier points. The linker turns `package` targets into other repos. */
export type ImportTarget =
  | { kind: 'file'; file: string }
  | { kind: 'package'; name: string; subpath?: string }
  | { kind: 'builtin'; name: string }
  | { kind: 'unresolved'; specifier: string; reason: 'missing-file' | 'outside-repo' };

const BUILTINS: ReadonlySet<string> = new Set(builtinModules);
const EXTENSIONS = [
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.vue',
  '.svelte',
  '.json',
];
// ESM TypeScript imports `./x.js` for a file written as `x.ts`.
const SOURCE_FOR_EMITTED: Readonly<Record<string, readonly string[]>> = {
  '.js': ['.ts', '.tsx'],
  '.jsx': ['.tsx'],
  '.mjs': ['.mts'],
  '.cjs': ['.cts'],
};

/**
 * Resolves import specifiers inside one checked-out repo, using only its file list and the
 * aliases it declares. Nothing is installed, so bare specifiers become `package` targets.
 */
export class ImportResolver {
  constructor(
    private readonly files: ReadonlySet<string>,
    private readonly aliasesByDir: AliasesByDir = new Map(),
  ) {}

  resolve(specifier: string, fromFile: string): ImportTarget {
    // Bundlers allow query suffixes such as `./icon.svg?url` or `./data.json?raw`.
    const spec = specifier.replace(/[?#].*$/, '');
    if (spec.startsWith('node:') || BUILTINS.has(spec))
      return { kind: 'builtin', name: spec.replace(/^node:/, '') };
    if (spec.startsWith('.') || spec.startsWith('/')) {
      // `/src/x` is root-relative in Vite and webpack, not an absolute path on disk.
      const from = spec.startsWith('/') ? '.' : path.posix.dirname(fromFile);
      const base = path.posix.normalize(path.posix.join(from, spec.replace(/^\/+/, '')));
      if (!insideRepo(base)) return { kind: 'unresolved', specifier, reason: 'outside-repo' };
      const file = this.findFile(base);
      return file === undefined
        ? { kind: 'unresolved', specifier, reason: 'missing-file' }
        : { kind: 'file', file };
    }
    const aliased = this.resolveAlias(spec, fromFile);
    return aliased ?? packageTarget(spec);
  }

  /** Tries the nearest config's aliases, most specific pattern first, like TypeScript does. */
  private resolveAlias(spec: string, fromFile: string): ImportTarget | undefined {
    for (const alias of sortBySpecificity(this.nearestAliases(fromFile))) {
      const wildcard = matchPattern(alias.pattern, spec);
      if (wildcard === undefined) continue;
      for (const target of alias.targets) {
        const file = this.findFile(target.replace('*', wildcard));
        if (file !== undefined) return { kind: 'file', file };
      }
      // A miss falls through to the next alias and then to packages, as in TypeScript.
    }
    return undefined;
  }

  private nearestAliases(fromFile: string): readonly PathAlias[] {
    for (let dir = path.posix.dirname(fromFile); ; dir = path.posix.dirname(dir)) {
      const aliases = this.aliasesByDir.get(dir);
      if (aliases !== undefined) return aliases;
      if (dir === '.' || dir === '/' || dir === '') return [];
    }
  }

  private findFile(base: string): string | undefined {
    if (this.files.has(base)) return base;
    const ext = path.posix.extname(base);
    for (const sourceExt of SOURCE_FOR_EMITTED[ext] ?? []) {
      const source = base.slice(0, -ext.length) + sourceExt;
      if (this.files.has(source)) return source;
    }
    const candidates = [
      ...EXTENSIONS.map((e) => base + e),
      ...EXTENSIONS.map((e) => `${base}/index${e}`),
    ];
    return candidates.find((c) => this.files.has(c));
  }
}

function matchPattern(pattern: string, spec: string): string | undefined {
  const star = pattern.indexOf('*');
  if (star === -1) return pattern === spec ? '' : undefined;
  const prefix = pattern.slice(0, star);
  const suffix = pattern.slice(star + 1);
  if (
    spec.length < prefix.length + suffix.length ||
    !spec.startsWith(prefix) ||
    !spec.endsWith(suffix)
  )
    return undefined;
  return spec.slice(prefix.length, spec.length - suffix.length);
}

function sortBySpecificity(aliases: readonly PathAlias[]): PathAlias[] {
  const prefixLength = (a: PathAlias) =>
    a.pattern.includes('*') ? a.pattern.indexOf('*') : Infinity;
  return [...aliases].sort((a, b) => prefixLength(b) - prefixLength(a));
}

// npm names: lower-case letters, digits and `._~-`, optionally scoped. Old packages may use capitals.
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/i;

/** `~/components/x`, `@/util` and `#components` are build-tool aliases, not npm packages. */
export function isPackageName(name: string): boolean {
  return PACKAGE_NAME.test(name);
}

function packageTarget(spec: string): ImportTarget {
  const parts = spec.split('/');
  const nameParts = spec.startsWith('@') ? 2 : 1;
  const name = parts.slice(0, nameParts).join('/');
  const subpath = parts.slice(nameParts).join('/');
  return subpath === '' ? { kind: 'package', name } : { kind: 'package', name, subpath };
}

function insideRepo(file: string): boolean {
  return file !== '..' && !file.startsWith('../') && !path.posix.isAbsolute(file);
}
