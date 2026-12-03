import { randomUUID } from 'node:crypto';
import type { NameIndex } from '../extractors/core/names.js';
import { hostname } from 'node:os';
import { MongoServerError, type ClientSession, type Db, type Document, type Filter } from 'mongodb';
import { COLLECTIONS, DOCUMENT_SCHEMA_VERSION } from '../db/collections.js';
import { z } from 'zod';
import { repoIdSchema } from '../lib/repo-id.js';
import { runMigrations } from '../db/migrations/index.js';
import type { StackProfile } from '../extractors/contracts/profile.js';
import { compareText, sha256Of } from '../lib/hash.js';
import { containing, sortBy, type SortOrder } from '../lib/list-query.js';
import type { PipelineResult } from '../extractors/core/pipeline-types.js';
import {
  brainDocSchema,
  brainVersionDocSchema,
  brainVersionHeaderSchema,
  HOST_ID_PATTERN,
  repoDocSchema,
  reverseIndexDocSchema,
  type BrainDoc,
  type BrainSection,
  type BrainVersionDoc,
  type BrainVersionHeader,
  type RepoDoc,
  type ReverseIndexDoc,
  type ReverseIndexEntry,
} from './documents.js';
import {
  BrainLockedError,
  BrainLockLostError,
  BrainVersionConflictError,
  IndexBusyError,
  RepoDeletedError,
  RepoExistsError,
} from './errors.js';
import { assembleEntries } from './index-entries.js';
import { IndexUpdater, type IndexUpdateOptions, type IndexUpdateResult } from './index-updater.js';
import { BrainLocks, HEARTBEAT_MS, LOCK_TTL_MS } from './lock.js';
import type { ReverseIndexBuild } from './reverse-index.js';
import { purgeRepoData } from './purge.js';
import { VersionStorage } from './version-storage.js';

export interface RepoRegistration {
  repoId: string;
  /** The git-host adapter id; `local` for development tooling. */
  host: string;
  gitUrl: string;
  trackedBranch: string;
  /** Left as stored when omitted; `setReviewPromptUrl` changes or clears it. */
  reviewPromptUrl?: string;
  enabled?: boolean;
}

export interface SaveVersionInput {
  repoId: string;
  commitSha: string;
  stack: StackProfile;
  result: Pick<
    PipelineResult,
    'exposes' | 'consumes' | 'problems' | 'extractorVersions' | 'parserVersions'
  > &
    Partial<
      Pick<PipelineResult, 'fileClasses' | 'scanCoverage' | 'e2eDirs' | 'identity' | 'names'>
    >;
  scannedAt?: Date;
  /** When the scan was first asked for; orders commits by push (see `brainVersionDocSchema`). */
  requestedAt?: Date;
}

export interface SavedVersion {
  version: number;
  /** False when a stored version already held exactly this scan, or the scan was superseded. */
  created: boolean;
  /**
   * True when a commit pushed later is already current: nothing was stored, and `version` is the
   * current one. A late or retried scan of an older commit never takes the brain back.
   */
  superseded?: boolean;
}

export interface UpdateOptions {
  /** The commit this update is working towards; shown while the brain is `updating`. */
  targetSha: string;
  /** Identifies the lock holder. Defaults to host, process and a random suffix. */
  workerId?: string;
  ttlMs?: number;
  heartbeatMs?: number;
  /** Clock for lock times; tests move it to expire a lock. */
  now?: () => Date;
}

export interface SaveOptions {
  /** False stores a proposed version without making it current (development tooling). */
  makeCurrent?: boolean;
  /** For tests: runs once the version's entries are stored and before its header commits it. */
  beforeHeader?: () => Promise<void>;
}

export interface StoreOptions {
  /** About how many bytes one `brain_entries` batch holds; tests shrink it to get many batches. */
  entryBatchBytes?: number;
  /** How many reverse-index buckets one read fetches at a time. */
  indexReadBatchSize?: number;
  /** For tests: runs between the batches of a reverse-index read, where a write could land. */
  betweenIndexReadBatches?: () => Promise<void>;
}

const INDEX_READ_BATCH = 1_000;

export const REPO_SORTS = ['repoId', 'trackedBranch', 'status'] as const;
export type RepoSort = (typeof REPO_SORTS)[number];

export const CONTRACT_SORTS = [
  'contractId',
  'providerRepo',
  'kind',
  'consumerRepos',
  'uses',
] as const;
export type ContractSort = (typeof CONTRACT_SORTS)[number];

/** A contract that at least one repo uses, with how widely. */
export interface ContractSummary {
  contractId: string;
  providerRepo: string;
  kind: string;
  /** How many repos use it. */
  consumerRepos: number;
  /** How many places in those repos use it. */
  uses: number;
}
/** `status` sorts by whether the repo is switched on. */
const REPO_SORT_FIELDS: Record<RepoSort, string> = {
  repoId: 'repoId',
  trackedBranch: 'trackedBranch',
  status: 'enabled',
};

