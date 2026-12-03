import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { BSON, MongoServerError, type Db } from 'mongodb';
import { COLLECTIONS, DOCUMENT_SCHEMA_VERSION, MAX_DOCUMENT_BYTES } from '../db/collections.js';
import {
  indexStateSchema,
  type BrainVersionDoc,
  type IndexState,
  type LinkReport,
  type ReverseIndexDoc,
} from './documents.js';
import { BrainTooLargeError, IndexUpdateLostError, IndexUpdateStuckError } from './errors.js';
import { repoClassifier } from './file-classes.js';
import { buildLinkReports } from './link-report.js';
import { bucketKey, buildReverseIndex, type ReverseIndexBuild } from './reverse-index.js';

export const INDEX_STATE_ID = 'reverse_index';
/** Long enough for one pass; a holder that outlives it is stopped by the guarded commit. */
export const INDEX_LOCK_TTL_MS = 5 * 60_000;
const MAX_PASSES = 50;
const DUPLICATE_KEY = 11000;
const WRITE_OPTIONS = { ignoreUndefined: true } as const;

export interface IndexUpdateOptions {
  /** Identifies the updater holding the lock. Defaults to host, process and a random suffix. */
  workerId?: string;
  ttlMs?: number;
  /** Clock for lock and entry times; tests move it to expire a lock. */
  now?: () => Date;
  /** Recompute even when no brain version changed: the repair (nightly reconciliation). */
  force?: boolean;
  /**
   * For tests: runs after a pass has read the request count and before it reads the versions,
   * which is where the order of those two reads matters.
   */
  betweenReads?: (pass: number) => Promise<void>;
  /** For tests: runs after a pass has worked out its changes and before it commits them. */
  beforeCommit?: (pass: number) => Promise<void>;
}

export interface WriteCounts {
  upserted: number;
  deleted: number;
  unchanged: number;
}

export interface IndexUpdateResult {
  /** False when another updater holds the lock; it will pick the change up before it finishes. */
  ran: boolean;
  passes: number;
  written: WriteCounts;
  /** Link reports of the repos whose own version changed, from the passes that ran. */
  reports: LinkReport[];
  /** The last pass that computed entries; undefined when nothing needed computing. */
  build?: ReverseIndexBuild;
}

interface PassOutcome {
  written: WriteCounts;
  reports: LinkReport[];
  build?: ReverseIndexBuild;
}

/** What identifies a stored bucket. */
type BucketId = Pick<ReverseIndexDoc, 'contractId' | 'consumerRepo'>;

const NONE: WriteCounts = { upserted: 0, deleted: 0, unchanged: 0 };

/**
 * The only writer of `reverse_index` (architecture: Adding a repo to an existing brain, "Index
 * updates are serialised"). One updater runs at a time. Pending work is the gap between
 * `requested` and `served`: a request is counted before a pass reads anything, so a scan that
 * finishes while a pass runs is either seen by that pass or leaves the gap open and gets another.
 *
 * Every pass links the current version of every repo, so the result equals a full rebuild
 * whatever the order repos were added in; it then writes only the entries that differ.
 */
export class IndexUpdater {
  constructor(
    private readonly db: Db,
    private readonly currentVersions: () => Promise<BrainVersionDoc[]>,
  ) {}

  /** Counts a change, then updates the index unless another updater is already doing so. */
  async request(options: IndexUpdateOptions = {}): Promise<IndexUpdateResult> {
    await this.countRequest((options.now ?? (() => new Date()))());
    return this.run(options);
  }

