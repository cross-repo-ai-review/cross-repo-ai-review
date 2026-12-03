import type { Db } from 'mongodb';
import { COLLECTIONS, DOCUMENT_SCHEMA_VERSION } from '../db/collections.js';
import {
  fingerprintOf,
  findingDocSchema,
  SEVERITIES,
  type AgentFinding,
  type FindingDoc,
} from './findings.js';
import { confidenceOf, stageOf, type Outcome } from './finding-analytics.js';
import { MAX_FIXED_ISSUES, type Issue, type IssueLedger } from './issues.js';
import type { ReviewKey } from './runs.js';

/** A PR can carry at most this many findings (see `MAX_FINDINGS`), so reads never need paging. */
const MAX_PER_RUN = 100;
const MAX_FINGERPRINTS = 500;

export interface NewFindings {
  key: ReviewKey;
  /** The snapshot the run read. */
  brainVersions: readonly { repoId: string; version: number }[];
  findings: readonly AgentFinding[];
  /** Findings the verifier confirmed; the others are kept as low-confidence only if config says so. */
  verified: boolean;
  /** The review of the PR this run is (`reviewNo` of the run); the lifecycle is not kept without it. */
  review?: number;
  now?: Date;
}

/** The id of a run in maps and links: `repo#pr#headSha`. */
export const runIdOf = (key: ReviewKey): string => `${key.repo}#${String(key.pr)}#${key.headSha}`;

/**
 * Kept findings (architecture: Data model, `findings`). Never pruned: analytics and the outcome of
 * each finding need them for the life of the installation. A finding belongs to one run, named by
 * the run's key.
 */
export class Findings {
  constructor(private readonly db: Db) {}

  /**
   * Stores a run's findings. Idempotent: a finding whose fingerprint the run already holds is left
   * as it is, so a retried job adds nothing, and the same problem found twice in one run counts
   * once. Returns how many were new.
   */
  async saveForRun(input: NewFindings): Promise<number> {
    const now = input.now ?? new Date();
    const byFingerprint = new Map<string, FindingDoc>();
    for (const finding of input.findings) {
      const fingerprint = fingerprintOf(finding);
      if (byFingerprint.has(fingerprint)) continue;
      byFingerprint.set(
        fingerprint,
        findingDocSchema.parse({
          ...finding,
          schemaVersion: DOCUMENT_SCHEMA_VERSION,
          ...input.key,
          fingerprint,
          brainVersions: input.brainVersions,
          verified: input.verified,
          confidence: confidenceOf(finding, input.verified),
          ...(stageOf(finding) !== undefined && { estimatedStage: stageOf(finding) }),
          outcome: 'open',
          outcomeAt: now,
          createdAt: now,
        }),
      );
    }
    if (byFingerprint.size === 0) return 0;
    const lifecycle = await this.lifecycleOf(input, [...byFingerprint.keys()]);
    for (const [fingerprint, doc] of byFingerprint) {
      const known = lifecycle.get(fingerprint);
      if (known !== undefined) byFingerprint.set(fingerprint, { ...doc, ...known });
    }
    const result = await this.collection().bulkWrite(
      [...byFingerprint.values()].map((doc) => ({
        updateOne: {
          filter: { ...input.key, fingerprint: doc.fingerprint },
          update: { $setOnInsert: doc },
          upsert: true,
        },
      })),
      { ordered: false },
    );
    return result.upsertedCount;
  }

  /**
   * What the earlier heads of this PR say about each problem: the first review that found it, and
   * whether the newest earlier record of it had been fixed (it is back). Nothing without a review
   * number, which a run of before the lifecycle does not have.
   */
  private async lifecycleOf(
    input: NewFindings,
    fingerprints: readonly string[],
  ): Promise<Map<string, Pick<FindingDoc, 'review' | 'firstReview' | 'reopened'>>> {
    const out = new Map<string, Pick<FindingDoc, 'review' | 'firstReview' | 'reopened'>>();
    if (input.review === undefined) return out;
    const earlier = await this.collection()
      .find(
        {
          repo: input.key.repo,
          pr: input.key.pr,
          headSha: { $ne: input.key.headSha },
          fingerprint: { $in: fingerprints.slice(0, MAX_FINGERPRINTS) },
        },
        {
          projection: {
            _id: 0,
            fingerprint: 1,
            review: 1,
            firstReview: 1,
            outcome: 1,
            createdAt: 1,
          },
        },
      )
      .sort({ createdAt: -1 })
      .toArray();
    for (const fingerprint of fingerprints) {
      const mine = earlier.filter((d) => d['fingerprint'] === fingerprint);
      // A finding stored before the lifecycle counts as found in review 1.
      const first = mine.reduce<number>(
        (low, d) => Math.min(low, (d['firstReview'] ?? d['review'] ?? 1) as number),
        input.review,
      );
      out.set(fingerprint, {
        review: input.review,
        firstReview: first,
        ...(mine[0]?.['outcome'] === 'fixed' && { reopened: true }),
      });
    }
    return out;
  }

