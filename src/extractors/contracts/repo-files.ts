/** Outcome of reading one repo file; failures carry a reason instead of throwing. */
export type ReadResult =
  | { ok: true; text: string }
  | { ok: false; reason: 'missing' | 'too-large' | 'unreadable'; message: string };

/**
 * Read-only access to one checked-out repo. This is the only way packs and extractors see
 * files: they never import the file system, and cannot reach anything outside the repo.
 */
export interface RepoFiles {
  /** Every regular file in the repo, as POSIX paths relative to its root. */
  readonly files: ReadonlySet<string>;
  /** Reads a UTF-8 file listed in `files`; anything else is `missing`. */
  read(file: string, maxBytes: number): Promise<ReadResult>;
}
