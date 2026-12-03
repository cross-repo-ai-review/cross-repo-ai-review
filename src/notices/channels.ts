import { createHash } from 'node:crypto';
import type { Db } from 'mongodb';
import { z } from 'zod';
import { COLLECTIONS, DOCUMENT_SCHEMA_VERSION } from '../db/collections.js';
import type { SecretStore } from '../secrets/store.js';
import { checkWebhookUrl, NOTICE_KINDS, type NoticeKind } from './webhook-url.js';

/**
 * Where a repo's webhook address is kept: encrypted and write-only, like every other secret. The
 * name is made from the repo id, which may hold characters a secret name cannot.
 */
export const secretNameOf = (repoId: string) =>
  `notice-${createHash('sha256').update(repoId).digest('hex').slice(0, 40)}`;

const docSchema = z.object({
  schemaVersion: z.literal(DOCUMENT_SCHEMA_VERSION),
  /** The repo whose owners are told. */
  _id: z.string(),
  kind: z.enum(NOTICE_KINDS),
  /** Which service host the webhook points at; the address itself is a secret and is never shown. */
  host: z.string().max(253),
  createdAt: z.date(),
  createdBy: z.string().max(200),
  updatedAt: z.date(),
  updatedBy: z.string().max(200),
  lastTest: z
    .object({
      ok: z.boolean(),
      by: z.string().max(200),
      at: z.date(),
      code: z.string().max(40).optional(),
    })
    .optional(),
});
export type NoticeChannelDoc = z.infer<typeof docSchema>;

/**
 * The Slack or Teams channel each repo's owners are told on (architecture: Notices to consumer
 * owners). An admin sets it on the repo, one webhook per repo; the address is stored
 * encrypted and never returned. A repo with none is told nothing.
 */
export class NoticeChannels {
  constructor(
    private readonly db: Db,
    private readonly secrets: SecretStore,
  ) {}

  private collection() {
    return this.db.collection(COLLECTIONS.noticeChannels);
  }

  async list(): Promise<NoticeChannelDoc[]> {
    const found = await this.collection().find({}).sort({ _id: 1 }).limit(5_000).toArray();
    return found.map((d) => docSchema.parse(d));
  }

  async get(repoId: string): Promise<NoticeChannelDoc | undefined> {
    const found = await this.collection().findOne({ _id: repoId as never });
    return found === null ? undefined : docSchema.parse(found);
  }

  /** Sets the repo's channel, or replaces it (a new address, or the other service). */
  async set(
    repoId: string,
    input: { kind: NoticeKind; webhookUrl: string },
    actor: string,
    now = new Date(),
  ): Promise<NoticeChannelDoc> {
    const url = checkWebhookUrl(input.kind, input.webhookUrl);
    const before = await this.get(repoId);
    // The address first: a channel without one is never listed, a secret without a channel is harmless.
    await this.secrets.put(secretNameOf(repoId), url.toString());
    const doc: NoticeChannelDoc = {
      schemaVersion: DOCUMENT_SCHEMA_VERSION,
      _id: repoId,
      kind: input.kind,
      host: url.hostname.toLowerCase(),
      createdAt: before?.createdAt ?? now,
      createdBy: before?.createdBy ?? actor,
      updatedAt: now,
      updatedBy: actor,
    };
    await this.collection().replaceOne({ _id: repoId as never }, doc, { upsert: true });
    return doc;
  }

  /** Removes the channel and its address; `false` when the repo had none. */
  async remove(repoId: string): Promise<boolean> {
    const removed = await this.collection().deleteOne({ _id: repoId as never });
    await this.secrets.remove(secretNameOf(repoId));
    return removed.deletedCount > 0;
  }

  /** The service and the address to post to, for the sender and the test only. */
  async webhookOf(repoId: string): Promise<{ kind: NoticeKind; url: string } | undefined> {
    const doc = await this.get(repoId);
    if (doc === undefined) return undefined;
    try {
      return { kind: doc.kind, url: await this.secrets.get(secretNameOf(repoId)) };
    } catch {
      return undefined;
    }
  }

  async recordTest(
    repoId: string,
    result: { ok: boolean; by: string; code?: string },
    now = new Date(),
  ): Promise<void> {
    await this.collection().updateOne(
      { _id: repoId as never },
      { $set: { lastTest: { ...result, at: now } } },
    );
  }
}
