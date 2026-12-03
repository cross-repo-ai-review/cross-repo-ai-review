import { MongoServerError, type Db, type Document, type Filter } from 'mongodb';
import { z } from 'zod';
import { VERDICTS } from '../brain/impact.js';
import { MAX_MODEL_CALLS, modelCallSchema } from './agent/calls.js';
import { FAIL_ON_VALUES } from '../config/gate-values.js';
import { COLLECTIONS, DOCUMENT_SCHEMA_VERSION } from '../db/collections.js';
import { scanShaSchema } from '../jobs/scan-jobs.js';
import { repoIdSchema } from '../lib/repo-id.js';
import { prRefSchema, type PeerRun } from './conflicts.js';
import { containing, sortBy, type SortOrder } from '../lib/list-query.js';
import { deltaSchema } from './delta.js';

const DUPLICATE_KEY = 11000;
/** The most other open PRs one review is compared with. */
const MAX_PEERS = 500;

/**
 * `pending` is claimed and not started; `waiting` holds for the PR's own repo to catch up;
 * `superseded` means a newer head of the same PR replaced it; `cancelled` means the PR was closed.
 */
export const REVIEW_STATUSES = [
  'pending',
  'waiting',
  'running',
  'succeeded',
  'failed',
  'superseded',
  'cancelled',
  'skipped',
] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

export const REVIEW_SORTS = ['updatedAt', 'createdAt', 'repo', 'pr', 'status', 'verdict'] as const;
export type ReviewSort = (typeof REVIEW_SORTS)[number];

/** A run in one of these can still be replaced or cancelled; the others are history. */
export const OPEN_REVIEW_STATUSES: readonly ReviewStatus[] = ['pending', 'waiting', 'running'];

/** What identifies a review run: one PR at one head commit, in one registered repo. */
export const reviewKeySchema = z.object({
  repo: repoIdSchema,
  pr: z.number().int().min(1),
  headSha: scanShaSchema,
});
/** Why a review was skipped when its baseline brain was scanned by other tool versions. */
export const REVIEW_BASELINE_NOT_COMPARABLE = 'REVIEW_BASELINE_NOT_COMPARABLE';

export type ReviewKey = z.infer<typeof reviewKeySchema>;

/** The override label as it is kept on a run. */
const overrideSchema = z.object({
  by: z.string().min(1).max(100),
  at: z.date(),
  label: z.string().min(1).max(100),
  allowed: z.boolean(),
  /** The access the person has on the repo, when it was looked up. */
  permission: z.string().max(40).optional(),
  /** Why it did not count, when `allowed` is false. */
  reason: z.string().max(300).optional(),
});

