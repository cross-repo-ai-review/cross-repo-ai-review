import type { Db } from 'mongodb';
import { z } from 'zod';
import { COLLECTIONS, DOCUMENT_SCHEMA_VERSION } from '../db/collections.js';

const DOCUMENT_ID = 'platform';

const docSchema = z.object({
  schemaVersion: z.literal(DOCUMENT_SCHEMA_VERSION),
  _id: z.literal(DOCUMENT_ID),
  /** Only the settings an admin changed, by encoded key (a field name cannot hold a dot). */
  values: z.record(z.string(), z.unknown()),
  updatedAt: z.date(),
  updatedBy: z.string().max(200),
});

export interface StoredSettings {
  /** The custom values, by setting key. Empty when nothing was changed. */
  values: Record<string, unknown>;
  updatedAt?: Date;
  updatedBy?: string;
}

/** `scan.concurrency` is kept as `scan:concurrency`, because a dot in a field name is a path in MongoDB. */
const encode = (key: string) => key.replaceAll('.', ':');
const decode = (field: string) => field.replaceAll(':', '.');

/**
 * The values an admin changed from the defaults: one document of overrides, never
 * a copy of every value, so a better default in a later release reaches everyone who did not
 * change that setting. Each key is written on its own, so two admins changing different settings
 * never overwrite each other.
 */
export class PlatformSettingsStore {
  constructor(private readonly db: Db) {}

  async get(): Promise<StoredSettings> {
    const found = await this.collection().findOne({ _id: DOCUMENT_ID as never });
    if (found === null) return { values: {} };
    const doc = docSchema.parse(found);
    return {
      values: Object.fromEntries(Object.entries(doc.values).map(([k, v]) => [decode(k), v])),
      updatedAt: doc.updatedAt,
      updatedBy: doc.updatedBy,
    };
  }

  /** Sets the keys in `set` and removes the keys in `unset`, in one write. */
  async change(
    changes: { set: Record<string, unknown>; unset: readonly string[] },
    by: string,
    now = new Date(),
  ): Promise<void> {
    const set = Object.fromEntries(
      Object.entries(changes.set).map(([k, v]) => [`values.${encode(k)}`, v]),
    );
    const unset = Object.fromEntries(changes.unset.map((k) => [`values.${encode(k)}`, '']));
    await this.collection().updateOne(
      { _id: DOCUMENT_ID as never },
      {
        $set: { ...set, updatedAt: now, updatedBy: by },
        ...(changes.unset.length > 0 && { $unset: unset }),
        $setOnInsert: { schemaVersion: DOCUMENT_SCHEMA_VERSION },
      },
      { upsert: true },
    );
  }

  private collection() {
    return this.db.collection(COLLECTIONS.platformSettings);
  }
}
