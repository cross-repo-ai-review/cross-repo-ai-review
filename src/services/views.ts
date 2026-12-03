/** How stored documents are shown through the hub API. */
import type { RepoSummary, ScanJobView } from './hub-views.js';
import type { BrainDoc, BrainVersionHeader, RepoDoc } from '../brain/documents.js';
import type { ScanJobDoc } from '../jobs/scan-jobs.js';

const DAY_MS = 86_400_000;
/** The built-in value of `retention.deletedRepoDays`, for callers that are not given the setting. */
export const DEFAULT_KEEP_DELETED_DAYS = 15;

/** `keepDeletedDays` is the setting `retention.deletedRepoDays`, so a deleted repo says when it goes. */
export function summaryOf(
  repo: RepoDoc,
  brain: BrainDoc | undefined,
  keepDeletedDays = DEFAULT_KEEP_DELETED_DAYS,
  /** Whether a recommended review prompt can be offered for the repo; none when the library is not given. */
  recommended?: (repo: RepoDoc) => boolean,
): RepoSummary {
  return {
    repoId: repo.repoId,
    host: repo.host,
    gitUrl: repo.gitUrl,
    trackedBranch: repo.trackedBranch,
    enabled: repo.enabled,
    localOnly: repo.localOnly,
    reviewPromptUrl: repo.reviewPromptUrl ?? null,
    deletedAt: repo.deletedAt?.toISOString() ?? null,
    purgeAt:
      repo.deletedAt === undefined
        ? null
        : new Date(repo.deletedAt.getTime() + keepDeletedDays * DAY_MS).toISOString(),
    brain: {
      state: brain?.state ?? 'unscanned',
      version: brain !== undefined && brain.currentVersion > 0 ? brain.currentVersion : null,
      commitSha:
        brain?.currentVersion === undefined || brain.currentVersion === 0 ? null : brain.commitSha,
      updatedAt: brain?.updatedAt.toISOString() ?? null,
    },
    recommendedPrompt: recommended?.(repo) ?? false,
  };
}

export function countsOf(header: BrainVersionHeader) {
  return {
    exposes: header.sections.exposes.items,
    consumes: header.sections.consumes.items,
    problems: header.sections.problems.items,
  };
}

export function scanOf(job: ScanJobDoc): ScanJobView {
  return {
    repoId: job.repoId,
    sha: job.sha,
    type: job.type,
    status: job.status,
    attempts: job.attempts,
    ...(job.error !== undefined && { error: job.error }),
    ...(job.brainVersion !== undefined && { brainVersion: job.brainVersion }),
    createdAt: job.createdAt.toISOString(),
    updatedAt: job.updatedAt.toISOString(),
    ...(job.startedAt !== undefined && { startedAt: job.startedAt.toISOString() }),
    ...(job.finishedAt !== undefined && { finishedAt: job.finishedAt.toISOString() }),
  };
}