  /** Updates the index if work is pending; also the entry point of a periodic sweeper. */
  async run(options: IndexUpdateOptions = {}): Promise<IndexUpdateResult> {
    const clock = options.now ?? (() => new Date());
    const owner = options.workerId ?? defaultWorkerId();
    const ttlMs = options.ttlMs ?? INDEX_LOCK_TTL_MS;
    if (!(await this.acquire(owner, ttlMs, clock())))
      return { ran: false, passes: 0, written: NONE, reports: [] };

    const written = { ...NONE };
    const reports = new Map<string, LinkReport>();
    let build: ReverseIndexBuild | undefined;
    try {
      for (let pass = 1; pass <= MAX_PASSES; pass += 1) {
        const outcome = await this.pass(owner, pass, options, clock);
        written.upserted += outcome.written.upserted;
        written.deleted += outcome.written.deleted;
        written.unchanged = outcome.written.unchanged;
        for (const r of outcome.reports) reports.set(r.repoId, r);
        build = outcome.build ?? build;
        // Release only if nothing was requested during the pass; otherwise go round again.
        if (await this.release(owner, clock()))
          return {
            ran: true,
            passes: pass,
            written,
            reports: [...reports.values()],
            ...(build && { build }),
          };
      }
      throw new IndexUpdateStuckError(MAX_PASSES);
    } catch (error) {
      // Best effort: if this fails the lock simply expires and the next updater takes over.
      await this.abandon(owner, clock()).catch(() => false);
      throw error;
    }
  }

  async getState(): Promise<IndexState | undefined> {
    const doc = await this.states().findOne({ _id: INDEX_STATE_ID });
    return doc === null ? undefined : indexStateSchema.parse(doc);
  }

  private async pass(
    owner: string,
    pass: number,
    options: IndexUpdateOptions,
    clock: () => Date,
  ): Promise<PassOutcome> {
    // The request count is read before the versions: a switch that happened before a request
    // was counted is therefore always inside the versions read below.
    const state = await this.getState();
    if (state === undefined) throw new IndexUpdateLostError();
    const requested = state.requested;
    await options.betweenReads?.(pass);
    const versions = await this.currentVersions();
    const builtNow = versionMap(versions);
    const forced = options.force === true && pass === 1;

    if (!forced && sameVersions(builtNow, state.builtFromVersions)) {
      await this.commit(owner, {
        requested,
        upserts: [],
        deletes: [],
        state: undefined,
        now: clock(),
      });
      return { written: NONE, reports: [] };
    }

    const now = clock();
    const build = buildReverseIndex(versions, now, repoClassifier(versions));
    for (const doc of build.docs) assertFits(doc);
    const stored = await this.entryHashes();
    const upserts = build.docs.filter((d) => stored.get(bucketKey(d))?.hash !== d.entryHash);
    const wanted = new Set(build.docs.map(bucketKey));
    const deletes = [...stored].filter(([key]) => !wanted.has(key)).map(([, { id }]) => id);
    // Every repo's report is refreshed (a repo's "used by" changes when another is added);
    // the ones returned are for the repos whose own version changed.
    const all = buildLinkReports(
      versions,
      build.linked,
      versions.map((v) => v.repoId),
    );
    const changed = new Set(
      forced
        ? versions.map((v) => v.repoId)
        : versions
            .filter((v) => state.builtFromVersions[v.repoId] !== v.version)
            .map((v) => v.repoId),
    );
    const reports = all.filter((r) => changed.has(r.repoId));

    await options.beforeCommit?.(pass);
    await this.commit(owner, {
      requested,
      upserts,
      deletes,
      state: {
        builtFromVersions: build.builtFromVersions,
        reports: Object.fromEntries(all.map((r) => [r.repoId, r])),
      },
      now,
    });
    return {
      written: {
        upserted: upserts.length,
        deleted: deletes.length,
        unchanged: build.docs.length - upserts.length,
      },
      reports,
      build,
    };
  }

  /**
   * Writes the changed entries and moves the state forward in one transaction, conditioned on
   * this updater still holding the lock: a stalled updater whose lock expired cannot overwrite
   * the work of the one that took over.
   */
  private async commit(
    owner: string,
    work: {
      requested: number;
      upserts: ReverseIndexDoc[];
      deletes: BucketId[];
      state:
        | { builtFromVersions: Record<string, number>; reports: Record<string, LinkReport> }
        | undefined;
      now: Date;
    },
  ): Promise<void> {
    const session = this.db.client.startSession();
    try {
      await session.withTransaction(async () => {
        const result = await this.states().updateOne(
          { _id: INDEX_STATE_ID, lockOwner: owner },
          { $set: { served: work.requested, updatedAt: work.now, ...work.state } },
          { session, ...WRITE_OPTIONS },
        );
        if (result.matchedCount !== 1) throw new IndexUpdateLostError();
        const writes = [
          ...work.deletes.map((id) => ({ deleteOne: { filter: { ...id } } })),
          ...work.upserts.map((doc) => ({
            replaceOne: {
              filter: { contractId: doc.contractId, consumerRepo: doc.consumerRepo },
              replacement: { ...doc },
              upsert: true,
            },
          })),
        ];
        if (writes.length > 0)
          await this.entries().bulkWrite(writes, { session, ordered: false, ...WRITE_OPTIONS });
      });
    } finally {
      await session.endSession();
    }
  }