  /**
   * The issue list of a review. Open: what the review shows now, with the review
   * that first found each. Fixed: what earlier heads of the PR had and this one does not, each
   * judged by its newest earlier record, so an issue that came back is open and one that was
   * fixed stays listed. The review's own repo-review notes only count as fixed when the repo
   * review ran in this review: a step that did not run says nothing about them.
   */
  async ledgerFor(input: {
    key: ReviewKey;
    review: number;
    shown: readonly AgentFinding[];
    repoReviewRan: boolean;
  }): Promise<IssueLedger> {
    const stored = new Map(
      (await this.listForRun(input.key)).map((d) => [d.fingerprint, d] as const),
    );
    const shownFingerprints = new Set<string>();
    const open: Issue[] = [];
    for (const finding of input.shown) {
      const fingerprint = fingerprintOf(finding);
      if (shownFingerprints.has(fingerprint)) continue;
      shownFingerprints.add(fingerprint);
      const doc = stored.get(fingerprint);
      open.push({
        fingerprint,
        title: finding.title,
        severity: finding.severity,
        foundIn: doc?.firstReview ?? input.review,
        uses: finding.consumers.length,
        ...(doc?.reopened === true && { reopened: true }),
      });
    }
    const earlier = await this.collection()
      .find(
        { repo: input.key.repo, pr: input.key.pr, headSha: { $ne: input.key.headSha } },
        { projection: { _id: 0 } },
      )
      .sort({ createdAt: -1 })
      .limit(MAX_FINGERPRINTS)
      .toArray();
    const newest = new Map<string, FindingDoc>();
    for (const raw of earlier) {
      const doc = findingDocSchema.parse(raw);
      if (!newest.has(doc.fingerprint)) newest.set(doc.fingerprint, doc);
    }
    const fixed: Issue[] = [];
    for (const [fingerprint, doc] of newest) {
      if (shownFingerprints.has(fingerprint)) continue;
      if (!doc.verified && !input.repoReviewRan) continue;
      fixed.push({
        fingerprint,
        title: doc.title,
        severity: doc.severity,
        foundIn: doc.firstReview ?? doc.review ?? 1,
        uses: doc.consumers.length,
        fixedInSha: doc.fixedInSha ?? input.key.headSha,
        fixedInReview: doc.fixedInReview ?? input.review,
      });
    }
    // Newest fixed first; the oldest are the ones dropped when there are more than are shown.
    fixed.sort((a, b) => (b.fixedInReview ?? 0) - (a.fixedInReview ?? 0));
    return {
      review: input.review,
      open,
      fixed: fixed.slice(0, MAX_FIXED_ISSUES),
      moreFixed: Math.max(0, fixed.length - MAX_FIXED_ISSUES),
    };
  }

