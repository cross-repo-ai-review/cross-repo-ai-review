import { MongoServerError, type Db } from 'mongodb';
import { z } from 'zod';
import { COLLECTIONS, DOCUMENT_SCHEMA_VERSION } from '../db/collections.js';
import { runMigrations } from '../db/migrations/index.js';
import { AppError, ValidationError } from '../lib/errors.js';
import { containing, sortBy, type SortOrder } from '../lib/list-query.js';
import type { SecretStore } from '../secrets/store.js';
import { createProvider } from './index.js';
import { providerConfigSchema, type ModelProvider } from './types.js';

const DUPLICATE_KEY = 11000;
const MAX_PROVIDERS = 200;
/** Short enough that `provider-<name>` fits the secret store's 64 characters. */
export const providerNameSchema = z.string().regex(/^[a-z][a-z0-9-]{0,54}$/);
export const secretNameOf = (provider: string) => `provider-${provider}`;

/** The agent roles a provider can serve (architecture: Model providers, Role mapping). */
export const PROVIDER_ROLES = ['reasoning', 'summary', 'extraction'] as const;
export type ProviderRole = (typeof PROVIDER_ROLES)[number];

/** What an admin gives for a provider: the connection fields, never the credential. */
const connectionSchema = providerConfigSchema.omit({ name: true, credential: true });

export const providerDocSchema = connectionSchema.extend({
  schemaVersion: z.literal(DOCUMENT_SCHEMA_VERSION),
  name: providerNameSchema,
  enabled: z.boolean(),
  /** Set exactly when `dataLocation` is `external`: who agreed that code may leave the network, and when. */
  acknowledgedBy: z.string().min(1).optional(),
  acknowledgedAt: z.date().optional(),
  createdAt: z.date(),
  updatedAt: z.date(),
  updatedBy: z.string().optional(),
});
export type ProviderDoc = z.infer<typeof providerDocSchema>;

export const rolesSchema = z
  .object({
    reasoning: providerNameSchema.optional(),
    summary: providerNameSchema.optional(),
    extraction: providerNameSchema.optional(),
    fallback: providerNameSchema.optional(),
  })
  .strict();
export type ProviderRoles = z.infer<typeof rolesSchema>;

export class ProviderExistsError extends AppError {
  constructor(name: string) {
    super(
      'PROVIDER_EXISTS',
      `A provider named ${name} already exists; remove it first to change it`,
      409,
    );
  }
}
export class ProviderNotFoundError extends AppError {
  constructor(name: string) {
    super('PROVIDER_NOT_FOUND', `No provider named ${name}`, 404);
  }
}
export class ProviderNotAcknowledgedError extends AppError {
  constructor(name: string) {
    super(
      'PROVIDER_EXTERNAL_NOT_ACKNOWLEDGED',
      `${name} is marked external, so code would leave the network; an admin must acknowledge that when adding it`,
      422,
    );
  }
}
export class ProviderInUseError extends AppError {
  constructor(name: string, roles: string[]) {
    super(
      'PROVIDER_IN_USE',
      `${name} is mapped to ${roles.join(', ')}; map those roles elsewhere first`,
      409,
    );
  }
}

export type NewProvider = z.input<typeof connectionSchema> & {
  name: string;
  /** The API key or token. Stored encrypted, write-only. */
  credential?: string;
  /** The admin agrees that code will leave the network. Required for `external`. */
  acknowledgeExternal?: boolean;
};

/**
 * The model providers an admin has set up (architecture: Model providers). Credentials go to the
 * encrypted secret store, never into the provider document. A provider cannot be edited: its
 * address is what an admin acknowledged, so changing it means removing it and adding it again.
 */
export const PROVIDER_SORTS = [
  'name',
  'type',
  'model',
  'dataLocation',
  'status',
  'updatedAt',
] as const;
export type ProviderSort = (typeof PROVIDER_SORTS)[number];
/** `status` sorts by whether the provider is enabled. */
const PROVIDER_SORT_FIELDS: Record<ProviderSort, string> = {
  name: 'name',
  type: 'type',
  model: 'model',
  dataLocation: 'dataLocation',
  status: 'enabled',
  updatedAt: 'updatedAt',
};

export class ProviderSettings {
  private constructor(
    private readonly db: Db,
    private readonly secrets: SecretStore,
  ) {}

  static async open(db: Db, secrets: SecretStore): Promise<ProviderSettings> {
    await runMigrations(db);
    return new ProviderSettings(db, secrets);
  }

  async add(input: NewProvider, actor: string, now = new Date()): Promise<ProviderDoc> {
    const { name: rawName, credential, acknowledgeExternal, ...rest } = input;
    const name = providerNameSchema.parse(rawName);
    const fields = connectionSchema.parse(rest);
    // The adapter's own requirements, checked now so a provider that could never work is not stored.
    providerConfigSchema.parse({
      ...fields,
      name,
      ...(credential !== undefined && { credential }),
    });
    if (fields.type === 'openai-compatible' && fields.baseUrl === undefined)
      throw new ValidationError(['baseUrl: an OpenAI-compatible provider needs one']);
    if (fields.type === 'anthropic' && credential === undefined)
      throw new ValidationError(['credential: the Anthropic API needs one']);
    if (fields.dataLocation === 'external' && acknowledgeExternal !== true)
      throw new ProviderNotAcknowledgedError(name);

    const doc = providerDocSchema.parse({
      ...fields,
      schemaVersion: DOCUMENT_SCHEMA_VERSION,
      name,
      enabled: true,
      ...(fields.dataLocation === 'external' && { acknowledgedBy: actor, acknowledgedAt: now }),
      createdAt: now,
      updatedAt: now,
      updatedBy: actor,
    });
    try {
      await this.providers().insertOne({ ...doc });
    } catch (error) {
      if (error instanceof MongoServerError && error.code === DUPLICATE_KEY)
        throw new ProviderExistsError(name);
      throw error;
    }
    if (credential !== undefined) {
      try {
        await this.secrets.put(secretNameOf(name), credential, {
          actor,
          metadata: { kind: 'provider-credential', provider: name },
        });
      } catch (error) {
        // A provider without the key it needs would only fail later; leave nothing behind.
        await this.providers().deleteOne({ name });
        throw error;
      }
    }
    return doc;
  }

