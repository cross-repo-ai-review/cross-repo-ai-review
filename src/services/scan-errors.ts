import { AppError } from '../lib/errors.js';

/** The job names a repo that is not registered. Retrying cannot help. */
export class ScanRepoNotFoundError extends AppError {
  constructor(repoId: string) {
    super('SCAN_REPO_NOT_FOUND', `No repo ${repoId} is registered`, 404);
  }
}

/** The repo is switched off; scans for it are not run. */
export class ScanRepoDisabledError extends AppError {
  constructor(repoId: string) {
    super('SCAN_REPO_DISABLED', `Scanning is switched off for ${repoId}`, 409);
  }
}

/** What was checked out is not the commit the job asked for, so nothing is stored. */
export class ScanShaMismatchError extends AppError {
  constructor(expected: string, actual: string) {
    super('SCAN_SHA_MISMATCH', `Expected commit ${expected} but checked out ${actual}`, 422);
  }
}

/** The repo names a git host the hub has no adapter for (a repo registered by development tooling). */
export class ScanHostUnsupportedError extends AppError {
  constructor(host: string) {
    super('SCAN_HOST_UNSUPPORTED', `The hub has no adapter for the git host ${host}`, 422);
  }
}

/** The job's time ran out, or its worker is shutting down; the scan stopped before storing anything. */
export class ScanAbortedError extends AppError {
  constructor() {
    super('SCAN_ABORTED', 'The scan was stopped before it finished', 503);
  }
}

/** The thread that scans a repo died or failed without a result (a bug in a parser, say). Retried. */
export class ScanWorkerCrashedError extends AppError {
  constructor(detail: string) {
    super('SCAN_WORKER_CRASHED', `The scan thread stopped without a result: ${detail}`, 500);
  }
}

/** Scanning needed more memory than the limit. The same repo needs the same memory, so retrying cannot help. */
export class ScanOutOfMemoryError extends AppError {
  constructor(limitMb: number) {
    super('SCAN_OUT_OF_MEMORY', `Scanning the repo needed more than ${limitMb} MB`, 422);
  }
}
