import { AppError } from '../lib/errors.js';

/**
 * One document that cannot be split any further is over MongoDB's 16 MB limit: a single contract
 * with an enormous signature, or one repo's uses of one contract. A brain with many contracts or
 * a contract with many consumer repos is not this: they are stored as batches and buckets.
 */
export class BrainTooLargeError extends AppError {
  constructor(what: string, bytes: number) {
    super('BRAIN_TOO_LARGE', `${what} is ${bytes} bytes, over MongoDB's 16 MB document limit`);
  }
}

/** A stored version whose entries do not match its header: a batch is missing, short or extra. */
export class BrainVersionIncompleteError extends AppError {
  constructor(repoId: string, version: number, detail: string) {
    super('BRAIN_VERSION_INCOMPLETE', `Version ${version} of ${repoId} is damaged: ${detail}`);
  }
}

/** Writers kept racing for the same next version; the caller may retry the whole save. */
export class BrainVersionConflictError extends AppError {
  constructor(repoId: string) {
    super('BRAIN_VERSION_CONFLICT', `Could not claim a new brain version for ${repoId}`, 409);
  }
}

/**
 * Another worker holds a live lock on this repo's brain; retry later. `retryAt` is when that
 * lock runs out if its holder never renews it (a crashed worker), when it could be read.
 */
export class BrainLockedError extends AppError {
  constructor(
    repoId: string,
    readonly retryAt?: Date,
  ) {
    super('BRAIN_LOCKED', `The brain of ${repoId} is being updated by another worker`, 409);
  }
}

/**
 * This worker no longer holds the lock (it expired and another worker took over, or heartbeats
 * could not reach the database). Nothing it wrote after that point is made current.
 */
export class BrainLockLostError extends AppError {
  constructor(repoId: string, options?: ErrorOptions) {
    super('BRAIN_LOCK_LOST', `The lock on the brain of ${repoId} was lost`, 409, options);
  }

  /** The error that aborted a writer's signal, or a new one when it carries something else. */
  static from(reason: unknown, repoId: string): BrainLockLostError {
    return reason instanceof BrainLockLostError ? reason : new BrainLockLostError(repoId);
  }
}

/**
 * This updater no longer holds the index lock (it stalled past its lifetime and another took
 * over), so nothing it computed was written.
 */
export class IndexUpdateLostError extends AppError {
  constructor() {
    super(
      'INDEX_UPDATE_LOST',
      'The reverse index updater lost its lock before it could commit',
      409,
    );
  }
}

/** Another updater is running; it will pick up the change before it finishes. */
export class IndexBusyError extends AppError {
  constructor() {
    super('INDEX_BUSY', 'Another updater is already updating the reverse index', 409);
  }
}

export class IndexUpdateStuckError extends AppError {
  constructor(passes: number) {
    super('INDEX_UPDATE_STUCK', `The reverse index was still changing after ${passes} passes`);
  }
}

/** The buckets of one contract disagree about its provider; they were read across a write or are damaged. */
export class IndexInconsistentError extends AppError {
  constructor(contractId: string) {
    super(
      'INDEX_INCONSISTENT',
      `The reverse index buckets of ${contractId} disagree about its provider`,
    );
  }
}

/** No repo with this id is registered. */
export class RepoNotRegisteredError extends AppError {
  constructor(repoId: string) {
    super('REPO_NOT_FOUND', `No repo ${repoId} is registered`, 404);
  }
}

/** No review of this PR at this commit exists. */
export class ReviewNotFoundError extends AppError {
  constructor(repo: string, pr: number, headSha: string) {
    super(
      'REVIEW_NOT_FOUND',
      `No review of ${repo} PR ${String(pr)} at ${headSha.slice(0, 7)}`,
      404,
    );
  }
}

/** The review cannot be run again: it is not finished, a newer head exists, or the PR is closed. */
export class ReviewNotRerunnableError extends AppError {
  constructor(repo: string, pr: number, headSha: string) {
    super(
      'REVIEW_NOT_RERUNNABLE',
      `The review of ${repo} PR ${String(pr)} at ${headSha.slice(0, 7)} cannot be run again: only the newest review of an open pull request can be, once it has finished`,
      409,
    );
  }
}

/** A repo with this id is already registered; change it instead of registering it again. */
export class RepoExistsError extends AppError {
  constructor(repoId: string) {
    super('REPO_EXISTS', `A repo ${repoId} is already registered`, 409);
  }
}

/** The repo was deleted and is waiting to be purged; restore it or purge it before registering it again. */
export class RepoDeletedError extends AppError {
  constructor(repoId: string) {
    super(
      'REPO_DELETED',
      `Repo ${repoId} was deleted and is waiting to be removed; restore it or remove it for good first`,
      409,
    );
  }
}

/** The repo is not deleted, so there is nothing to restore or purge. */
export class RepoNotDeletedError extends AppError {
  constructor(repoId: string) {
    super('REPO_NOT_DELETED', `Repo ${repoId} is not deleted`, 409);
  }
}

/** A scan of the repo is running; remove it for good when the scan has finished. */
export class RepoBusyError extends AppError {
  constructor(repoId: string) {
    super('REPO_BUSY', `A scan of ${repoId} is running; try again when it has finished`, 409);
  }
}

/** The repo is switched off, so nothing is scanned for it until it is enabled again. */
export class RepoDisabledError extends AppError {
  constructor(repoId: string) {
    super('REPO_DISABLED', `Repo ${repoId} is disabled; enable it before scanning`, 409);
  }
}