export const reviewRunDocSchema = reviewKeySchema.extend({
  schemaVersion: z.literal(DOCUMENT_SCHEMA_VERSION),
  status: z.enum(REVIEW_STATUSES),
  /** The base branch tip when the PR event was sent; what the PR repo's brain should have reached. */
  baseSha: scanShaSchema.optional(),
  /** The current version of every repo with a brain when the run started; the run reads only these. */
  brainVersions: z
    .array(z.object({ repoId: z.string(), version: z.number().int().min(1) }))
    .optional(),
  /** True when the run went ahead although the PR repo's brain had not reached `baseSha`. */
  brainBehind: z.boolean().optional(),
  /**
   * Which review of the PR this is: 1 for the first head the PR had reviewed, 2 for the next, and
   * so on. Set when the run starts, so a head that was replaced before it ran
   * takes no number, and kept when the same head is run again. A run of before this has none.
   */
  reviewNo: z.number().int().min(1).optional(),
  /** The branch the PR was opened from, and the branch it targets; set when the run is claimed. */
  headRef: z.string().min(1).max(255).optional(),
  baseRef: z.string().min(1).max(255).optional(),
  /**
   * The PR this one is stacked on: its base branch is that PR's head branch, so the base is not a
   * brain version and the review scans the base commit instead.
   */
  stackedOn: z.number().int().min(1).optional(),
  /** The worst verdict over the changes the PR makes; absent when the run did not get that far. */
  verdict: z.enum(VERDICTS).optional(),
  /** Every call a model made for this run, with its prompt version, tokens and time; at most `MAX_MODEL_CALLS`. */
  modelCalls: z.array(modelCallSchema).max(MAX_MODEL_CALLS).optional(),
  /** Tokens over all the calls, counted even past the cap on `modelCalls`. */
  tokens: z.object({ input: z.number().int().min(0), output: z.number().int().min(0) }).optional(),
  /** How long the review took from start to end, in milliseconds. */
  durationMs: z.number().int().min(0).optional(),
  /** What became of the repo's review prompt: no prompt set, read (hash below), or not readable (and why). */
  repoReview: z.enum(['skipped', 'loaded', 'unreadable', 'ran']).optional(),
  /** The error code of a model step that was asked and failed (a provider that could not be reached, say); absent when the model did not fail. The run still succeeds on the scan's findings. */
  aiFailed: z.string().min(1).max(100).optional(),
  /** SHA-256 of the prompt the review used; the prompt can change without a PR. */
  reviewPromptHash: z.string().length(64).optional(),
  repoReviewNote: z.string().max(300).optional(),
  /**
   * What the PR does to the contracts around it: the ones it changes and the uses it adds, for the
   * reviews of other open PRs to compare against. Set when the run succeeds.
   */
  delta: deltaSchema.optional(),
  /** The other open PRs this review compared itself with and found in conflict, at the heads it compared with. */
  conflictsWith: z.array(prRefSchema).max(50).optional(),
  /** The open PRs this review found it depends on (they add what its new uses need), at the heads it saw. */
  dependsOn: z.array(prRefSchema).max(50).optional(),
  /**
   * A repo in blocking mode would have failed this review, whatever mode the
   * repo is in. Kept on every finished review, so the evidence for switching a repo to blocking
   * builds up while it is advisory.
   */
  wouldBlock: z.boolean().optional(),
  /**
   * The gate's wait for a verdict ran out while the run was still open, and its check was ended
   *. Set once, so the sweep does not post it again. The run itself carries on: if it
   * finishes, its own check replaces the one the sweep posted.
   */
  timedOutAt: z.date().optional(),
  /**
   * When the run began to wait for a verdict: when it was claimed, and again when a finished review
   * is run again. The gate's timeout counts from here, not from `createdAt`.
   */
  waitingSince: z.date().optional(),
  /**
   * What made the check fail in blocking mode: the `failOn` reasons that were found,
   * kept whether or not the check was then let through, so an override can be applied and shown
   * without running the review again. Absent when nothing would fail the check.
   */
  blockedBy: z.array(z.enum(FAIL_ON_VALUES)).max(FAIL_ON_VALUES.length).optional(),
  /**
   * The override label was added to this PR at this head. `allowed` is whether the
   * person who added it may override: write or admin access to the repo, and not a bot. A refused
   * attempt is kept too, so the summary can say why it did not count. A new push is a new head and a
   * new run, so an override never carries over. Absent when the label was never added.
   */
  override: overrideSchema.optional(),
  /** How many times the finished review was run again, because another PR changed what it should say. */
  reruns: z.number().int().min(1).optional(),
  /** The PR was closed or merged: its reviews are history and no other PR is compared with them. */
  prClosedAt: z.date().optional(),
  /** Why the run is `failed` or `skipped`: a stable code and a short message. */
  reason: z.object({ code: z.string(), message: z.string() }).optional(),
  createdAt: z.date(),
  updatedAt: z.date(),
  finishedAt: z.date().optional(),
});
export type ReviewRunDoc = z.infer<typeof reviewRunDocSchema>;

/**
 * The durable record of PR reviews (architecture: PR review flow, step 2; Data model,
 * `review_runs`). Claiming is one insert on the unique key, so a repeated delivery claims nothing,
 * and every other change is one conditional update.
 */
export class ReviewRuns {
  constructor(private readonly db: Db) {}

