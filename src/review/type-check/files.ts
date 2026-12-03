import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

const SOURCES = { ts: /\.(?:tsx?|jsx?|mts|cts)$/, py: /\.pyi?$/ } as const;
const KEEP = new Set(['package.json', 'tsconfig.json']);
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'out',
  'coverage',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  '__pycache__',
  '.venv',
  'venv',
  'site-packages',
]);

export interface PackageFiles {
  /** Repo-relative path to text. */
  files: Record<string, string>;
  /** True when the limits stopped the read before every file was in. */
  truncated: boolean;
}

/**
 * The TypeScript and JavaScript files (or the Python files) of one package of a checkout, with its
 * `package.json` and `tsconfig.json`, for a type-check. Build output and dependencies are left out,
 * and a symbolic link is never followed, so nothing outside the checkout is read.
 */
export async function readPackageFiles(
  checkoutDir: string,
  packageDir: string,
  limits: { maxFiles: number; maxBytes: number } = { maxFiles: 3_000, maxBytes: 30_000_000 },
  language: keyof typeof SOURCES = 'ts',
): Promise<PackageFiles> {
  const SOURCE = SOURCES[language];
  const files: Record<string, string> = {};
  let count = 0;
  let bytes = 0;
  const state = { truncated: false };
  const walk = async (rel: string): Promise<void> => {
    if (state.truncated) return;
    const abs = path.join(checkoutDir, rel);
    const entries = await readdir(abs, { withFileTypes: true }).catch(() => []);
    // Past a limit, the next file trips the same check, so a sub-folder's stop ends this loop too.
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const child = rel === '.' ? entry.name : path.posix.join(rel, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.')) await walk(child);
        continue;
      }
      if (!entry.isFile() || !(SOURCE.test(entry.name) || KEEP.has(entry.name))) continue;
      const info = await lstat(path.join(checkoutDir, child));
      if (count + 1 > limits.maxFiles || bytes + info.size > limits.maxBytes) {
        state.truncated = true;
        return;
      }
      files[child] = await readFile(path.join(checkoutDir, child), 'utf8');
      count += 1;
      bytes += info.size;
    }
  };
  await walk(path.posix.normalize(packageDir));
  return { files, truncated: state.truncated };
}