  /** How many findings each of these runs has, by `repo#pr#headSha`; a run with none is absent. */
  async countForRuns(keys: readonly ReviewKey[]): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    if (keys.length === 0) return counts;
    const rows = await this.collection()
      .aggregate<{ _id: ReviewKey; n: number }>([
        { $match: { $or: keys.map((k) => ({ repo: k.repo, pr: k.pr, headSha: k.headSha })) } },
        { $group: { _id: { repo: '$repo', pr: '$pr', headSha: '$headSha' }, n: { $sum: 1 } } },
      ])
      .toArray();
    for (const row of rows) counts.set(runIdOf(row._id), row.n);
    return counts;
  }

  /** The run's findings, worst first. */
  async listForRun(key: ReviewKey): Promise<FindingDoc[]> {
    const docs = await this.collection()
      .find(key, { projection: { _id: 0 } })
      .limit(MAX_PER_RUN)
      .toArray();
    const rank = (d: FindingDoc) => SEVERITIES.indexOf(d.severity);
    return docs
      .map((d) => findingDocSchema.parse(d))
      .sort((a, b) => rank(a) - rank(b) || (a.fingerprint < b.fingerprint ? -1 : 1));
  }

  /**
   * The GitHub comment each fingerprint already has from an earlier push of this PR, so a new
   * push edits that comment instead of posting a second one (architecture: PR review flow). The
   * newest comment wins.
   */
  async priorComments(
    repo: string,
    pr: number,
    fingerprints: readonly string[],
  ): Promise<Map<string, number>> {
    const found = new Map<string, number>();
    if (fingerprints.length === 0) return found;
    const docs = await this.collection()
      .find(
        {
          repo,
          pr,
          fingerprint: { $in: fingerprints.slice(0, MAX_FINGERPRINTS) },
          githubCommentId: { $exists: true },
        },
        { projection: { _id: 0, fingerprint: 1, githubCommentId: 1 } },
      )
      .sort({ createdAt: -1 })
      .toArray();
    for (const doc of docs)
      if (!found.has(doc.fingerprint as string))
        found.set(doc.fingerprint as string, doc.githubCommentId as number);
    return found;
  }

  /**
   * Replaces a stored finding's consumers, when the model's notes are added to the uses after the
   * scan's findings were first stored and posted. Nothing else about the finding changes.
   */
  async setConsumers(
    key: ReviewKey,
    fingerprint: string,
    consumers: AgentFinding['consumers'],
  ): Promise<boolean> {
    const result = await this.collection().updateOne(
      { ...key, fingerprint },
      { $set: { consumers } },
    );
    return result.matchedCount === 1;
  }

  /** Replaces a stored finding's suggested fixes, when the fix writer adds them after the scan's findings were stored. */
  async setFixes(
    key: ReviewKey,
    fingerprint: string,
    fixes: AgentFinding['fixes'],
  ): Promise<boolean> {
    const result = await this.collection().updateOne({ ...key, fingerprint }, { $set: { fixes } });
    return result.matchedCount === 1;
  }

  /** Records the comment a finding was posted as. Only the first write counts. */
  async setCommentId(
    key: ReviewKey,
    fingerprint: string,
    githubCommentId: number,
  ): Promise<boolean> {
    const result = await this.collection().updateOne(
      { ...key, fingerprint, githubCommentId: { $exists: false } },
      { $set: { githubCommentId } },
    );
    return result.modifiedCount === 1;
  }

  /**
   * A review of a newer head of the PR has finished and holds `key`'s findings, so what earlier
   * heads of the same PR still had open is settled (architecture: Analytics, Outcome). A finding
   * the new head no longer has was `fixed`. One it still has is `superseded`: the newer record
   * carries it on, so it is counted once. Only records saved before this run was claimed are
   * touched, so a late review of an old head cannot settle a newer one.
   */
  async settleAfter(
    key: ReviewKey,
    claimedAt: Date,
    now = new Date(),
    review?: number,
    options: { repoReviewRan?: boolean } = {},
  ): Promise<{ fixed: number; carried: number }> {
    const current = (
      await this.collection()
        .find(key, { projection: { _id: 0, fingerprint: 1 } })
        .limit(MAX_PER_RUN)
        .toArray()
    ).map((d) => d['fingerprint'] as string);
    const earlier = {
      repo: key.repo,
      pr: key.pr,
      headSha: { $ne: key.headSha },
      createdAt: { $lt: claimedAt },
      outcome: 'open',
    };
    const at = { outcomeAt: now };
    const carried = await this.collection().updateMany(
      { ...earlier, fingerprint: { $in: current } },
      { $set: { outcome: 'superseded' satisfies Outcome, ...at } },
    );
    // A note of the repo review is only fixed by a review in which the repo review ran: one that did
    // not run says nothing about it. Without the flag every finding is settled, as before.
    const fixed = await this.collection().updateMany(
      {
        ...earlier,
        fingerprint: { $nin: current },
        ...(options.repoReviewRan === false && { verified: true }),
      },
      {
        $set: {
          outcome: 'fixed' satisfies Outcome,
          ...at,
          fixedInSha: key.headSha,
          ...(review !== undefined && { fixedInReview: review }),
        },
      },
    );
    return { fixed: fixed.modifiedCount, carried: carried.modifiedCount };
  }

  /**
   * The override label was accepted for this head: its open findings are `overridden`. Taking the
   * label away puts them back to `open`. Returns how many changed.
   */
  async setOverridden(key: ReviewKey, overridden: boolean, now = new Date()): Promise<number> {
    const result = await this.collection().updateMany(
      { ...key, outcome: overridden ? 'open' : 'overridden' },
      { $set: { outcome: overridden ? 'overridden' : 'open', outcomeAt: now } },
    );
    return result.modifiedCount;
  }

  /**
   * The PR was closed: what is still open in it was merged unresolved, or the PR was closed without
   * merging. A finding that was fixed, overridden or carried on keeps its outcome.
   */
  async settleClosed(repo: string, pr: number, merged: boolean, now = new Date()): Promise<number> {
    const result = await this.collection().updateMany(
      { repo, pr, outcome: 'open' },
      {
        $set: {
          outcome: merged ? 'merged_unresolved' : 'closed_unmerged',
          outcomeAt: now,
        },
      },
    );
    return result.modifiedCount;
  }

  private collection() {
    return this.db.collection(COLLECTIONS.findings);
  }
}