  /**
   * Claims the run for this head, then marks the PR's older open runs `superseded`. `accepted`
   * is true only for the delivery that created the run. Superseding runs also on a repeat is
   * harmless and repairs a crash between the two writes.
   */
  async claim(
    key: ReviewKey,
    options: {
      baseSha?: string;
      headRef?: string;
      baseRef?: string;
      stackedOn?: number;
      now?: Date;
    } = {},
  ): Promise<{ run: ReviewRunDoc; accepted: boolean; superseded: number }> {
    const now = options.now ?? new Date();
    let accepted = true;
    try {
      await this.runs().insertOne({
        ...key,
        schemaVersion: DOCUMENT_SCHEMA_VERSION,
        status: 'pending',
        ...(options.baseSha !== undefined && { baseSha: options.baseSha }),
        ...(options.headRef !== undefined && { headRef: options.headRef }),
        ...(options.baseRef !== undefined && { baseRef: options.baseRef }),
        ...(options.stackedOn !== undefined && { stackedOn: options.stackedOn }),
        createdAt: now,
        waitingSince: now,
        updatedAt: now,
      });
    } catch (error) {
      if (!(error instanceof MongoServerError && error.code === DUPLICATE_KEY)) throw error;
      accepted = false;
    }
    const result = await this.runs().updateMany(
      {
        repo: key.repo,
        pr: key.pr,
        headSha: { $ne: key.headSha },
        status: { $in: [...OPEN_REVIEW_STATUSES] },
      },
      { $set: { status: 'superseded', updatedAt: now, finishedAt: now } },
    );
    const run = await this.runs().findOne({ ...key });
    if (run === null) throw new Error('The review run vanished after it was claimed');
    return { run: reviewRunDocSchema.parse(run), accepted, superseded: result.modifiedCount };
  }

  /**
   * The PR was closed: its open runs stop, and none of its runs, finished ones included, is
   * compared with by the review of another PR any more. Returns how many open runs stopped.
   */
  async cancel(repo: string, pr: number, now = new Date()): Promise<number> {
    await this.runs().updateMany(
      { repo, pr, prClosedAt: { $exists: false } },
      { $set: { prClosedAt: now } },
    );
    const result = await this.runs().updateMany(
      { repo, pr, status: { $in: [...OPEN_REVIEW_STATUSES] } },
      { $set: { status: 'cancelled', updatedAt: now, finishedAt: now } },
    );
    return result.modifiedCount;
  }

  /**
   * The open PR of this repo that was opened from `branch`, by its newest run: the parent of a PR
   * whose base is that branch. `undefined` when there is none (the branch is not a PR's, or that PR
   * is closed or was never reviewed).
   */
  async parentOf(
    repo: string,
    branch: string,
  ): Promise<{ pr: number; headSha: string } | undefined> {
    const doc = await this.runs().findOne(
      { repo, headRef: branch, prClosedAt: { $exists: false } },
      { sort: { createdAt: -1 } },
    );
    return doc === null ? undefined : { pr: doc.pr as number, headSha: doc.headSha as string };
  }

  /**
   * The PR's base changed (it was retargeted, for instance when the PR it was stacked on merged):
   * the run takes the new base, and a finished review is run again against it. Returns the run when
   * it was put back to `pending` (the caller queues it), `undefined` when it was not finished or is
   * closed; an open run simply reads the new base when it starts.
   */
  async rebase(
    key: ReviewKey,
    base: { baseSha: string; baseRef: string; stackedOn?: number },
    now = new Date(),
  ): Promise<ReviewRunDoc | undefined> {
    // The run read the versions pinned for the old base; the new base is not what they were taken
    // against (a re-run keeps the PR's own repo on its first version), so the next start pins afresh.
    const update: Record<string, unknown> = {
      $set: {
        baseSha: base.baseSha,
        baseRef: base.baseRef,
        updatedAt: now,
        ...(base.stackedOn !== undefined && { stackedOn: base.stackedOn }),
      },
      $unset: {
        brainVersions: '',
        brainBehind: '',
        ...(base.stackedOn === undefined && { stackedOn: '' }),
      },
    };
    await this.runs().updateOne({ ...key, prClosedAt: { $exists: false } }, update);
    const doc = await this.runs().findOneAndUpdate(
      {
        ...key,
        status: { $in: ['succeeded', 'failed', 'skipped'] },
        prClosedAt: { $exists: false },
      },
      {
        $set: { status: 'pending', updatedAt: now, waitingSince: now },
        $unset: { finishedAt: '', reason: '', timedOutAt: '' },
        $inc: { reruns: 1 },
      },
      { returnDocument: 'after' },
    );
    return doc === null ? undefined : reviewRunDocSchema.parse(doc);
  }

