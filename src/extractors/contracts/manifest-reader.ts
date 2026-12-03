import { parse as parseToml } from 'smol-toml';
import { parse as parseYaml } from 'yaml';
import type { z } from 'zod';
import type { ScanProblem } from './problems.js';
import type { RepoFiles } from './repo-files.js';

// Manifests are small; anything larger is not a manifest worth trusting.
export const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
// Lockfiles are generated and grow with the dependency tree; a large monorepo's can pass 10 MB.
export const MAX_LOCKFILE_BYTES = 20 * 1024 * 1024;

export type ManifestFormat = 'json' | 'yaml' | 'toml';

/**
 * Reads and validates small text files (manifests, lockfiles, configs). Every failure is
 * recorded in `problems` instead of thrown, and each file is parsed at most once.
 */
export class ManifestReader {
  readonly problems: ScanProblem[] = [];
  private readonly cache = new Map<string, Promise<unknown>>();

  constructor(readonly repo: RepoFiles) {}

  async text(file: string, maxBytes = MAX_MANIFEST_BYTES): Promise<string | undefined> {
    const result = await this.repo.read(file, maxBytes);
    if (result.ok) return result.text;
    this.problems.push({
      path: file,
      message:
        result.reason === 'too-large'
          ? 'File is too large to read'
          : `Could not read file: ${result.message}`,
    });
    return undefined;
  }

  parsed(file: string, format: ManifestFormat): Promise<unknown> {
    let pending = this.cache.get(file);
    if (pending === undefined) {
      pending = this.parse(file, format);
      this.cache.set(file, pending);
    }
    return pending;
  }

  /** Validates parsed content; a mismatch is recorded as a problem instead of throwing. */
  async validated<T>(
    file: string,
    format: ManifestFormat,
    schema: z.ZodType<T>,
  ): Promise<T | undefined> {
    const data = await this.parsed(file, format);
    if (data === undefined) return undefined;
    const result = schema.safeParse(data);
    if (result.success) return result.data;
    this.problems.push({
      path: file,
      message: `Unexpected structure: ${result.error.issues[0]?.message ?? 'invalid'}`,
    });
    return undefined;
  }

  private async parse(file: string, format: ManifestFormat): Promise<unknown> {
    const text = await this.text(file);
    if (text === undefined) return undefined;
    try {
      if (format === 'json') return JSON.parse(text) as unknown;
      return format === 'yaml' ? (parseYaml(text) as unknown) : parseToml(text);
    } catch (err) {
      this.problems.push({
        path: file,
        message: `Could not parse ${format}: ${err instanceof Error ? err.message : String(err)}`,
      });
      return undefined;
    }
  }
}
