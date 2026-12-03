import type { Logger } from 'pino';
import type { ScanJobView, RepoSummary } from './hub-views.js';
import type { AuditLog } from '../audit/audit-log.js';
import { createAudited, type AuditContext } from '../audit/audited.js';
import {
  RepoBusyError,
  RepoDisabledError,
  RepoNotDeletedError,
  RepoNotRegisteredError,
  ReviewNotFoundError,
  ReviewNotRerunnableError,
} from '../brain/errors.js';
import type { ScanJobs } from '../jobs/scan-jobs.js';
import type { ReviewQueue } from '../review/queue.js';
import type { RecommendedPrompts } from '../review/recommended-prompts/service.js';
import { createHash } from 'node:crypto';
import type { fetchText } from '../git/fetch-text.js';
import type { UrlPolicy } from '../git/policy.js';
import { loadReviewPrompt } from '../review/prompt-loader.js';
import { parseMarker } from '../review/recommended-prompts/assemble.js';
import type { ReviewPromptCheck } from './hub-views.js';
import type { ReviewKey, ReviewRuns } from '../review/runs.js';
import type { BrainStore, RepoPatch } from '../brain/store.js';
import type { GitHosts } from '../hosts/registry.js';
import type { ScanType } from '../jobs/scan-jobs.js';
import type { EnqueueResult } from '../jobs/scan-queue.js';
import type { ScanKey } from '../jobs/scan-jobs.js';
import { ValidationError } from '../lib/errors.js';
import type { RegisterRepoInput, RegistryService } from './registry.js';
import { DEFAULT_KEEP_DELETED_DAYS, scanOf, summaryOf } from './views.js';

export type AdminContext = AuditContext;

export interface EnqueueScanInput {
  /** The commit to scan; the head of the tracked branch when omitted. */
  sha?: string;
  type: ScanType;
  /** Run again a scan that already succeeded or died. */
  force: boolean;
}

export interface ScanRequested {
  /** False when that scan is running, or already succeeded or died, and `force` was not asked. A scan still waiting is put on the queue again (a no-op if it is there) and counts as accepted. */
  accepted: boolean;
  scan: ScanJobView;
}

/** A review that was put back on the queue. */
export interface ReviewRerun {
  repo: string;
  pr: number;
  headSha: string;
  status: 'pending';
  /** How many times this review has been run again, this one included. */
  reruns: number;
}

/** What an admin changes: repos, scans and reviews. Every change leaves an audit entry. */
export interface AdminService {
  createRepo(input: RegisterRepoInput, ctx: AdminContext): Promise<RepoSummary>;
  updateRepo(repoId: string, patch: RepoPatch, ctx: AdminContext): Promise<RepoSummary>;
  enqueueScan(repoId: string, input: EnqueueScanInput, ctx: AdminContext): Promise<ScanRequested>;
  /**
   * Deletes a repo the soft way: it is hidden from every list and answer and its open reviews stop,
   * and it can be restored until the nightly clean-up removes it (`retention.deletedRepoDays`).
   */
  deleteRepo(repoId: string, ctx: AdminContext): Promise<RepoSummary>;
  /** Brings a deleted repo back as it was. */
  restoreRepo(repoId: string, ctx: AdminContext): Promise<RepoSummary>;
  /** Removes a deleted repo for good, at once, with its brain, scans, reviews and findings. */
  purgeRepo(repoId: string, ctx: AdminContext): Promise<void>;
  /**
   * Runs a review again: the newest review of an open PR, once it has finished or was skipped
   * because its baseline could not be compared. Its comment and check catch up with the brain as
   * it is now. Throws `REVIEW_NOT_FOUND`, or `REVIEW_NOT_RERUNNABLE` when it cannot be run again.
   */
  rerunReview(key: ReviewKey, ctx: AdminContext): Promise<ReviewRerun>;
  /**
   * Whether the hub can read a review prompt at an address as a review would, with the same loader:
   * a file of the repo is read from its tracked branch and never from a pull request, any other
   * `https` address through the safe fetcher. It saves nothing: the admin saves the address with
   * `updateRepo` once it is readable. The attempt is audited without the text.
   */
  checkReviewPrompt(repoId: string, url: string, ctx: AdminContext): Promise<ReviewPromptCheck>;
}