/** Typed text finds a repo by its id or its clone URL. */
function repoSearch(q: string | undefined, deleted = false): Filter<Document> {
  const state = deleted ? DELETED : LIVE;
  if (q === undefined) return state;
  const re = containing(q);
  return { ...state, $or: [{ repoId: re }, { gitUrl: re }] };
}

/** Deleted repos stay in `repos` until they are purged; every read that is not about them leaves them out. */
const LIVE: Filter<Document> = { deletedAt: { $exists: false } };
const DELETED: Filter<Document> = { deletedAt: { $exists: true } };

/** What a worker holding the brain lock can do. */
export interface BrainWriter {
  repoId: string;
  workerId: string;
  /** Aborted when the lock is lost; stop work and let the update fail. */
  signal: AbortSignal;
  saveVersion(input: SaveVersionInput, options?: SaveOptions): Promise<SavedVersion>;
}

const registrationSchema = repoDocSchema
  .pick({ repoId: true, gitUrl: true, trackedBranch: true, reviewPromptUrl: true })
  .extend({ host: z.string().regex(HOST_ID_PATTERN) });
const MAX_CLAIM_ATTEMPTS = 5;
// Contracts written by extractors never contain `undefined`, but optional fields must stay
// absent rather than becoming `null`, or the read-side validation would reject them.
const WRITE_OPTIONS = { ignoreUndefined: true } as const;
/** Names written per insert: small documents, so a batch stays far below the request limit. */
const NAME_BATCH = 1_000;
/** The most name documents one search reads: a name per repo version, for at most 200 names. */
const MAX_NAME_DOCS = 20_000;

/**
 * Versioned brain storage (architecture: The brain, Brain lock and versioning). Brain versions
 * are insert-only and written under a per-repo lock; the `brains` control record points at the
 * current one, so readers only ever see a complete version. The reverse index is rebuilt from
 * the current version of every repo.
 */
export class BrainStore {
  private readonly locks: BrainLocks;
  private readonly indexUpdater: IndexUpdater;
  private readonly storage: VersionStorage;
  private readonly indexRead: { batchSize: number; between?: () => Promise<void> };

  private constructor(
    private readonly db: Db,
    options: StoreOptions,
  ) {
    this.indexRead = {
      batchSize: options.indexReadBatchSize ?? INDEX_READ_BATCH,
      ...(options.betweenIndexReadBatches && { between: options.betweenIndexReadBatches }),
    };
    this.locks = new BrainLocks(db);
    this.indexUpdater = new IndexUpdater(db, () => this.currentVersions());
    this.storage = new VersionStorage(db, options.entryBatchBytes);
  }

  /** Opens the store and applies the idempotent index migrations. */
  static async open(db: Db, options: StoreOptions = {}): Promise<BrainStore> {
    await runMigrations(db);
    return new BrainStore(db, options);
  }

  async registerRepo(repo: RepoRegistration, now = new Date()): Promise<RepoDoc> {
    // Checked before the write, so a bad id never reaches a contract id or a directory name.
    const valid = registrationSchema.parse(repo);
    if (await this.isDeleted(valid.repoId)) throw new RepoDeletedError(valid.repoId);
    const doc = await this.repos().findOneAndUpdate(
      { repoId: valid.repoId, ...LIVE },
      {
        $set: {
          schemaVersion: DOCUMENT_SCHEMA_VERSION,
          host: valid.host,
          gitUrl: valid.gitUrl,
          trackedBranch: valid.trackedBranch,
          ...(valid.reviewPromptUrl !== undefined && { reviewPromptUrl: valid.reviewPromptUrl }),
          enabled: repo.enabled ?? true,
          updatedAt: now,
        },
        $setOnInsert: { repoId: repo.repoId, createdAt: now },
      },
      { upsert: true, returnDocument: 'after', ...WRITE_OPTIONS },
    );
    return repoDocSchema.parse(doc);
  }

  /**
   * Registers a repo that must not exist yet. Unlike `registerRepo`, which replaces what is
   * there, this fails with `RepoExistsError` and leaves the stored repo alone, also when two
   * callers race: the unique index decides.
   */
  async createRepo(repo: RepoRegistration, now = new Date()): Promise<RepoDoc> {
    const valid = registrationSchema.parse(repo);
    const doc = {
      schemaVersion: DOCUMENT_SCHEMA_VERSION,
      repoId: valid.repoId,
      host: valid.host,
      gitUrl: valid.gitUrl,
      trackedBranch: valid.trackedBranch,
      ...(valid.reviewPromptUrl !== undefined && { reviewPromptUrl: valid.reviewPromptUrl }),
      enabled: repo.enabled ?? true,
      createdAt: now,
      updatedAt: now,
    };
    try {
      await this.repos().insertOne({ ...doc });
    } catch (error) {
      if (error instanceof MongoServerError && error.code === 11000) {
        if (await this.isDeleted(valid.repoId)) throw new RepoDeletedError(valid.repoId);
        throw new RepoExistsError(valid.repoId);
      }
      throw error;
    }
    return repoDocSchema.parse(doc);
  }

