import path from 'node:path';
import { z } from 'zod';
import { pathIn } from '../../../../contracts/paths.js';
import type { JsSession } from '../../session.js';

/** A public entry of a package: `.` for `import 'pkg'`, `./icons` for `import 'pkg/icons'`. */
export interface EntryPoint {
  subpath: string;
  file: string;
  /** False when the entry was mapped from build output back to a source file (a guess). */
  exact: boolean;
}

const manifestSchema = z.object({
  name: z.string().optional(),
  main: z.string().optional(),
  module: z.string().optional(),
  types: z.string().optional(),
  typings: z.string().optional(),
  browser: z.unknown().optional(),
  exports: z.unknown().optional(),
});

// Build output is never scanned, so entries pointing there are mapped back to `src/`.
const BUILD_DIRS = /^(?:dist|build|lib|esm|cjs|es|out|types)\//;

/**
 * The package's name and its entry points, from `exports` (subpaths and conditions),
 * `main`, `module`, `types` and `browser`, falling back to `index` and `src/index`.
 */
export async function packageEntries(
  packageDir: string,
  session: JsSession,
): Promise<{ name: string | undefined; entries: EntryPoint[] }> {
  const manifestPath = pathIn(packageDir, 'package.json');
  if (!session.sources.files.has(manifestPath)) return { name: undefined, entries: [] };
  const manifest = await session.reader.validated(manifestPath, 'json', manifestSchema);
  if (manifest === undefined) return { name: undefined, entries: [] };

  const candidates = new Map<string, string[]>();
  const push = (subpath: string, target: string) =>
    candidates.set(subpath, [...(candidates.get(subpath) ?? []), target]);
  for (const [subpath, targets] of exportTargets(manifest.exports))
    for (const t of targets) push(subpath, t);
  for (const field of [
    manifest.module,
    manifest.main,
    manifest.types,
    manifest.typings,
    typeof manifest.browser === 'string' ? manifest.browser : undefined,
  ]) {
    if (field !== undefined) push('.', field);
  }
  if (!candidates.has('.')) for (const fallback of ['./index', './src/index']) push('.', fallback);

  const entries: EntryPoint[] = [];
  for (const [subpath, targets] of [...candidates].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    const entry = resolveEntry(targets, packageDir, manifestPath, session);
    if (entry !== undefined) entries.push({ subpath, ...entry });
  }
  return { name: manifest.name, entries };
}

/** `exports` as subpath → candidate targets. Wildcard and excluded (`null`) subpaths are skipped. */
function exportTargets(exports: unknown): [string, string[]][] {
  if (exports === undefined || exports === null) return [];
  if (typeof exports === 'string' || Array.isArray(exports)) return [['.', leaves(exports)]];
  if (typeof exports !== 'object') return [];
  const entries = Object.entries(exports as Record<string, unknown>);
  const isSubpathMap = entries.some(([key]) => key.startsWith('.'));
  if (!isSubpathMap) return [['.', leaves(exports)]];
  return entries
    .filter(([key, value]) => key.startsWith('.') && !key.includes('*') && value !== null)
    .map(([key, value]) => [key === '.' ? '.' : key.replace(/\/$/, ''), leaves(value)]);
}

/** Every target path in a conditions object, in the order written (types, import, default, …). */
function leaves(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(leaves);
  if (value !== null && typeof value === 'object')
    return Object.values(value as Record<string, unknown>).flatMap(leaves);
  return [];
}

function resolveEntry(
  targets: readonly string[],
  packageDir: string,
  manifestPath: string,
  session: JsSession,
): { file: string; exact: boolean } | undefined {
  const resolve = (target: string) => {
    const relative = target.startsWith('.') ? target : `./${target}`;
    const result = session.resolver.resolve(relative, manifestPath);
    return result.kind === 'file' ? result.file : undefined;
  };
  for (const target of targets) {
    const file = resolve(target);
    if (file !== undefined) return { file, exact: true };
  }
  for (const target of targets) {
    const normalised = path.posix.normalize(target.replace(/^\.\//, ''));
    if (!BUILD_DIRS.test(normalised)) continue;
    // `svelte-package` and similar tools build `src/lib` into `dist`.
    for (const root of ['src/', 'src/lib/']) {
      const source = normalised.replace(BUILD_DIRS, root).replace(/\.d\.[cm]?ts$/, '');
      const file = resolve(source);
      if (file !== undefined && file.startsWith(packageDir === '.' ? '' : `${packageDir}/`))
        return { file, exact: false };
    }
  }
  return undefined;
}