  /** The hash of every stored bucket, by bucket key. */
  private async entryHashes(): Promise<Map<string, { id: BucketId; hash: string | undefined }>> {
    const docs = await this.entries()
      .find({}, { projection: { contractId: 1, consumerRepo: 1, entryHash: 1 } })
      .toArray();
    return new Map(
      docs.map((d) => {
        const id = { contractId: d.contractId as string, consumerRepo: d.consumerRepo as string };
        return [
          bucketKey(id),
          { id, hash: typeof d.entryHash === 'string' ? d.entryHash : undefined },
        ];
      }),
    );
  }

  private async countRequest(now: Date): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await this.states().updateOne(
          { _id: INDEX_STATE_ID },
          {
            $inc: { requested: 1 },
            $setOnInsert: { ...initialState(now), lockOwner: null, lockExpiresAt: null },
          },
          { upsert: true },
        );
        return;
      } catch (error) {
        // Two first-ever requests raced to create the record; the loser simply increments.
        if (!(error instanceof MongoServerError && error.code === DUPLICATE_KEY) || attempt >= 3)
          throw error;
      }
    }
  }

  private async acquire(owner: string, ttlMs: number, now: Date): Promise<boolean> {
    try {
      const doc = await this.states().findOneAndUpdate(
        { _id: INDEX_STATE_ID, $or: [{ lockOwner: null }, { lockExpiresAt: { $lt: now } }] },
        {
          $set: { lockOwner: owner, lockExpiresAt: new Date(now.getTime() + ttlMs) },
          $setOnInsert: { ...initialState(now), requested: 0 },
        },
        { upsert: true, returnDocument: 'after' },
      );
      return doc !== null;
    } catch (error) {
      if (error instanceof MongoServerError && error.code === DUPLICATE_KEY) return false;
      throw error;
    }
  }

  /** Releases the lock only if nothing was requested since the pass began. */
  private async release(owner: string, now: Date): Promise<boolean> {
    const result = await this.states().updateOne(
      { _id: INDEX_STATE_ID, lockOwner: owner, $expr: { $eq: ['$requested', '$served'] } },
      { $set: { lockOwner: null, lockExpiresAt: null, updatedAt: now } },
    );
    return result.matchedCount === 1;
  }

  private async abandon(owner: string, now: Date): Promise<boolean> {
    const result = await this.states().updateOne(
      { _id: INDEX_STATE_ID, lockOwner: owner },
      { $set: { lockOwner: null, lockExpiresAt: null, updatedAt: now } },
    );
    return result.matchedCount === 1;
  }

  private states() {
    return this.db.collection<{ _id: string }>(COLLECTIONS.indexState);
  }

  private entries() {
    return this.db.collection(COLLECTIONS.reverseIndex);
  }
}

/** The fields of a new state record that no operation sets itself; the lock fields are set per call. */
function initialState(now: Date) {
  return {
    schemaVersion: DOCUMENT_SCHEMA_VERSION,
    served: 0,
    builtFromVersions: {},
    reports: {},
    updatedAt: now,
  };
}

function versionMap(versions: readonly BrainVersionDoc[]): Record<string, number> {
  return Object.fromEntries(versions.map((v) => [v.repoId, v.version]));
}

function sameVersions(a: Record<string, number>, b: Record<string, number>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k]);
}

function assertFits(doc: ReverseIndexDoc): void {
  const bytes = BSON.calculateObjectSize(doc, { ignoreUndefined: true });
  if (bytes > MAX_DOCUMENT_BYTES)
    throw new BrainTooLargeError(
      `The uses of ${doc.contractId} by ${doc.consumerRepo} in the reverse index`,
      bytes,
    );
}

function defaultWorkerId(): string {
  return `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
}