  /**
   * Changes some fields of a registered repo and nothing else (not its host, which names the
   * adapter that clones it). `reviewPromptUrl: null` removes the prompt. Undefined when the repo
   * is not registered.
   */
  async updateRepo(
    repoId: string,
    patch: RepoPatch,
    now = new Date(),
  ): Promise<RepoDoc | undefined> {
    const set: Document = { updatedAt: now };
    if (patch.gitUrl !== undefined)
      set.gitUrl = registrationSchema.shape.gitUrl.parse(patch.gitUrl);
    if (patch.trackedBranch !== undefined)
      set.trackedBranch = registrationSchema.shape.trackedBranch.parse(patch.trackedBranch);
    if (patch.enabled !== undefined) set.enabled = z.boolean().parse(patch.enabled);
    if (patch.localOnly !== undefined) set.localOnly = z.boolean().parse(patch.localOnly);
    if (typeof patch.reviewPromptUrl === 'string')
      set.reviewPromptUrl = registrationSchema.shape.reviewPromptUrl.parse(patch.reviewPromptUrl);
    const doc = await this.repos().findOneAndUpdate(
      { repoId, ...LIVE },
      patch.reviewPromptUrl === null
        ? { $set: set, $unset: { reviewPromptUrl: '' } }
        : { $set: set },
      { returnDocument: 'after' },
    );
    return doc === null ? undefined : repoDocSchema.parse(doc);
  }

  /** Sets the repo's review prompt URL, or clears it with `undefined`; undefined if the repo is not registered. */
  async setReviewPromptUrl(
    repoId: string,
    url: string | undefined,
    now = new Date(),
  ): Promise<RepoDoc | undefined> {
    const doc = await this.repos().findOneAndUpdate(
      { repoId, ...LIVE },
      url === undefined
        ? { $unset: { reviewPromptUrl: '' }, $set: { updatedAt: now } }
        : {
            $set: {
              reviewPromptUrl: registrationSchema.shape.reviewPromptUrl.parse(url),
              updatedAt: now,
            },
          },
      { returnDocument: 'after' },
    );
    return doc === null ? undefined : repoDocSchema.parse(doc);
  }

  /** The registered repos of one git host, by repo id. */
  async listRepos(host: string): Promise<RepoDoc[]> {
    const docs = await this.repos()
      .find({ host, ...LIVE })
      .sort({ repoId: 1 })
      .toArray();
    return docs.map((doc) => repoDocSchema.parse(doc));
  }

  /** Registered repos of every host by repo id, after `after`: one page of the catalogue. */
  async reposPage(options: { after?: string; limit: number }): Promise<RepoDoc[]> {
    const docs = await this.repos()
      .find(options.after === undefined ? LIVE : { ...LIVE, repoId: { $gt: options.after } })
      .sort({ repoId: 1 })
      .limit(options.limit)
      .toArray();
    return docs.map((doc) => repoDocSchema.parse(doc));
  }

  /** Registered repos matching `q`, `limit` of them from row `offset`, in the order asked (ties by repo id). */
  async reposQuery(options: {
    limit: number;
    offset: number;
    q?: string;
    /** The repos waiting to be removed instead of the live ones. */
    deleted?: boolean;
    sort?: RepoSort;
    order?: SortOrder;
  }): Promise<RepoDoc[]> {
    const field = REPO_SORT_FIELDS[options.sort ?? 'repoId'];
    const docs = await this.repos()
      .find(repoSearch(options.q, options.deleted))
      .sort(sortBy(field, 'repoId', options.order))
      .skip(options.offset)
      .limit(options.limit)
      .toArray();
    return docs.map((doc) => repoDocSchema.parse(doc));
  }

