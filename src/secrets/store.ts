import { MongoServerError, type Db } from 'mongodb';
import { z } from 'zod';
import { COLLECTIONS, DOCUMENT_SCHEMA_VERSION } from '../db/collections.js';
import { runMigrations } from '../db/migrations/index.js';
import { open, seal, type KeyRing, type Sealed } from './crypto.js';
import { SecretNotFoundError, SecretsKeyMissingError } from './errors.js';

const DUPLICATE_KEY = 11000;
const WRITE_OPTIONS = { ignoreUndefined: true } as const;

export const secretNameSchema = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);

const metadataSchema = z.record(z.string(), z.union([z.string(), z.number(), z.boolean()]));

const secretDocSchema = z.object({
  schemaVersion: z.literal(DOCUMENT_SCHEMA_VERSION),
  name: secretNameSchema,
  /** Counts writes, so a rotation never overwrites a secret that was replaced meanwhile. */
  version: z.number().int().min(1),
  keyId: z.string(),
  nonce: z.string(),
  ciphertext: z.string(),
  tag: z.string(),
  /** Facts about the secret that are safe to show (an app id, a key fingerprint), never the secret. */
  metadata: metadataSchema,
  createdAt: z.date(),
  updatedAt: z.date(),
  updatedBy: z.string().optional(),
});
type SecretDoc = z.infer<typeof secretDocSchema>;

/** What anyone may see of a secret. The value is only ever returned by `get`, to code that uses it. */
export interface SecretInfo {
  name: string;
  version: number;
  metadata: Record<string, string | number | boolean>;
  updatedAt: Date;
  updatedBy?: string;
  /** False while the secret is still encrypted with an older key and waits for `rotate`. */
  encryptedWithCurrentKey: boolean;
}

export interface PutOptions {
  metadata?: Record<string, string | number | boolean>;
  /** Who set it, for the audit log. */
  actor?: string;
}

/**
 * Secrets kept in MongoDB, encrypted at rest (architecture: Security, Secrets). The key lives
 * outside the database, so reading the database alone reveals nothing. Values are write-only for
 * everyone but the code that uses them: `info` and `list` return metadata, never the value.
 */
export interface SecretStoreOptions {
  /** Clock for the times kept with a secret. */
  now?: () => Date;
  /** For tests: runs after a rotation has re-encrypted a secret and before it writes it back. */
  beforeRotateWrite?: (name: string) => Promise<void>;
}

export class SecretStore {
  private readonly now: () => Date;

  constructor(
    private readonly db: Db,
    private readonly ring: KeyRing | undefined,
    private readonly options: SecretStoreOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
  }

  /** Opens the store and applies the idempotent migrations (the unique key on the name). */
  static async open(
    db: Db,
    ring: KeyRing | undefined,
    options?: SecretStoreOptions,
  ): Promise<SecretStore> {
    await runMigrations(db);
    return new SecretStore(db, ring, options);
  }

  /** Saves or replaces a secret. */
  async put(name: string, value: string, options: PutOptions = {}): Promise<SecretInfo> {
    const ring = this.requireRing();
    const id = secretNameSchema.parse(name);
    const now = this.now();
    for (let attempt = 0; ; attempt += 1) {
      try {
        const doc = await this.secrets().findOneAndUpdate(
          { name: id },
          {
            $set: {
              ...seal(ring, id, value),
              metadata: options.metadata ?? {},
              updatedAt: now,
              ...(options.actor !== undefined && { updatedBy: options.actor }),
            },
            $inc: { version: 1 },
            $setOnInsert: { schemaVersion: DOCUMENT_SCHEMA_VERSION, name: id, createdAt: now },
          },
          { upsert: true, returnDocument: 'after', ...WRITE_OPTIONS },
        );
        return this.infoOf(secretDocSchema.parse(doc));
      } catch (error) {
        // Two first-ever writes raced to create the secret; the loser replaces it.
        if (!(error instanceof MongoServerError && error.code === DUPLICATE_KEY) || attempt >= 3)
          throw error;
      }
    }
  }

  /** The secret's value, for the code that uses it. Never log or return it. */
  async get(name: string): Promise<string> {
    const ring = this.requireRing();
    const doc = await this.find(name);
    if (doc === undefined) throw new SecretNotFoundError(name);
    return open(ring, name, doc);
  }

  /** Whether and how a secret is stored; needs no key. */
  async info(name: string): Promise<SecretInfo | undefined> {
    const doc = await this.find(name);
    return doc === undefined ? undefined : this.infoOf(doc);
  }

  async list(): Promise<SecretInfo[]> {
    const docs = await this.secrets().find().sort({ name: 1 }).toArray();
    return docs.map((d) => this.infoOf(secretDocSchema.parse(d)));
  }

  async remove(name: string): Promise<boolean> {
    const result = await this.secrets().deleteOne({ name });
    return result.deletedCount === 1;
  }

  /**
   * Re-encrypts every secret that is not under the current key, so an old key can be dropped.
   * A secret replaced while this runs is left as the newer write made it. `failed` names the
   * secrets that cannot be opened with any configured key.
   */
  async rotate(): Promise<{ rotated: number; failed: string[] }> {
    const ring = this.requireRing();
    let rotated = 0;
    const failed: string[] = [];
    const old = await this.secrets()
      .find({ keyId: { $ne: ring.current.id } })
      .toArray();
    for (const raw of old) {
      const doc = secretDocSchema.parse(raw);
      try {
        const value = open(ring, doc.name, doc);
        const sealed = seal(ring, doc.name, value);
        await this.options.beforeRotateWrite?.(doc.name);
        const result = await this.secrets().updateOne(
          { name: doc.name, version: doc.version, keyId: doc.keyId },
          { $set: sealed },
        );
        rotated += result.modifiedCount;
      } catch {
        failed.push(doc.name);
      }
    }
    return { rotated, failed };
  }

  private async find(name: string): Promise<SecretDoc | undefined> {
    const doc = await this.secrets().findOne({ name });
    return doc === null ? undefined : secretDocSchema.parse(doc);
  }

  private infoOf(doc: SecretDoc): SecretInfo {
    return {
      name: doc.name,
      version: doc.version,
      metadata: doc.metadata,
      updatedAt: doc.updatedAt,
      ...(doc.updatedBy !== undefined && { updatedBy: doc.updatedBy }),
      encryptedWithCurrentKey: this.ring?.current.id === doc.keyId,
    };
  }

  private requireRing(): KeyRing {
    if (this.ring === undefined) throw new SecretsKeyMissingError();
    return this.ring;
  }

  private secrets() {
    return this.db.collection(COLLECTIONS.secrets);
  }
}

export type { Sealed };
