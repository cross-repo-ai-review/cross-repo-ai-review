import type { Db } from 'mongodb';
import { z } from 'zod';
import { COLLECTIONS, DOCUMENT_SCHEMA_VERSION } from '../db/collections.js';

const issue = z.object({ path: z.string().max(300), message: z.string().max(400) });

/** What the last read of `.cross-repo-ai-review.yml` on the tracked branch found. */
const fileSchema = z.object({
  /** `absent`: no file there. `invalid`: there, but with errors, so it is not used. */
  state: z.enum(['absent', 'valid', 'invalid']),
  /** The tracked branch's head the file was read at. */
  commitSha: z.string().max(80),
  hash: z.string().max(100).optional(),
  readAt: z.date(),
  errors: z.array(issue).max(50),
  warnings: z.array(issue).max(50),
  /** The review settings the file gives, by registry key (dots written as colons). */
  values: z.record(z.string(), z.unknown()),
});

const overrideSchema = z.object({
  values: z.record(z.string(), z.unknown()),
  updatedAt: z.date(),
  updatedBy: z.string().max(200),
});

const docSchema = z.object({
  schemaVersion: z.literal(DOCUMENT_SCHEMA_VERSION),
  _id: z.string(),
  file: fileSchema.optional(),
  override: overrideSchema.optional(),
});

export interface ConfigIssue {
  path: string;
  message: string;
}
export interface RepoFileState {
  state: 'absent' | 'valid' | 'invalid';
  commitSha: string;
  hash?: string;
  readAt: Date;
  errors: ConfigIssue[];
  warnings: ConfigIssue[];
  values: Record<string, unknown>;
}
export interface RepoConfigDoc {
  file?: RepoFileState;
  override?: { values: Record<string, unknown>; updatedAt: Date; updatedBy: string };
}

/** `gate.mode` is kept as `gate:mode`, because a dot in a field name is a path in MongoDB. */
const encode = (key: string) => key.replaceAll('.', ':');
const decode = (field: string) => field.replaceAll(':', '.');
const decoded = (values: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(values).map(([k, v]) => [decode(k), v]));

/**
 * The review settings of one repo that are not the platform's: what its file on the tracked branch
 * gave when last read, and what an admin set for it in the UI. One document per repo,
 * with the two parts written separately, so a scan refreshing the file never overwrites an admin's
 * change.
 */
export class RepoConfigStore {
  constructor(private readonly db: Db) {}

  async get(repoId: string): Promise<RepoConfigDoc> {
    const found = await this.collection().findOne({ _id: repoId as never });
    if (found === null) return {};
    const doc = docSchema.parse(found);
    return {
      ...(doc.file !== undefined && {
        file: { ...doc.file, values: decoded(doc.file.values) },
      }),
      ...(doc.override !== undefined && {
        override: { ...doc.override, values: decoded(doc.override.values) },
      }),
    };
  }

  async setFile(repoId: string, file: RepoFileState): Promise<void> {
    const values = Object.fromEntries(Object.entries(file.values).map(([k, v]) => [encode(k), v]));
    await this.collection().updateOne(
      { _id: repoId as never },
      {
        $set: { file: { ...file, values } },
        $setOnInsert: { schemaVersion: DOCUMENT_SCHEMA_VERSION },
      },
      { upsert: true },
    );
  }

  /** Sets the keys in `set` and removes the keys in `unset` from the repo's override, in one write. */
  async changeOverride(
    repoId: string,
    changes: { set: Record<string, unknown>; unset: readonly string[] },
    by: string,
    now = new Date(),
  ): Promise<void> {
    const set = Object.fromEntries(
      Object.entries(changes.set).map(([k, v]) => [`override.values.${encode(k)}`, v]),
    );
    const unset = Object.fromEntries(
      changes.unset.map((k) => [`override.values.${encode(k)}`, '']),
    );
    await this.collection().updateOne(
      { _id: repoId as never },
      {
        $set: { ...set, 'override.updatedAt': now, 'override.updatedBy': by },
        ...(changes.unset.length > 0 && { $unset: unset }),
        $setOnInsert: { schemaVersion: DOCUMENT_SCHEMA_VERSION },
      },
      { upsert: true },
    );
  }

  async remove(repoId: string): Promise<void> {
    await this.collection().deleteOne({ _id: repoId as never });
  }

  private collection() {
    return this.db.collection(COLLECTIONS.repoConfigs);
  }
}
