import { MongoServerError, type Db, type Document, type Filter } from 'mongodb';
import { z } from 'zod';
import { COLLECTIONS, DOCUMENT_SCHEMA_VERSION } from '../db/collections.js';
import { containing, sortBy, type SortOrder } from '../lib/list-query.js';
import { repoIdSchema } from '../lib/repo-id.js';

const DUPLICATE_KEY = 11000;
const MAX_ERROR_MESSAGE = 500;

export const SCAN_SORTS = ['updatedAt', 'createdAt', 'repoId', 'status', 'attempts'] as const;
export type ScanSort = (typeof SCAN_SORTS)[number];
export const SCAN_TYPES = ['full', 'incremental'] as const;
export type ScanType = (typeof SCAN_TYPES)[number];
/**
 * `queued` includes a job waiting for a retry (its `error` says why); `dead` means every attempt
 * was used or the failure cannot be fixed by retrying, and someone has to look at it.
 */
export const SCAN_STATUSES = ['queued', 'running', 'succeeded', 'dead'] as const;
export type ScanStatus = (typeof SCAN_STATUSES)[number];

/** A full commit id: a scan is of exactly one commit, never of a moving branch. */
export const scanShaSchema = z
  .string()
  .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/, 'must be a full commit id');

/** What identifies a scan, and what a worker is given. */
export const scanKeySchema = z.object({
  repoId: repoIdSchema,
  sha: scanShaSchema,
  type: z.enum(SCAN_TYPES),
});
export type ScanKey = z.infer<typeof scanKeySchema>;

export const scanJobDocSchema = scanKeySchema.extend({
  schemaVersion: z.literal(DOCUMENT_SCHEMA_VERSION),
  status: z.enum(SCAN_STATUSES),
  attempts: z.number().int().min(0),
  /** The last failure, kept after a retry succeeds only until the job is marked succeeded. */
  error: z.object({ code: z.string(), message: z.string() }).optional(),
  /** The brain version the scan produced or found already stored. */
  brainVersion: z.number().int().min(1).optional(),
  createdAt: z.date(),
  updatedAt: z.date(),
  startedAt: z.date().optional(),
  finishedAt: z.date().optional(),
});
export type ScanJobDoc = z.infer<typeof scanJobDocSchema>;

export interface ScanFailure {
  code: string;
  message: string;
}

const WRITE_OPTIONS = { ignoreUndefined: true } as const;

/**
 * The durable record of scans (architecture: Data model, `scan_jobs`), which the UI reads. The
 * queue only carries the work: if Redis is lost, this says what was queued, running or dead.
 * Every transition is one conditional update, so racing workers cannot overwrite each other.
 */
export class ScanJobs {
  constructor(private readonly db: Db) {}

  /**
   * Records a scan as queued. An existing record is left alone unless `reset` asks to run it
   * again (only from `succeeded` or `dead`; a queued or running scan is already on its way).
   * `accepted` is true when the scan must now be put on the queue.
   */
  async register(
    key: ScanKey,
    options: { reset?: boolean; now?: Date } = {},
  ): Promise<{ job: ScanJobDoc; accepted: boolean }> {
    const now = options.now ?? new Date();
    for (let attempt = 0; ; attempt += 1) {
      try {
        const result = await this.jobs().findOneAndUpdate(
          { ...key },
          {
            $setOnInsert: {
              schemaVersion: DOCUMENT_SCHEMA_VERSION,
              status: 'queued',
              attempts: 0,
              createdAt: now,
              updatedAt: now,
            },
          },
          { upsert: true, returnDocument: 'after', includeResultMetadata: true },
        );
        const inserted = result.lastErrorObject?.upserted !== undefined;
        let job = scanJobDocSchema.parse(result.value);
        if (inserted) return { job, accepted: true };
        if (options.reset === true && (job.status === 'succeeded' || job.status === 'dead')) {
          const reset = await this.jobs().findOneAndUpdate(
            { ...key, status: job.status },
            {
              $set: { status: 'queued', attempts: 0, updatedAt: now },
              $unset: { error: '', brainVersion: '', startedAt: '', finishedAt: '' },
            },
            { returnDocument: 'after' },
          );
          if (reset !== null) return { job: scanJobDocSchema.parse(reset), accepted: true };
          job = await this.require(key);
        }
        // Still queued: the queue may have lost it (a crash between the two writes), so the
        // caller adds it again, which does nothing if it is there.
        return { job, accepted: job.status === 'queued' };
      } catch (error) {
        // Two first-ever registrations raced to create the record; the loser reads it.
        if (!(error instanceof MongoServerError && error.code === DUPLICATE_KEY) || attempt >= 3)
          throw error;
      }
    }
  }

  async get(key: ScanKey): Promise<ScanJobDoc | undefined> {
    const doc = await this.jobs().findOne({ ...key });
    return doc === null ? undefined : scanJobDocSchema.parse(doc);
  }