  /**
   * The other open PRs, each by its newest run when that run finished and has a delta: what the
   * review of one PR compares itself with (architecture: PR review flow, Several PRs at once). A PR
   * whose newest head is still being reviewed is left out until it finishes, and then it compares
   * itself with this one.
   */
  async peers(exclude: { repo: string; pr: number }): Promise<PeerRun[]> {
    return this.openRuns(exclude);
  }

  /** The same for every open PR, none excluded: what a change on a tracked branch may make out of date. */
  async openRuns(exclude?: { repo: string; pr: number }): Promise<PeerRun[]> {
    const rows = await this.runs()
      .aggregate<{ run: unknown }>([
        {
          $match: {
            prClosedAt: { $exists: false },
            ...(exclude !== undefined && { $nor: [{ repo: exclude.repo, pr: exclude.pr }] }),
          },
        },
        { $sort: { createdAt: -1 } },
        { $group: { _id: { repo: '$repo', pr: '$pr' }, run: { $first: '$$ROOT' } } },
        { $match: { 'run.status': 'succeeded', 'run.delta': { $exists: true } } },
        { $limit: MAX_PEERS },
      ])
      .toArray();
    return rows.flatMap(({ run }) => {
      const doc = reviewRunDocSchema.parse(run);
      return doc.delta === undefined
        ? []
        : [
            {
              repo: doc.repo,
              pr: doc.pr,
              headSha: doc.headSha,
              delta: doc.delta,
              ...(doc.conflictsWith !== undefined && { conflictsWith: doc.conflictsWith }),
              ...(doc.dependsOn !== undefined && { dependsOn: doc.dependsOn }),
            },
          ];
    });
  }

  /**
   * The open PRs whose newest review recorded a conflict with this PR, or depends on it: when it is
   * closed their findings about it are gone, and their review is out of date.
   */
  async conflictingWith(repo: string, pr: number): Promise<PeerRun[]> {
    return (await this.openRuns({ repo, pr })).filter(
      (peer) =>
        peer.conflictsWith?.some((k) => k.repo === repo && k.pr === pr) === true ||
        peer.dependsOn?.some((k) => k.repo === repo && k.pr === pr) === true,
    );
  }

  /**
   * Runs a finished review again: back to `pending`, counted. Only the newest review of an open PR
   * can be; its posting is idempotent, so running the same head again changes only what it says.
   * Returns the run, or `undefined` when it cannot be run again (not finished, a newer head, or the
   * PR is closed).
   *
   * `baselineSkipped` also allows a run that was skipped because its baseline was scanned by other
   * tool versions. Such a run starts over: it forgets the brain versions it pinned, because they are
   * the ones that could not be compared, and reads the current ones.
   */
  async requeue(
    key: ReviewKey,
    now = new Date(),
    options: { baselineSkipped?: boolean } = {},
  ): Promise<ReviewRunDoc | undefined> {
    const current = await this.runs().findOne({ ...key });
    if (current === null) return undefined;
    const newer = await this.runs().countDocuments({
      repo: key.repo,
      pr: key.pr,
      createdAt: { $gt: current.createdAt as Date },
    });
    if (newer > 0) return undefined;
    const retry =
      options.baselineSkipped === true &&
      current['status'] === 'skipped' &&
      (current['reason'] as { code?: string } | undefined)?.code === REVIEW_BASELINE_NOT_COMPARABLE;
    const doc = await this.runs().findOneAndUpdate(
      retry
        ? {
            ...key,
            status: 'skipped',
            'reason.code': REVIEW_BASELINE_NOT_COMPARABLE,
            prClosedAt: { $exists: false },
          }
        : { ...key, status: 'succeeded', prClosedAt: { $exists: false } },
      {
        $set: { status: 'pending', updatedAt: now, waitingSince: now },
        $unset: retry
          ? { finishedAt: '', timedOutAt: '', brainVersions: '', reason: '', aiFailed: '' }
          : { finishedAt: '', timedOutAt: '', aiFailed: '' },
        $inc: { reruns: 1 },
      },
      { returnDocument: 'after' },
    );
    return doc === null ? undefined : reviewRunDocSchema.parse(doc);
  }

