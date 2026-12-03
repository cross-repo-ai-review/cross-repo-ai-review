import path from 'node:path';
import { MAX_LOCKFILE_BYTES, type ManifestReader } from '../../../contracts/manifest-reader.js';
import { pathIn } from '../../../contracts/paths.js';
import type { RepoFiles } from '../../../contracts/repo-files.js';
import { parseBun } from './bun.js';
import { parseNpm } from './npm.js';
import { parsePnpm } from './pnpm.js';
import type { PackageResolver, ParsedLockfile } from './types.js';
import { isYarnClassic, parseYarnBerry, parseYarnClassic } from './yarn.js';

export type { LockfileKind, PackageResolver } from './types.js';

/** In the order tried when a directory holds more than one and the manifest does not say which is used. */
const LOCKFILES: readonly { file: string; manager: string }[] = [
  { file: 'pnpm-lock.yaml', manager: 'pnpm' },
  { file: 'yarn.lock', manager: 'yarn' },
  { file: 'bun.lock', manager: 'bun' },
  { file: 'package-lock.json', manager: 'npm' },
];
const BINARY_BUN = 'bun.lockb';
const BINARY_BUN_MESSAGE =
  'Bun’s binary lockfile (bun.lockb) cannot be read, so installed versions are unknown; Bun 1.2 and later write a text bun.lock, and `bun install --save-text-lockfile` converts it';

function parserFor(file: string, text: string): ParsedLockfile {
  if (file.endsWith('pnpm-lock.yaml')) return parsePnpm(text);
  if (file.endsWith('bun.lock')) return parseBun(text);
  if (file.endsWith('package-lock.json')) return parseNpm(text);
  return isYarnClassic(text) ? parseYarnClassic(text) : parseYarnBerry(text);
}

/**
 * The installed versions a repo's lockfiles record (architecture: Stack detection, Package
 * managers). Each lockfile is read and parsed once per scan, whatever number of packages ask.
 * A package uses the lockfile nearest to it going up to the repo root, so a workspace package
 * finds the monorepo's. Lockfiles are untrusted text: parsed as data, size-limited, and a file
 * that cannot be read is a problem on the scan, never an error.
 */
export class Lockfiles {
  private readonly parsed = new Map<string, Promise<ParsedLockfile | undefined>>();
  private readonly reportedBinary = new Set<string>();

  constructor(
    private readonly files: ReadonlySet<string>,
    private readonly reader: ManifestReader,
  ) {}

  /**
   * The resolver for the package in `dir`, or undefined when no readable lockfile covers it.
   * `packageManager` is the manifest's field (`pnpm@9.1.0`), which decides between several.
   */
  async resolverFor(dir: string, packageManager?: string): Promise<PackageResolver | undefined> {
    const preferred = packageManager?.split('@')[0];
    for (const lockDir of ancestors(dir)) {
      const present = LOCKFILES.filter(({ file }) => this.files.has(pathIn(lockDir, file)));
      if (present.length === 0 && this.files.has(pathIn(lockDir, BINARY_BUN))) {
        this.reportBinary(pathIn(lockDir, BINARY_BUN));
        return undefined;
      }
      if (present.length === 0) continue;
      const chosen = present.find((l) => l.manager === preferred) ?? present[0];
      if (chosen === undefined) continue;
      const lock = await this.parse(pathIn(lockDir, chosen.file));
      return lock?.forPackage(relative(lockDir, dir));
    }
    return undefined;
  }

  private parse(file: string): Promise<ParsedLockfile | undefined> {
    let pending = this.parsed.get(file);
    if (pending === undefined) {
      pending = this.read(file);
      this.parsed.set(file, pending);
    }
    return pending;
  }

  private async read(file: string): Promise<ParsedLockfile | undefined> {
    const text = await this.reader.text(file, MAX_LOCKFILE_BYTES);
    if (text === undefined) return undefined;
    try {
      return parserFor(file, text);
    } catch (error) {
      this.reader.problems.push({
        path: file,
        message: `Could not parse lockfile: ${error instanceof Error ? error.message : String(error)}`,
      });
      return undefined;
    }
  }

  private reportBinary(file: string): void {
    if (this.reportedBinary.has(file)) return;
    this.reportedBinary.add(file);
    this.reader.problems.push({ path: file, message: BINARY_BUN_MESSAGE });
  }
}

const cache = new WeakMap<RepoFiles, Lockfiles>();

/** The repo's lockfiles, shared by stack detection and the extractors so each is parsed once. */
export function lockfilesFor(reader: ManifestReader, files: ReadonlySet<string>): Lockfiles {
  let found = cache.get(reader.repo);
  if (found === undefined) {
    found = new Lockfiles(files, reader);
    cache.set(reader.repo, found);
  }
  return found;
}

/** `apps/web/ui` → [`apps/web/ui`, `apps/web`, `apps`, `.`]. */
function ancestors(dir: string): string[] {
  const found: string[] = [];
  for (let current = dir; current !== '.' && current !== ''; current = path.posix.dirname(current))
    found.push(current);
  found.push('.');
  return found;
}

/** `dir` relative to `base`, with '.' for the same directory. */
function relative(base: string, dir: string): string {
  return base === '.' ? dir : dir === base ? '.' : dir.slice(base.length + 1);
}