  /** A worker took the job. Creates the record if the job reached the queue without one. */
  async markRunning(key: ScanKey, attempt: number, now = new Date()): Promise<void> {
    await this.jobs().updateOne(
      { ...key, status: { $in: ['queued', 'running'] } },
      {
        $set: { status: 'running', attempts: attempt, startedAt: now, updatedAt: now },
        $setOnInsert: { schemaVersion: DOCUMENT_SCHEMA_VERSION, createdAt: now },
      },
      { upsert: true },
    );
  }

  async markSucceeded(key: ScanKey, result: { version: number }, now = new Date()): Promise<void> {
    await this.jobs().updateOne(
      { ...key },
      {
        $set: {
          status: 'succeeded',
          brainVersion: result.version,
          finishedAt: now,
          updatedAt: now,
        },
        $unset: { error: '' },
      },
    );
  }

  /** `final` marks the job dead; otherwise it waits for its retry with the error shown. */
  async markFailed(
    key: ScanKey,
    failure: ScanFailure,
    options: { final: boolean; attempts: number; now?: Date },
  ): Promise<void> {
    const now = options.now ?? new Date();
    await this.jobs().updateOne(
      { ...key, status: { $ne: 'succeeded' } },
      {
        $set: {
          status: options.final ? 'dead' : 'queued',
          attempts: options.attempts,
          error: {
            code: failure.code,
            message: failure.message.slice(0, MAX_ERROR_MESSAGE),
          },
          updatedAt: now,
          ...(options.final && { finishedAt: now }),
        },
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * Removes finished scan records that are old enough: succeeded ones before `succeededBefore`,
   * dead ones before `deadBefore` (kept longer, because someone has to see them). Queued and
   * running scans are never touched. Returns how many went, or would go with `dryRun`.
   */
  async prune(options: {
    succeededBefore: Date;
    deadBefore: Date;
    dryRun?: boolean;
  }): Promise<{ succeeded: number; dead: number }> {
    const filters = {
      succeeded: { status: 'succeeded', updatedAt: { $lt: options.succeededBefore } },
      dead: { status: 'dead', updatedAt: { $lt: options.deadBefore } },
    } as const;
    const count = async (kind: keyof typeof filters) =>
      options.dryRun === true
        ? this.jobs().countDocuments(filters[kind])
        : (await this.jobs().deleteMany(filters[kind])).deletedCount;
    return { succeeded: await count('succeeded'), dead: await count('dead') };
  }

  /** How many scans of a repo are waiting and how many are running. */
  async activeCounts(repoId: string): Promise<{ queued: number; running: number }> {
    const count = (status: ScanStatus) => this.jobs().countDocuments({ repoId, status });
    return { queued: await count('queued'), running: await count('running') };
  }

  /** Dead jobs, newest first: what the UI shows for "scans that need attention". */
  async dead(limit = 50): Promise<ScanJobDoc[]> {
    const docs = await this.jobs()
      .find({ status: 'dead' })
      .sort({ updatedAt: -1 })
      .limit(limit)
      .toArray();
    return docs.map((d) => scanJobDocSchema.parse(d));
  }

  /**
   * Scans matching `q` (a part of the repo id or the commit), optionally for one repo or in one
   * state (`dead` is "needs attention"), `limit` of them from row `offset`, newest change first
   * unless another order is asked, with how many match in all.
   */
  async list(
    filter: { repoId?: string; status?: ScanStatus; q?: string; exceptRepos?: readonly string[] },
    page: { limit: number; offset?: number; sort?: ScanSort; order?: SortOrder },
  ): Promise<{ items: ScanJobDoc[]; total: number }> {
    const re = filter.q === undefined ? undefined : containing(filter.q);
    const query: Filter<Document> = {
      ...((filter.repoId !== undefined || (filter.exceptRepos?.length ?? 0) > 0) && {
        repoId: {
          ...(filter.repoId !== undefined && { $eq: filter.repoId }),
          ...((filter.exceptRepos?.length ?? 0) > 0 && { $nin: [...(filter.exceptRepos ?? [])] }),
        },
      }),
      ...(filter.status !== undefined && { status: filter.status }),
      ...(re !== undefined && { $or: [{ repoId: re }, { sha: re }] }),
    };
    const docs = await this.jobs()
      .find(query)
      .sort(sortBy(page.sort ?? 'updatedAt', '_id', page.order ?? 'desc'))
      .skip(page.offset ?? 0)
      .limit(page.limit)
      .toArray();
    return {
      items: docs.map((doc) => scanJobDocSchema.parse(doc)),
      total: await this.jobs().countDocuments(query),
    };
  }

  private async require(key: ScanKey): Promise<ScanJobDoc> {
    const job = await this.get(key);
    if (job === undefined) throw new Error('unreachable: the record was just written');
    return job;
  }

  private jobs() {
    return this.db.collection(COLLECTIONS.scanJobs);
  }
}
