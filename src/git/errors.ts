import { AppError } from '../lib/errors.js';

/** The URL or ref is not one we will hand to git; nothing was run. */
export class GitUrlRejectedError extends AppError {
  constructor(message: string) {
    super('GIT_URL_REJECTED', message, 400);
  }
}

/** A review prompt URL we will not fetch; nothing was requested. */
export class PromptUrlRejectedError extends AppError {
  constructor(message: string) {
    super('PROMPT_URL_REJECTED', message, 400);
  }
}

/** git ran and failed (unknown repo, no access, network). `detail` is git's trimmed stderr. */
export class GitCloneFailedError extends AppError {
  readonly detail: string;

  constructor(url: string, detail: string, options?: ErrorOptions) {
    super('GIT_CLONE_FAILED', `Could not clone ${url}`, 502, options);
    this.detail = detail;
  }
}

export class GitCloneTimeoutError extends AppError {
  constructor(url: string, timeoutMs: number) {
    super('GIT_CLONE_TIMEOUT', `Cloning ${url} took longer than ${timeoutMs} ms`, 504);
  }
}

export class GitRepoTooLargeError extends AppError {
  constructor(url: string, maxBytes: number) {
    super('GIT_REPO_TOO_LARGE', `${url} is larger than the ${maxBytes} byte limit`, 413);
  }
}

/**
 * A text fetch (a review prompt at an external URL) that did not give text. `code` says why, and
 * the message names the host and never the path or query, which may hold a token.
 */
export class TextFetchError extends AppError {
  constructor(
    code:
      | 'TEXT_FETCH_BLOCKED'
      | 'TEXT_FETCH_FAILED'
      | 'TEXT_FETCH_TOO_LARGE'
      | 'TEXT_FETCH_TIMEOUT'
      | 'TEXT_FETCH_NOT_TEXT',
    message: string,
  ) {
    super(code, message, 502);
  }
}