  /**
   * The number of this run's review: the one it already has, or one more than the highest the PR's
   * other runs have. It is only worked out here, and saved with the run when it starts, so two
   * heads of one PR that start at the very same moment could share a number. A run does not start
   * for a head the PR has already moved past, which is the case that matters.
   */
  async reviewNoFor(key: ReviewKey): Promise<number> {
    const current = await this.runs().findOne({ ...key }, { projection: { reviewNo: 1 } });
    if (typeof current?.['reviewNo'] === 'number') return current['reviewNo'];
    const [top] = await this.runs()
      .aggregate<{ highest: number }>([
        { $match: { repo: key.repo, pr: key.pr, reviewNo: { $exists: true } } },
        { $group: { _id: null, highest: { $max: '$reviewNo' } } },
      ])
      .toArray();
    return (top?.highest ?? 0) + 1;
  }

  /**
   * The open PRs of `repo` whose newest review was skipped because the baseline was scanned by other
   * tool versions. A new brain version of the repo is the reason to look at them again.
   */
  async skippedForBaseline(repo: string): Promise<ReviewKey[]> {
    const rows = await this.runs()
      .aggregate<{ run: { repo: string; pr: number; headSha: string } }>([
        { $match: { repo, prClosedAt: { $exists: false } } },
        { $sort: { createdAt: -1 } },
        { $group: { _id: '$pr', run: { $first: '$$ROOT' } } },
        {
          $match: {
            'run.status': 'skipped',
            'run.reason.code': REVIEW_BASELINE_NOT_COMPARABLE,
          },
        },
        { $limit: MAX_PEERS },
      ])
      .toArray();
    return rows.map(({ run }) => ({ repo: run.repo, pr: run.pr, headSha: run.headSha }));
  }

  /**
   * Moves an open run to `status`, only if it is still open: a run that was superseded or
   * cancelled meanwhile stays so. Returns the run after the change, or undefined when it was not open.
   */
  async advance(
    key: ReviewKey,
    status: ReviewStatus,
    fields: Partial<
      Pick<
        ReviewRunDoc,
        | 'brainVersions'
        | 'brainBehind'
        | 'reviewNo'
        | 'reason'
        | 'verdict'
        | 'modelCalls'
        | 'aiFailed'
        | 'tokens'
        | 'durationMs'
        | 'repoReview'
        | 'reviewPromptHash'
        | 'repoReviewNote'
        | 'delta'
        | 'conflictsWith'
        | 'dependsOn'
        | 'wouldBlock'
        | 'blockedBy'
      >
    > = {},
    now = new Date(),
  ): Promise<ReviewRunDoc | undefined> {
    const final = !OPEN_REVIEW_STATUSES.includes(status);
    const doc = await this.runs().findOneAndUpdate(
      { ...key, status: { $in: [...OPEN_REVIEW_STATUSES] } },
      { $set: { ...fields, status, updatedAt: now, ...(final && { finishedAt: now }) } },
      { returnDocument: 'after', ignoreUndefined: true },
    );
    return doc === null ? undefined : reviewRunDocSchema.parse(doc);
  }

  /**
   * Runs matching the filters, `limit` of them from row `offset`, newest change first unless
   * another order is asked (ties by when they were claimed), with how many match in all. `q`
   * finds text in the repo, the PR's branch or the commit.
   */
  async list(
    filter: {
      repo?: string;
      status?: ReviewStatus;
      verdict?: string;
      q?: string;
      exceptRepos?: readonly string[];
    },
    page: { limit: number; offset?: number; sort?: ReviewSort; order?: SortOrder },
  ): Promise<{ items: ReviewRunDoc[]; total: number }> {
    const re = filter.q === undefined ? undefined : containing(filter.q);
    const query: Filter<Document> = {
      ...((filter.repo !== undefined || (filter.exceptRepos?.length ?? 0) > 0) && {
        repo: {
          ...(filter.repo !== undefined && { $eq: filter.repo }),
          ...((filter.exceptRepos?.length ?? 0) > 0 && { $nin: [...(filter.exceptRepos ?? [])] }),
        },
      }),
      ...(filter.status !== undefined && { status: filter.status }),
      ...(filter.verdict !== undefined && { verdict: filter.verdict }),
      ...(re !== undefined && { $or: [{ repo: re }, { headRef: re }, { headSha: re }] }),
    };
    const docs = await this.runs()
      .find(query)
      .sort(sortBy(page.sort ?? 'updatedAt', 'createdAt', page.order ?? 'desc'))
      .skip(page.offset ?? 0)
      .limit(page.limit)
      .toArray();
    return {
      items: docs.map((doc) => reviewRunDocSchema.parse(doc)),
      total: await this.runs().countDocuments(query),
    };
  }

