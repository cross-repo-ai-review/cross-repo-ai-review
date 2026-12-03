import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { AppError } from '../../lib/errors.js';
import type { ReadResult, RepoFiles } from '../contracts/repo-files.js';

// Dependencies, build output and caches are never scanned (architecture: Stack detection).
export const IGNORED_DIRECTORIES: ReadonlySet<string> = new Set([
  '.git',
  'node_modules',
  'bower_components',
  'dist',
  'build',
  'out',
  'coverage',
  '.next',
  '.nuxt',
  '.output',
  '.svelte-kit',
  '.astro',
  '.angular',
  '.turbo',
  '.cache',
  '.parcel-cache',
  '__pycache__',
  '.venv',
  'venv',
  '.tox',
  '.mypy_cache',
  '.pytest_cache',
  '.ruff_cache',
  'site-packages',
]);

export const MAX_REPO_FILES = 200_000;

export class RepoTooLargeError extends AppError {
  constructor(limit: number) {
    super('REPO_TOO_LARGE', `Repository has more than ${limit} files`, 422);
  }
}

/**
 * Lists every regular file under `root` as a POSIX path relative to it, sorted.
 * Symbolic links are skipped: in a cloned repo they can point anywhere on the worker.
 */
export async function listRepoFiles(root: string, limit = MAX_REPO_FILES): Promise<string[]> {
  const files: string[] = [];
  const pending = [''];
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    const entries = await readdir(path.join(root, dir), { withFileTypes: true });
    for (const entry of entries) {
      const relative = dir === '' ? entry.name : `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!IGNORED_DIRECTORIES.has(entry.name)) pending.push(relative);
      } else if (entry.isFile()) {
        files.push(relative);
        if (files.length > limit) throw new RepoTooLargeError(limit);
      }
    }
  }
  return files.sort();
}

/**
 * The `RepoFiles` given to packs and extractors: reads only files in `files`, so no path,
 * symlink or `..` can reach outside the checked-out repo.
 */
export function createRepoFiles(root: string, files: Iterable<string>): RepoFiles {
  const listed: ReadonlySet<string> = new Set(files);
  return {
    files: listed,
    async read(file: string, maxBytes: number): Promise<ReadResult> {
      if (!listed.has(file))
        return { ok: false, reason: 'missing', message: 'not a file in this repo' };
      try {
        const fullPath = path.join(root, file);
        if ((await stat(fullPath)).size > maxBytes) {
          return { ok: false, reason: 'too-large', message: `larger than ${maxBytes} bytes` };
        }
        return { ok: true, text: await readFile(fullPath, 'utf8') };
      } catch (err) {
        return {
          ok: false,
          reason: 'unreadable',
          message: err instanceof Error ? err.message : String(err),
        };
      }
    },
  };
}

/** Lists a checked-out repo and returns read-only access to it. */
export async function openRepo(root: string, limit = MAX_REPO_FILES): Promise<RepoFiles> {
  return createRepoFiles(root, await listRepoFiles(root, limit));
}