  async get(name: string): Promise<ProviderDoc | undefined> {
    const doc = await this.providers().findOne({ name }, { projection: { _id: 0 } });
    return doc === null ? undefined : providerDocSchema.parse(doc);
  }

  /** Whether a credential is stored for the provider; never the value. */
  async hasCredential(name: string): Promise<boolean> {
    return (await this.secrets.info(secretNameOf(name))) !== undefined;
  }

  /**
   * Providers by name, `limit` at a time, starting after the name `after`. An installation has a
   * handful, so the default shows them all; the page size exists so the API never reads unbounded.
   */
  async list(options: { limit?: number; after?: string } = {}): Promise<ProviderDoc[]> {
    const docs = await this.providers()
      .find(options.after === undefined ? {} : { name: { $gt: options.after } }, {
        projection: { _id: 0 },
      })
      .sort({ name: 1 })
      .limit(Math.min(options.limit ?? MAX_PROVIDERS, MAX_PROVIDERS))
      .toArray();
    return docs.map((d) => providerDocSchema.parse(d));
  }

  /**
   * Providers matching `q` (a part of the name or the model), `limit` of them from row `offset`, in
   * the order asked (ties by name), with how many match in all.
   */
  async page(options: {
    limit: number;
    offset: number;
    q?: string;
    sort?: ProviderSort;
    order?: SortOrder;
  }): Promise<{ items: ProviderDoc[]; total: number }> {
    const re = options.q === undefined ? undefined : containing(options.q);
    const filter = re === undefined ? {} : { $or: [{ name: re }, { model: re }] };
    const docs = await this.providers()
      .find(filter, { projection: { _id: 0 } })
      .sort(sortBy(PROVIDER_SORT_FIELDS[options.sort ?? 'name'], 'name', options.order))
      .skip(options.offset)
      .limit(options.limit)
      .toArray();
    return {
      items: docs.map((d) => providerDocSchema.parse(d)),
      total: await this.providers().countDocuments(filter),
    };
  }

  async setEnabled(
    name: string,
    enabled: boolean,
    actor: string,
    now = new Date(),
  ): Promise<ProviderDoc> {
    const doc = await this.providers().findOneAndUpdate(
      { name },
      { $set: { enabled, updatedAt: now, updatedBy: actor } },
      { returnDocument: 'after', projection: { _id: 0 } },
    );
    if (doc === null) throw new ProviderNotFoundError(name);
    return providerDocSchema.parse(doc);
  }

  /** Removes a provider and its credential. Refused while a role uses it. */
  async remove(name: string): Promise<void> {
    const roles = await this.roles();
    const using = Object.entries(roles)
      .filter(([, provider]) => provider === name)
      .map(([role]) => role);
    if (using.length > 0) throw new ProviderInUseError(name, using);
    const result = await this.providers().deleteOne({ name });
    if (result.deletedCount === 0) throw new ProviderNotFoundError(name);
    await this.secrets.remove(secretNameOf(name));
  }

  async roles(): Promise<ProviderRoles> {
    const doc = await this.rolesCollection().findOne({ _id: 'roles' as never });
    if (doc === null) return {};
    const stored = doc as Record<string, unknown>;
    return rolesSchema.parse(
      Object.fromEntries([...PROVIDER_ROLES, 'fallback'].map((key) => [key, stored[key]])),
    );
  }

  /** Replaces the whole mapping. Every provider named must exist. */
  async setRoles(roles: ProviderRoles, actor: string, now = new Date()): Promise<ProviderRoles> {
    const checked = rolesSchema.parse(roles);
    const known = new Set((await this.list()).map((p) => p.name));
    const missing = Object.values(checked).filter((name) => !known.has(name));
    if (missing.length > 0) throw new ProviderNotFoundError(missing[0] ?? '');
    await this.rolesCollection().replaceOne(
      { _id: 'roles' as never },
      { _id: 'roles' as never, ...checked, updatedAt: now, updatedBy: actor },
      { upsert: true },
    );
    return checked;
  }

  /** Builds the adapter for a stored provider, with its credential. Does not check the consent gate. */
  async build(name: string, doFetch?: typeof fetch): Promise<ModelProvider> {
    const doc = await this.get(name);
    if (doc === undefined) throw new ProviderNotFoundError(name);
    const secret = secretNameOf(name);
    const credential =
      (await this.secrets.info(secret)) === undefined ? undefined : await this.secrets.get(secret);
    // Parsing with the connection schema drops the bookkeeping fields, leaving what the adapter takes.
    const fields = connectionSchema.parse(doc);
    return createProvider(
      providerConfigSchema.parse({
        ...fields,
        name: doc.name,
        ...(credential !== undefined && { credential }),
      }),
      doFetch,
    );
  }

  private providers() {
    return this.db.collection(COLLECTIONS.providers);
  }
  private rolesCollection() {
    return this.db.collection(COLLECTIONS.providerRoles);
  }
}