  /** How many reviews of this repo's PRs are still open (waiting, or running). */
  async openCount(repo: string): Promise<number> {
    return this.runs().countDocuments({ repo, status: { $in: [...OPEN_REVIEW_STATUSES] } });
  }

  /** Stops the open reviews of a repo that is deleted; returns how many stopped. */
  async cancelOpenOf(repo: string, now = new Date()): Promise<number> {
    const result = await this.runs().updateMany(
      { repo, status: { $in: [...OPEN_REVIEW_STATUSES] } },
      { $set: { status: 'cancelled', updatedAt: now, finishedAt: now } },
    );
    return result.modifiedCount;
  }

  /**
   * Open runs that began to wait before `before` and whose wait has not been ended yet: what the gate's timeout
   * looks at. Oldest first, at most `limit`. A run whose PR was closed is not open, so it is not here.
   */
  async openBefore(before: Date, limit = 200): Promise<ReviewRunDoc[]> {
    const docs = await this.runs()
      .find({
        status: { $in: [...OPEN_REVIEW_STATUSES] },
        timedOutAt: { $exists: false },
        $or: [
          { waitingSince: { $lt: before } },
          { waitingSince: { $exists: false }, createdAt: { $lt: before } },
        ],
      })
      .sort({ createdAt: 1 })
      .limit(limit)
      .toArray();
    return docs.map((d) => reviewRunDocSchema.parse(d));
  }

  /**
   * Marks the run's wait as ended, once, and only while the run is still open. Returns whether this
   * call did it, so two workers sweeping at the same time do not both post the check.
   */
  async markTimedOut(key: ReviewKey, now = new Date()): Promise<boolean> {
    const result = await this.runs().updateOne(
      { ...key, status: { $in: [...OPEN_REVIEW_STATUSES] }, timedOutAt: { $exists: false } },
      { $set: { timedOutAt: now } },
    );
    return result.modifiedCount === 1;
  }

  /**
   * Records that the override label was added at this head, and by whom. Returns the run, or
   * `undefined` when there is none for this head or its PR was closed. A later attempt replaces an
   * earlier one: the last person to add the label is the one who counts.
   */
  async setOverride(
    key: ReviewKey,
    override: NonNullable<ReviewRunDoc['override']>,
  ): Promise<ReviewRunDoc | undefined> {
    // Checked before it is written, so a value that does not fit is never stored.
    const checked = overrideSchema.parse(override);
    const doc = await this.runs().findOneAndUpdate(
      { ...key, prClosedAt: { $exists: false } },
      { $set: { override: checked } },
      { returnDocument: 'after' },
    );
    return doc === null ? undefined : reviewRunDocSchema.parse(doc);
  }

  /** Takes the override away, when the label is removed. Returns the run, or `undefined` as for `setOverride`. */
  async clearOverride(key: ReviewKey): Promise<ReviewRunDoc | undefined> {
    const doc = await this.runs().findOneAndUpdate(
      { ...key, prClosedAt: { $exists: false } },
      { $unset: { override: '' } },
      { returnDocument: 'after' },
    );
    return doc === null ? undefined : reviewRunDocSchema.parse(doc);
  }

  /** Takes the mark back, when the check could not be posted, so the next sweep tries again. */
  async clearTimedOut(key: ReviewKey): Promise<void> {
    await this.runs().updateOne({ ...key }, { $unset: { timedOutAt: '' } });
  }

  async get(key: ReviewKey): Promise<ReviewRunDoc | undefined> {
    const doc = await this.runs().findOne({ ...key });
    return doc === null ? undefined : reviewRunDocSchema.parse(doc);
  }

  private runs() {
    return this.db.collection(COLLECTIONS.reviewRuns);
  }
}
