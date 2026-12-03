import { ObjectId, type Db, type Filter, type Document } from 'mongodb';
import { z } from 'zod';
import { COLLECTIONS, DOCUMENT_SCHEMA_VERSION } from '../db/collections.js';
import { containing, type SortOrder } from '../lib/list-query.js';

export const AUDIT_OUTCOMES = ['started', 'succeeded', 'failed'] as const;
export type AuditOutcome = (typeof AUDIT_OUTCOMES)[number];

const MAX_DETAILS_BYTES = 16_384;

export const auditEntrySchema = z.object({
  schemaVersion: z.literal(DOCUMENT_SCHEMA_VERSION),
  /** Who did it: `admin-token` until sessions name people. */
  actor: z.string().min(1).max(200),
  /** What was done, as `noun.verb`: `repo.register`, `scan.enqueue`. */
  action: z
    .string()
    .regex(/^[a-z][a-z0-9]*(\.[a-z][a-z0-9-]*)+$/)
    .max(64),
  target: z.object({ type: z.string().min(1).max(50), id: z.string().min(1).max(300) }),
  reason: z.string().max(1_000).optional(),
  /** `started` is written before the action; it is settled once, to `succeeded` or `failed`. */
  outcome: z.enum(AUDIT_OUTCOMES),
  /** Why it failed: the error code only, never a message that might carry a value. */
  error: z.object({ code: z.string().max(100) }).optional(),
  requestId: z.string().min(1).max(200),
  ip: z.string().max(100).optional(),
  /** A small summary of the change (before and after), never a secret. */
  details: z.record(z.string(), z.unknown()).optional(),
  at: z.date(),
  finishedAt: z.date().optional(),
});
export type AuditEntryDoc = z.infer<typeof auditEntrySchema>;
export type AuditEntry = AuditEntryDoc & { id: string };

export interface AuditStart {
  actor: string;
  action: string;
  target: { type: string; id: string };
  reason?: string;
  requestId: string;
  ip?: string;
  details?: Record<string, unknown>;
}

export const AUDIT_SORTS = ['at', 'actor', 'action', 'outcome'] as const;
export type AuditSort = (typeof AUDIT_SORTS)[number];

export interface AuditFilter {
  actor?: string;
  action?: string;
  targetId?: string;
  /** Text typed by a person: found in the actor, the action or the target id, ignoring case. */
  q?: string;
}

/**
 * Who changed what (architecture: Data model, `audit_log`). An entry is written before the
 * action it records, so an action that crashes midway still leaves a trace, and an action whose
 * entry cannot be written does not run. Entries are only ever added, and their outcome is set
 * once. There is no way to delete or edit one through the hub.
 */
export class AuditLog {
  private readonly now: () => Date;

  constructor(
    private readonly db: Db,
    options: { now?: () => Date } = {},
  ) {
    this.now = options.now ?? (() => new Date());
  }

  /** Records that an action is about to run; returns the entry's id for `finish`. */
  async start(entry: AuditStart): Promise<string> {
    const doc = auditEntrySchema.parse({
      schemaVersion: DOCUMENT_SCHEMA_VERSION,
      ...entry,
      outcome: 'started',
      at: this.now(),
    });
    if (
      doc.details !== undefined &&
      Buffer.byteLength(JSON.stringify(doc.details)) > MAX_DETAILS_BYTES
    )
      throw new RangeError('audit details are too large; keep a summary, not the data');
    const { insertedId } = await this.entries().insertOne(doc);
    return insertedId.toHexString();
  }

  /** Settles an entry. Returns false if it was already settled or does not exist. */
  async finish(id: string, outcome: 'succeeded' | 'failed', errorCode?: string): Promise<boolean> {
    if (!ObjectId.isValid(id)) return false;
    const result = await this.entries().updateOne(
      { _id: new ObjectId(id), outcome: 'started' },
      {
        $set: {
          outcome,
          finishedAt: this.now(),
          ...(errorCode !== undefined && { error: { code: errorCode.slice(0, 100) } }),
        },
      },
    );
    return result.modifiedCount === 1;
  }

  /**
   * `limit` entries from row `offset`, newest first unless another order is asked, with how many
   * match in all. Ties are broken by the order the entries were written, in the same direction,
   * so a page never reorders.
   */
  async list(
    filter: AuditFilter,
    page: { limit: number; offset?: number; sort?: AuditSort; order?: SortOrder },
  ): Promise<{ items: AuditEntry[]; total: number }> {
    const re = filter.q === undefined ? undefined : containing(filter.q);
    const query: Filter<Document> = {
      ...(filter.actor !== undefined && { actor: filter.actor }),
      ...(filter.action !== undefined && { action: filter.action }),
      ...(filter.targetId !== undefined && { 'target.id': filter.targetId }),
      ...(re !== undefined && { $or: [{ actor: re }, { action: re }, { 'target.id': re }] }),
    };
    const direction = (page.order ?? 'desc') === 'desc' ? -1 : 1;
    const field = page.sort ?? 'at';
    const docs = await this.entries()
      .find(query)
      .sort({ [field]: direction, _id: direction })
      .skip(page.offset ?? 0)
      .limit(page.limit)
      .toArray();
    return {
      items: docs.map((doc) => ({ id: doc._id.toHexString(), ...auditEntrySchema.parse(doc) })),
      total: await this.entries().countDocuments(query),
    };
  }

  private entries() {
    return this.db.collection(COLLECTIONS.auditLog);
  }
}