export interface AdminOptions {
  store: () => Promise<BrainStore>;
  registry: RegistryService;
  hosts: GitHosts;
  queue: { enqueue(key: ScanKey, options?: { force?: boolean }): Promise<EnqueueResult> };
  audit: AuditLog;
  logger: Logger;
  jobs: ScanJobs;
  reviews: ReviewRuns;
  reviewQueue: Pick<ReviewQueue, 'enqueue'>;
  /** Days a deleted repo can be restored (`retention.deletedRepoDays`). */
  keepDeletedDays?: () => number;
  /** The library of reviewed prompt blocks, so a repo's summary says whether a prompt is offered. */
  recommendedPrompts?: RecommendedPrompts;
  /** The address policy of the safe fetcher, for a prompt that is not a file of the repo. */
  policy?: UrlPolicy;
  /** Replaceable in tests. */
  fetchPrompt?: typeof fetchText;
}

export function createAdminService(options: AdminOptions): AdminService {
  const { registry, hosts, queue, audit, logger, jobs, reviews } = options;
  const keepDays = options.keepDeletedDays ?? (() => DEFAULT_KEEP_DELETED_DAYS);

  const audited = createAudited(audit, logger);

  async function summary(repoId: string): Promise<RepoSummary> {
    const store = await options.store();
    const repo = await store.getRepo(repoId, { includeDeleted: true });
    if (repo === undefined) throw new RepoNotRegisteredError(repoId);
    return summaryOf(
      repo,
      (await store.brainsOf([repoId])).get(repoId),
      keepDays(),
      (r) => options.recommendedPrompts?.offered(r) ?? false,
    );
  }

  /**
   * The index is updated at once so Who Uses This and the impact answers stop (or start again) to
   * count the repo. If that fails, the nightly repair does it.
   */
  async function refreshIndex(store: BrainStore): Promise<void> {
    try {
      await store.requestIndexUpdate();
    } catch (err) {
      logger.error({ err }, 'the index could not be updated after a repo changed');
    }
  }

  return {
    async createRepo(input, ctx) {
      // Refusals by policy (a URL that is not allowed, a repo that exists) are recorded as failed.
      await audited(
        ctx,
        {
          action: 'repo.create',
          target: { type: 'repo', id: input.repoId },
          details: {
            after: {
              host: input.host ?? 'github',
              gitUrl: input.gitUrl,
              trackedBranch: input.trackedBranch,
              ...(input.reviewPromptUrl !== undefined && {
                reviewPromptUrl: input.reviewPromptUrl,
              }),
            },
          },
        },
        () => registry.create(input),
      );
      return summary(input.repoId);
    },

    async updateRepo(repoId, patch, ctx) {
      const store = await options.store();
      // Read before the entry: a repo that is not there is not a change that was attempted.
      const before = await store.getRepo(repoId);
      if (before === undefined) throw new RepoNotRegisteredError(repoId);
      const changes: Record<string, { from: unknown; to: unknown }> = {};
      if (patch.gitUrl !== undefined) changes.gitUrl = { from: before.gitUrl, to: patch.gitUrl };
      if (patch.trackedBranch !== undefined)
        changes.trackedBranch = { from: before.trackedBranch, to: patch.trackedBranch };
      if (patch.enabled !== undefined)
        changes.enabled = { from: before.enabled, to: patch.enabled };
      if (patch.localOnly !== undefined)
        changes.localOnly = { from: before.localOnly, to: patch.localOnly };
      if (patch.reviewPromptUrl !== undefined)
        changes.reviewPromptUrl = {
          from: before.reviewPromptUrl ?? null,
          to: patch.reviewPromptUrl,
        };
      await audited(
        ctx,
        { action: 'repo.update', target: { type: 'repo', id: repoId }, details: { changes } },
        () => registry.update(repoId, patch),
      );
      return summary(repoId);
    },

    async deleteRepo(repoId, ctx) {
      const store = await options.store();
      if ((await store.getRepo(repoId)) === undefined) throw new RepoNotRegisteredError(repoId);
      await audited(
        ctx,
        { action: 'repo.delete', target: { type: 'repo', id: repoId } },
        async () => {
          if ((await store.softDeleteRepo(repoId)) === undefined)
            throw new RepoNotRegisteredError(repoId);
          await reviews.cancelOpenOf(repoId);
        },
      );
      await refreshIndex(store);
      return summary(repoId);
    },

    async restoreRepo(repoId, ctx) {
      const store = await options.store();
      const repo = await store.getRepo(repoId, { includeDeleted: true });
      if (repo === undefined) throw new RepoNotRegisteredError(repoId);
      if (repo.deletedAt === undefined) throw new RepoNotDeletedError(repoId);
      await audited(
        ctx,
        { action: 'repo.restore', target: { type: 'repo', id: repoId } },
        async () => {
          if ((await store.restoreRepo(repoId)) === undefined)
            throw new RepoNotDeletedError(repoId);
        },
      );
      await refreshIndex(store);
      return summary(repoId);
    },

    async purgeRepo(repoId, ctx) {
      const store = await options.store();
      const repo = await store.getRepo(repoId, { includeDeleted: true });
      if (repo === undefined) throw new RepoNotRegisteredError(repoId);
      if (repo.deletedAt === undefined) throw new RepoNotDeletedError(repoId);
      await audited(
        ctx,
        { action: 'repo.purge', target: { type: 'repo', id: repoId } },
        async () => {
          if ((await jobs.activeCounts(repoId)).running > 0) throw new RepoBusyError(repoId);
          if (!(await store.purgeRepo(repoId))) throw new RepoNotDeletedError(repoId);
        },
      );
    },

    async checkReviewPrompt(repoId, url, ctx) {
      const store = await options.store();
      const repo = await store.getRepo(repoId);
      if (repo === undefined) throw new RepoNotRegisteredError(repoId);
      return audited(
        ctx,
        {
          action: 'repo.review-prompt-check',
          target: { type: 'repo', id: repoId },
          // The address without a query or fragment (a token may ride there), and never the text.
          details: { url: withoutQuery(url) },
        },
        async () => {
          const loaded = await loadReviewPrompt({
            repo: { ...repo, reviewPromptUrl: url },
            adapter: hosts.get(repo.host),
            policy: options.policy ?? { allowedGitHosts: [] },
            ...(options.fetchPrompt !== undefined && { fetch: options.fetchPrompt }),
          });
          if (loaded.state !== 'loaded')
            return {
              repoId,
              url,
              state: 'unreadable' as const,
              reason:
                loaded.state === 'unreadable' ? loaded.reason : 'The review prompt is not set',
            };
          const first = loaded.text.split('\n')[0] ?? '';
          const marker = parseMarker(first);
          const offered = options.recommendedPrompts?.answer(repo).build;
          const same =
            offered !== undefined &&
            createHash('sha256').update(loaded.text.trim()).digest('hex').startsWith(offered.id);
          return {
            repoId,
            url,
            state: 'readable' as const,
            source: loaded.source,
            bytes: Buffer.byteLength(loaded.text, 'utf8'),
            hash: loaded.hash,
            marker:
              marker === undefined
                ? { kind: 'none' as const }
                : { kind: 'recommended' as const, blocks: marker.blocks },
            ...(offered !== undefined && { matchesRecommended: same }),
          };
        },
      );
    },

    async rerunReview(key, ctx) {
      const store = await options.store();
      const run = await reviews.get(key);
      if (run === undefined || (await store.isDeleted(run.repo)))
        throw new ReviewNotFoundError(key.repo, key.pr, key.headSha);
      return audited(
        ctx,
        {
          action: 'review.rerun',
          target: { type: 'review', id: `${key.repo}#${String(key.pr)}` },
          details: { headSha: key.headSha },
        },
        async () => {
          const again = await reviews.requeue(key, undefined, { baselineSkipped: true });
          if (again === undefined)
            throw new ReviewNotRerunnableError(key.repo, key.pr, key.headSha);
          const reruns = again.reruns ?? 1;
          await options.reviewQueue.enqueue(key, reruns);
          return { ...key, status: 'pending' as const, reruns };
        },
      );
    },

    async enqueueScan(repoId, input, ctx) {
      const store = await options.store();
      const repo = await store.getRepo(repoId);
      if (repo === undefined) throw new RepoNotRegisteredError(repoId);
      if (!repo.enabled) throw new RepoDisabledError(repoId);
      // The head is asked of the host before the entry, so the entry names the commit.
      let sha = input.sha;
      if (sha === undefined) {
        const adapter = hosts.get(repo.host);
        if (adapter === undefined)
          throw new ValidationError([
            `sha: required, since repos of host ${repo.host} have no way to look up a branch head`,
          ]);
        sha = await adapter.headOf(repo);
      }
      const key: ScanKey = { repoId, sha, type: input.type };
      const { job, accepted } = await audited(
        ctx,
        {
          action: 'scan.enqueue',
          target: { type: 'repo', id: repoId },
          details: { sha, type: input.type, force: input.force },
        },
        () => queue.enqueue(key, { force: input.force }),
      );
      return { accepted, scan: scanOf(job) };
    },
  };
}

/** An address as the audit log keeps it: no query and no fragment, which is where a token would be. */
function withoutQuery(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`.slice(0, 500);
  } catch {
    return 'not an address';
  }
}