  /**
   * The contracts some repo uses, matching `q` in their id and, if given, provided by one repo:
   * `limit` of them from row `offset`, in the order asked (ties by contract id), and how many
   * match in all. Read from the reverse index, so it lists what is linked, not every export.
   */
  async contractsQuery(options: {
    limit: number;
    offset: number;
    q?: string;
    providerRepo?: string;
    sort?: ContractSort;
    order?: SortOrder;
  }): Promise<{ items: ContractSummary[]; total: number }> {
    const match: Filter<Document> = {
      ...(options.q !== undefined && { contractId: containing(options.q) }),
      ...(options.providerRepo !== undefined && { providerRepo: options.providerRepo }),
    };
    const field =
      options.sort === undefined || options.sort === 'contractId' ? '_id' : options.sort;
    const [result] = await this.index()
      .aggregate<{ items: Document[]; total: { n: number }[] }>([
        { $match: match },
        {
          $group: {
            _id: '$contractId',
            providerRepo: { $first: '$providerRepo' },
            kind: { $first: '$kind' },
            consumerRepos: { $sum: 1 },
            // Distinct places, by the rule the detail uses (`groupConsumers`): one per package,
            // file and line, however many extractors found it. Counting every stored usage counted a
            // line twice when two extractors saw it.
            uses: {
              $sum: {
                $size: {
                  $setUnion: [
                    {
                      $reduce: {
                        input: '$consumers',
                        initialValue: [],
                        in: {
                          $concatArrays: [
                            '$$value',
                            {
                              $map: {
                                input: '$$this.usages',
                                as: 'use',
                                in: {
                                  package: '$$this.packagePath',
                                  path: '$$use.location.path',
                                  line: '$$use.location.line',
                                },
                              },
                            },
                          ],
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
        },
        { $sort: sortBy(field, '_id', options.order) },
        {
          $facet: {
            items: [{ $skip: options.offset }, { $limit: options.limit }],
            total: [{ $count: 'n' }],
          },
        },
      ])
      .toArray();
    return {
      items: (result?.items ?? []).map((doc) => ({
        contractId: String(doc['_id']),
        providerRepo: String(doc['providerRepo']),
        kind: String(doc['kind']),
        consumerRepos: Number(doc['consumerRepos']),
        uses: Number(doc['uses']),
      })),
      total: result?.total[0]?.n ?? 0,
    };
  }

  /** How many registered repos match `q`, for the paging of a table. */
  async countRepos(q?: string, deleted = false): Promise<number> {
    return this.repos().countDocuments(repoSearch(q, deleted));
  }

  /** Whether a repo is deleted and waiting to be removed. */
  async isDeleted(repoId: string): Promise<boolean> {
    return (await this.repos().countDocuments({ repoId, ...DELETED })) > 0;
  }

  /** The ids of the repos waiting to be removed: few, because they are removed after days. */
  async deletedRepoIds(): Promise<string[]> {
    const ids: unknown[] = await this.repos().distinct('repoId', DELETED);
    return ids.filter((id): id is string => typeof id === 'string').sort(compareText);
  }

  /**
   * Deletes a repo the soft way: it is kept, with everything it has, but hidden from every list
   * and answer, and the caller updates the index so no contract of it is linked. Undefined when
   * the repo is not registered or is already deleted.
   */
  async softDeleteRepo(repoId: string, now = new Date()): Promise<RepoDoc | undefined> {
    const doc = await this.repos().findOneAndUpdate(
      { repoId, ...LIVE },
      { $set: { deletedAt: now, updatedAt: now } },
      { returnDocument: 'after' },
    );
    return doc === null ? undefined : repoDocSchema.parse(doc);
  }

  /** Brings a deleted repo back as it was. Undefined when the repo is not deleted. */
  async restoreRepo(repoId: string, now = new Date()): Promise<RepoDoc | undefined> {
    const doc = await this.repos().findOneAndUpdate(
      { repoId, ...DELETED },
      { $unset: { deletedAt: '' }, $set: { updatedAt: now } },
      { returnDocument: 'after' },
    );
    return doc === null ? undefined : repoDocSchema.parse(doc);
  }

  /** The deleted repos that were deleted before `before`: the ones the nightly clean-up removes. */
  async deletedRepoIdsBefore(before: Date): Promise<string[]> {
    const ids: unknown[] = await this.repos().distinct('repoId', { deletedAt: { $lt: before } });
    return ids.filter((id): id is string => typeof id === 'string').sort(compareText);
  }

  /**
   * Removes a deleted repo for good: its brain with every version, its scans, its reviews and
   * findings, then the repo itself. The audit log keeps what happened. False when the repo is not
   * deleted (nothing is touched). The reverse index needs no change, since a deleted repo is
   * already left out of it.
   */
  async purgeRepo(repoId: string): Promise<boolean> {
    if (!(await this.isDeleted(repoId))) return false;
    // The repo goes last, so a purge that stops half way is still a deleted repo that can be purged.
    await purgeRepoData(this.db, repoId);
    return true;
  }

  /** The control records of some repos, by repo id; a repo never scanned has none. */
  async brainsOf(repoIds: readonly string[]): Promise<Map<string, BrainDoc>> {
    const docs = await this.db
      .collection(COLLECTIONS.brains)
      .find({ repoId: { $in: [...repoIds] } })
      .toArray();
    return new Map(docs.map((doc) => brainDocSchema.parse(doc)).map((b) => [b.repoId, b]));
  }

  /** The stored header of one version (counts and scan facts, not the entries). */
  versionHeader(repoId: string, version: number): Promise<BrainVersionHeader | undefined> {
    return this.storage.header(repoId, version);
  }

  /** Version headers newest first, including proposed versions that were never made current. */
  versionHeaders(
    repoId: string,
    options: { before?: number; limit: number },
  ): Promise<BrainVersionHeader[]> {
    return this.storage.headers(repoId, options);
  }

  /** How many versions a repo has, proposed ones included. */
  countVersions(repoId: string): Promise<number> {
    return this.storage.count(repoId);
  }

  /** A registered repo; a deleted one is not found unless `includeDeleted` asks for it. */
  async getRepo(
    repoId: string,
    options: { includeDeleted?: boolean } = {},
  ): Promise<RepoDoc | undefined> {
    const doc = await this.repos().findOne(
      options.includeDeleted === true ? { repoId } : { repoId, ...LIVE },
    );
    return doc === null ? undefined : repoDocSchema.parse(doc);
  }

  /**
   * Runs `work` while holding the repo's brain lock (architecture: Taking the lock). The lock
   * is extended by a heartbeat; if it cannot be, the writer's signal aborts and nothing it
   * writes afterwards becomes current. A failure leaves the brain `stale` with its current
   * version untouched. Throws `BrainLockedError` when another worker holds a live lock.
   */
  async updateBrain<T>(
    repoId: string,
    options: UpdateOptions,
    work: (writer: BrainWriter) => Promise<T>,
  ): Promise<T> {
    // Before the lock: taking it creates the repo's control record, which must not carry a bad id.
    repoIdSchema.parse(repoId);
    const workerId = options.workerId ?? defaultWorkerId();
    const ttlMs = options.ttlMs ?? LOCK_TTL_MS;
    const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;
    const clock = options.now ?? (() => new Date());
    if (!(ttlMs > 0) || !(heartbeatMs > 0) || heartbeatMs >= ttlMs)
      throw new RangeError('ttlMs and heartbeatMs must be positive, with heartbeatMs < ttlMs');

    const held = await this.locks.acquire(repoId, workerId, options.targetSha, {
      ttlMs,
      now: clock(),
    });
    if (held === undefined) {
      // Best effort: the caller waits for the holder's lease to run out, so tell it when.
      const holder = await this.locks.get(repoId).catch(() => undefined);
      throw new BrainLockedError(repoId, holder?.lockExpiresAt ?? undefined);
    }

    const lost = new AbortController();
    let renewedAt = Date.now();
    const beat = setInterval(() => {
      void this.locks.heartbeat(repoId, workerId, { ttlMs, now: clock() }).then(
        (ok) => {
          if (ok) renewedAt = Date.now();
          else lost.abort(new BrainLockLostError(repoId));
        },
        (error: unknown) => {
          // A database blip is retried on the next beat; once a whole lock period has passed
          // without a renewal the lock may have expired, so stop rather than assume.
          if (Date.now() - renewedAt >= ttlMs)
            lost.abort(new BrainLockLostError(repoId, { cause: error }));
        },
      );
    }, heartbeatMs);
    beat.unref();

    // Set from the writer below, which TypeScript's flow analysis cannot see from here.
    const state = { switched: false };
    const writer: BrainWriter = {
      repoId,
      workerId,
      signal: lost.signal,
      saveVersion: async (input, save) => {
        const result = await this.writeVersion(writer, input, clock, save);
        // A superseded scan switched nothing, so the lock is handed back below as it was.
        if (save?.makeCurrent !== false && result.superseded !== true) state.switched = true;
        return result;
      },
    };
    try {
      const result = await work(writer);
      // Finished without switching (nothing to save, or a proposed version): hand the lock back.
      if (!state.switched) await this.locks.release(repoId, workerId, 'restore', clock());
      return result;
    } catch (error) {
      // Best effort: if this fails the lock simply expires and the next worker takes over.
      await this.locks.release(repoId, workerId, 'stale', clock()).catch(() => false);
      throw error;
    } finally {
      clearInterval(beat);
    }
  }

  /** Stores a scan as the repo's next version in one locked update; see `updateBrain`. */
  saveVersion(input: SaveVersionInput, options?: SaveOptions): Promise<SavedVersion> {
    return this.updateBrain(input.repoId, { targetSha: input.commitSha }, (writer) =>
      writer.saveVersion(input, options),
    );
  }

  /**
   * Inserts the version and, unless it is only proposed, makes it current in the same atomic
   * step that releases the lock. Push order decides (architecture: Brain lock and versioning): a
   * scan asked for before the current version's is superseded and stores nothing, and a commit
   * already stored with exactly this content is used again rather than stored twice.
   */
  private async writeVersion(
    writer: BrainWriter,
    input: SaveVersionInput,
    clock: () => Date,
    save: SaveOptions | undefined,
  ): Promise<SavedVersion> {
    const makeCurrent = save?.makeCurrent ?? true;
    const { repoId } = writer;
    if (writer.signal.aborted) throw BrainLockLostError.from(writer.signal.reason, repoId);
    const content = {
      commitSha: input.commitSha,
      stack: input.stack,
      exposes: input.result.exposes,
      consumes: input.result.consumes,
      problems: input.result.problems,
      extractorVersions: input.result.extractorVersions,
      parserVersions: input.result.parserVersions,
      // Left out when unknown, so a caller that does not count files hashes as before.
      ...(input.result.fileClasses === undefined ? {} : { fileClasses: input.result.fileClasses }),
      // Only when there are some: a repo without a config keeps the hash it had.
      ...(input.result.e2eDirs === undefined || input.result.e2eDirs.length === 0
        ? {}
        : { e2eDirs: input.result.e2eDirs }),
      ...(input.result.scanCoverage === undefined
        ? {}
        : { scanCoverage: input.result.scanCoverage }),
      ...(input.result.identity === undefined ? {} : { identity: input.result.identity }),
    };
    const contentHash = sha256Of(content);
    // Validated as it is stored, so what is written is what readers will accept; this also
    // refuses an item too large for any document before anything is written.
    const { exposes, consumes, problems, ...rest } = brainVersionDocSchema.parse({
      schemaVersion: DOCUMENT_SCHEMA_VERSION,
      repoId,
      version: 1,
      ...content,
      contentHash,
      // Not in the content hash: the names come from the same files as everything else.
      ...(input.result.names?.cut === true ? { namesCut: true as const } : {}),
      scannedAt: input.scannedAt ?? new Date(),
      // Not in the content hash: a retried scan of the same commit is the same content.
      ...(input.requestedAt === undefined ? {} : { requestedAt: input.requestedAt }),
    });
    const batches = this.storage.split({ exposes, consumes, problems });
    // A commit pushed later is already current: this scan is late (out of order, or a retry of a
    // scan that stored and then died). Under the lock, so the current version cannot move meanwhile.
    if (makeCurrent && input.requestedAt !== undefined) {
      const brain = await this.locks.get(repoId);
      const current =
        brain === undefined || brain.currentVersion === 0
          ? undefined
          : await this.storage.header(repoId, brain.currentVersion);
      if (
        current?.requestedAt !== undefined &&
        current.commitSha !== input.commitSha &&
        current.requestedAt.getTime() > input.requestedAt.getTime()
      )
        return { version: current.version, created: false, superseded: true };
    }
    let saved: (SavedVersion & { scannedAt: Date }) | undefined;
    for (let attempt = 0; attempt < MAX_CLAIM_ATTEMPTS && saved === undefined; attempt += 1) {
      // The same commit with the same content, stored before (not only as the latest): used again.
      const same = await this.storage.headerOf(repoId, input.commitSha, contentHash);
      if (same !== undefined && (await this.storage.isComplete(same))) {
        saved = { version: same.version, created: false, scannedAt: same.scannedAt };
        break;
      }
      // Highest stored, not current: a crashed worker may have left an unswitched version.
      const latest = await this.storage.latestHeader(repoId);
      const version = (latest?.version ?? 0) + 1;
      const header = await this.storage.insert({ ...rest, version }, batches, save?.beforeHeader);
      if (header !== undefined) saved = { version, created: true, scannedAt: header.scannedAt };
    }
    if (saved === undefined) throw new BrainVersionConflictError(repoId);
    // The names go in before the version is made current, so a review never pins a version
    // whose names are missing. A version used again gets them only if it has none (one saved
    // before the name search existed).
    if (
      input.result.names !== undefined &&
      (saved.created ||
        (await this.nameIndex().countDocuments(
          { repoId, version: saved.version },
          { limit: 1 },
        )) === 0)
    )
      await this.writeNames(repoId, saved.version, input.result.names);

    if (makeCurrent) {
      const switched = await this.locks.switchTo(
        repoId,
        writer.workerId,
        saved.version,
        input.commitSha,
        clock(),
      );
      if (!switched) throw new BrainLockLostError(repoId);
      await this.repos().updateOne(
        { repoId },
        { $set: { stack: input.stack, updatedAt: saved.scannedAt } },
        WRITE_OPTIONS,
      );
    }
    return { version: saved.version, created: saved.created };
  }

  /** The control record: current version, state and lock holder. */
  getBrain(repoId: string): Promise<BrainDoc | undefined> {
    return this.locks.get(repoId);
  }

  /** The version readers use, or undefined before the first scan has completed. */
  async currentVersion(repoId: string): Promise<BrainVersionDoc | undefined> {
    const brain = await this.locks.get(repoId);
    return brain === undefined || brain.currentVersion === 0
      ? undefined
      : this.getVersion(repoId, brain.currentVersion);
  }

  /** The highest stored version, including proposed ones that were never made current. */
  async latestVersion(repoId: string): Promise<BrainVersionDoc | undefined> {
    const header = await this.storage.latestHeader(repoId);
    return header === undefined ? undefined : this.storage.load(header);
  }

  async getVersion(repoId: string, version: number): Promise<BrainVersionDoc | undefined> {
    const header = await this.storage.header(repoId, version);
    return header === undefined ? undefined : this.storage.load(header);
  }

  /**
   * The headers of every repo's current version: counts, stack and scan facts, no entries. What
   * answers about the whole set (coverage, who is tracked) should read, because a header is
   * small however large a brain is.
   */
  async currentHeaders(): Promise<BrainVersionHeader[]> {
    // Only headers are joined here: a lookup that carried the entries would itself have to fit
    // in one document.
    const deleted = await this.deletedRepoIds();
    const docs = await this.db
      .collection(COLLECTIONS.brains)
      .aggregate([
        { $match: { currentVersion: { $gt: 0 }, repoId: { $nin: deleted } } },
        {
          $lookup: {
            from: COLLECTIONS.brainVersions,
            let: { repo: '$repoId', version: '$currentVersion' },
            pipeline: [
              {
                $match: {
                  $expr: {
                    $and: [{ $eq: ['$repoId', '$$repo'] }, { $eq: ['$version', '$$version'] }],
                  },
                },
              },
            ],
            as: 'doc',
          },
        },
        { $unwind: '$doc' },
        { $replaceRoot: { newRoot: '$doc' } },
      ])
      .toArray();
    return docs
      .map((d) => brainVersionHeaderSchema.parse(d))
      .sort((a, b) => compareText(a.repoId, b.repoId));
  }

  /**
   * Every repo's current version with all its entries. Only the index updater needs the whole
   * of every brain, to link them; readers of one answer should use `currentHeaders` and
   * `currentSections`.
   */
  async currentVersions(): Promise<BrainVersionDoc[]> {
    return this.storage.loadMany(await this.currentHeaders());
  }

  /**
   * Some sections of the current version of some repos (all of them when `repoIds` is left
   * out), for readers that need who exposes what, or what some repos consume, and not the rest
   * of each brain.
   */
  async currentSections<S extends BrainSection>(
    sections: readonly S[],
    repoIds?: readonly string[],
  ): Promise<{ header: BrainVersionHeader; content: Pick<BrainVersionDoc, S> }[]> {
    const wanted = repoIds === undefined ? undefined : new Set(repoIds);
    const headers = (await this.currentHeaders()).filter(
      (h) => wanted === undefined || wanted.has(h.repoId),
    );
    return this.storage.loadSections(headers, sections);
  }

  /**
   * Tells the index that a brain version changed, and updates it unless another updater is
   * already doing so (it will see this change before it finishes). Call after a scan switches.
   */
  requestIndexUpdate(options?: IndexUpdateOptions): Promise<IndexUpdateResult> {
    return this.indexUpdater.request(options);
  }

  /** Updates the index if changes are pending, without counting a new one (a sweeper's call). */
  runIndexUpdate(options?: IndexUpdateOptions): Promise<IndexUpdateResult> {
    return this.indexUpdater.run(options);
  }

  /**
   * Recomputes every entry from the current versions and writes the ones that differ: the repair
   * for drift, and the full rebuild that an incremental update must always equal. Throws
   * `INDEX_BUSY` when another updater is running.
   */
  async rebuildReverseIndex(now?: Date): Promise<ReverseIndexBuild> {
    const result = await this.indexUpdater.request({
      force: true,
      ...(now === undefined ? {} : { now: () => now }),
    });
    if (!result.ran || result.build === undefined) throw new IndexBusyError();
    return result.build;
  }

  /** The index's state: pending work, the versions it was built from, and the link reports. */
  indexState() {
    return this.indexUpdater.getState();
  }

  /** Every reverse-index entry for contracts that one repo provides. */
  async consumersOfProvider(repoId: string): Promise<ReverseIndexEntry[]> {
    return assembleEntries(await this.readBuckets({ providerRepo: repoId }));
  }

  /**
   * The repos the reverse index links to anything `repoId` provides, each with how many of its
   * contracts they use (`usedBy`), and the repos `repoId` uses things of (`uses`).
   */
  async linkedRepos(repoId: string): Promise<{
    usedBy: { repoId: string; contracts: number }[];
    uses: { repoId: string; contracts: number }[];
  }> {
    const count = async (match: 'providerRepo' | 'consumerRepo', other: string) => {
      const rows = await this.index()
        .aggregate<{ _id: string; contracts: number }>([
          { $match: { [match]: repoId } },
          { $group: { _id: `$${other}`, contracts: { $addToSet: '$contractId' } } },
          { $project: { contracts: { $size: '$contracts' } } },
        ])
        .toArray();
      return rows
        .filter((row) => row._id !== repoId)
        .map((row) => ({ repoId: row._id, contracts: row.contracts }))
        .sort((a, b) => compareText(a.repoId, b.repoId));
    };
    return {
      usedBy: await count('providerRepo', 'consumerRepo'),
      uses: await count('consumerRepo', 'providerRepo'),
    };
  }

  /** The tracked repos the reverse index links to anything this repo provides. */
  async consumerReposOf(providerRepo: string): Promise<string[]> {
    const repos: unknown[] = await this.index().distinct('consumerRepo', { providerRepo });
    return repos.filter((r): r is string => typeof r === 'string').sort(compareText);
  }

  /** The brain version of every repo the reverse index was last built from; none before the first update. */
  async indexBuiltFrom(): Promise<Record<string, number> | undefined> {
    const state = await this.indexUpdater.getState();
    return state === undefined || state.served === 0 ? undefined : state.builtFromVersions;
  }

  /** The linked consumers of one contract, or undefined when nothing tracked uses it. */
  async consumersOf(contractId: string): Promise<ReverseIndexEntry | undefined> {
    return assembleEntries(await this.readBuckets({ contractId }))[0];
  }

  /**
   * Runs a read that may look at the index several times (a walk of the transitive index) as of
   * one moment, so an update that commits half way is never half seen.
   */
  async readIndexSnapshot<T>(
    run: (read: (contractIds: readonly string[]) => Promise<ReverseIndexEntry[]>) => Promise<T>,
  ): Promise<T> {
    const session = this.db.client.startSession();
    try {
      return await session.withTransaction(
        () =>
          run(async (contractIds) =>
            assembleEntries(
              await this.collectBuckets({ contractId: { $in: [...contractIds] } }, session),
            ),
          ),
        { readConcern: { level: 'snapshot' } },
      );
    } finally {
      await session.endSession();
    }
  }

  /**
   * Reads buckets as of one moment: an update commits in one transaction, and a read that
   * spanned two cursor batches could otherwise see some buckets before it and some after.
   */
  private async readBuckets(filter: Filter<Document>): Promise<ReverseIndexDoc[]> {
    const session = this.db.client.startSession();
    try {
      return await session.withTransaction(() => this.collectBuckets(filter, session), {
        readConcern: { level: 'snapshot' },
      });
    } finally {
      await session.endSession();
    }
  }

  private async collectBuckets(
    filter: Filter<Document>,
    session: ClientSession,
  ): Promise<ReverseIndexDoc[]> {
    const { batchSize, between } = this.indexRead;
    const cursor = this.index()
      .find(filter, { session, batchSize })
      .sort({ contractId: 1, consumerRepo: 1 });
    const docs: ReverseIndexDoc[] = [];
    for await (const doc of cursor) {
      docs.push(reverseIndexDocSchema.parse(doc));
      if (docs.length % batchSize === 0) await between?.();
    }
    return docs;
  }

  /**
   * Where the given names are written, in exactly the repo versions given: a
   * review asks with the versions it pinned, so it reads the same brain as every other step.
   */
  async namesAt(
    tokens: readonly string[],
    pins: readonly { repoId: string; version: number }[],
  ): Promise<
    { repoId: string; token: string; places: { path: string; line: number }[]; more?: boolean }[]
  > {
    if (tokens.length === 0 || pins.length === 0) return [];
    const wanted = new Map(pins.map((p) => [p.repoId, p.version]));
    const docs = await this.nameIndex()
      .find(
        { token: { $in: [...tokens] }, repoId: { $in: [...wanted.keys()] } },
        { projection: { _id: 0, repoId: 1, version: 1, token: 1, places: 1, more: 1 } },
      )
      .limit(MAX_NAME_DOCS)
      .toArray();
    return docs
      .filter((d) => wanted.get(d['repoId'] as string) === d['version'])
      .map((d) => ({
        repoId: d['repoId'] as string,
        token: d['token'] as string,
        places: d['places'] as { path: string; line: number }[],
        ...(d['more'] === true ? { more: true } : {}),
      }));
  }

  /**
   * Writes the names of one version: what was there for it is cleared first, so
   * a retried save leaves one complete set, never a half.
   */
  private async writeNames(repoId: string, version: number, index: NameIndex): Promise<void> {
    const names = this.nameIndex();
    await names.deleteMany({ repoId, version });
    const docs = [...index.names]
      .filter(([, e]) => e.places.length > 0)
      .map(([token, e]) => ({
        repoId,
        version,
        token,
        places: e.places,
        ...(e.more ? { more: true } : {}),
      }));
    for (let i = 0; i < docs.length; i += NAME_BATCH)
      await names.insertMany(docs.slice(i, i + NAME_BATCH), { ordered: false });
  }

  private nameIndex() {
    return this.db.collection(COLLECTIONS.nameIndex);
  }

  private repos() {
    return this.db.collection(COLLECTIONS.repos);
  }

  private index() {
    return this.db.collection(COLLECTIONS.reverseIndex);
  }
}

/** The fields of a registered repo that can change; `reviewPromptUrl: null` removes the prompt. */
export interface RepoPatch {
  gitUrl?: string;
  trackedBranch?: string;
  enabled?: boolean;
  localOnly?: boolean;
  reviewPromptUrl?: string | null;
}

/**
 * A getter that opens the store on first use, so the hub starts while MongoDB is still coming
 * up. A failed open is not cached: the next call tries again.
 */
export function openOnFirstUse(db: Db): () => Promise<BrainStore> {
  let opening: Promise<BrainStore> | undefined;
  return () => {
    opening ??= BrainStore.open(db).catch((error: unknown) => {
      opening = undefined;
      throw error;
    });
    return opening;
  };
}

function defaultWorkerId(): string {
  return `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
}
