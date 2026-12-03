import type { FileClass } from '../contracts/file-class.js';
import type { RepoFiles } from '../contracts/repo-files.js';
import { isCommentLine, namesIn } from '../../lib/name-tokens.js';

/** Where a name is written. */
export interface NamePlace {
  path: string;
  line: number;
}

/** The names of one repo version: per name, its first places, and whether there were more. */
export interface NameIndex {
  names: Map<string, { places: NamePlace[]; more: boolean }>;
  /** The per-version cap was reached: names after it are not indexed. */
  cut: boolean;
}

export const MAX_PLACES_PER_NAME = 20;
export const MAX_PLACES_PER_VERSION = 300_000;
const MAX_FILE_BYTES = 1024 * 1024;

// Folders whose files are built, vendored or copied, not written by the repo's people.
const SKIPPED_DIRS = new Set([
  'node_modules',
  'vendor',
  'dist',
  'build',
  'out',
  'coverage',
  '.git',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.cache',
  'target',
  'generated',
  '__generated__',
  '__pycache__',
  '.venv',
  'venv',
  'site-packages',
]);
const LOCKFILES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'poetry.lock',
  'Pipfile.lock',
  'uv.lock',
  'Cargo.lock',
  'go.sum',
  'composer.lock',
  'Gemfile.lock',
]);
// Binaries, maps and minified code, and documentation: nothing that runs depends on a README.
const SKIPPED_FILE =
  /\.(?:png|jpe?g|gif|webp|ico|bmp|svg|pdf|zip|gz|tgz|tar|jar|woff2?|ttf|otf|eot|mp[34]|mov|wav|webm|wasm|so|dylib|dll|exe|bin|lockb|map|md|mdx|markdown|txt|rst|adoc)$|\.min\.(?:js|css)$/i;

/** Whether a repo file's names are indexed: written by the repo, shipped, and text. */
export function isIndexed(path: string, fileClass: FileClass): boolean {
  if (fileClass !== 'production') return false;
  const parts = path.split('/');
  if (parts.some((p) => SKIPPED_DIRS.has(p))) return false;
  const base = parts[parts.length - 1] ?? '';
  return !LOCKFILES.has(base) && !SKIPPED_FILE.test(base);
}

/**
 * The names a repo's text files use, with where. Files are read in path order,
 * so the same commit always gives the same index. A name keeps its first `MAX_PLACES_PER_NAME`
 * places; past `MAX_PLACES_PER_VERSION` places in all, the rest of the repo is not indexed and
 * the index says so. A file that cannot be read, or that holds a NUL byte, is skipped.
 */
export async function buildNameIndex(
  repo: RepoFiles,
  classify: (path: string) => FileClass,
  options: { signal?: AbortSignal; maxPerName?: number; maxPerVersion?: number } = {},
): Promise<NameIndex> {
  const perName = options.maxPerName ?? MAX_PLACES_PER_NAME;
  const perVersion = options.maxPerVersion ?? MAX_PLACES_PER_VERSION;
  const names = new Map<string, { places: NamePlace[]; more: boolean }>();
  let total = 0;
  for (const path of [...repo.files].sort()) {
    if (options.signal?.aborted === true) return { names, cut: true };
    if (!isIndexed(path, classify(path))) continue;
    const read = await repo.read(path, MAX_FILE_BYTES);
    if (!read.ok || read.text.includes('\u0000')) continue;
    const lines = read.text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (isCommentLine(lines[i] ?? '')) continue;
      for (const name of namesIn(lines[i] ?? '')) {
        let entry = names.get(name);
        if (entry === undefined) {
          entry = { places: [], more: false };
          names.set(name, entry);
        }
        if (entry.places.length >= perName) {
          entry.more = true;
          continue;
        }
        if (total >= perVersion) return { names, cut: true };
        entry.places.push({ path, line: i + 1 });
        total += 1;
      }
    }
  }
  return { names, cut: false };
}
