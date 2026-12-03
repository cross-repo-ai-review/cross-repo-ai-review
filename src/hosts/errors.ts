import { AppError } from '../lib/errors.js';

/** The repo's URL is not a repository on the host its adapter reads. */
export class GitRepoUrlUnsupportedError extends AppError {
  constructor(message: string) {
    super('GIT_REPO_URL_UNSUPPORTED', message, 400);
  }
}

/** The App is configured but has not been installed on this repo. An admin has to install it. */
export class GitHubAppNotInstalledError extends AppError {
  constructor(owner: string, repo: string) {
    super(
      'GITHUB_APP_NOT_INSTALLED',
      `The GitHub App is not installed on ${owner}/${repo}; install it for that repository, then scan again`,
      409,
    );
  }
}

/**
 * GitHub refused the App's credentials or the permissions asked for. The messages say what to
 * check and never carry anything from the request.
 */
export class GitHubAppAuthFailedError extends AppError {
  constructor(detail: string) {
    super('GITHUB_APP_AUTH_FAILED', `GitHub refused the App: ${detail}`, 502);
  }
}

/** Posting a review needs a GitHub App; unlike a clone, it cannot be done anonymously. */
export class GitHubAppRequiredError extends AppError {
  constructor() {
    super(
      'GITHUB_APP_REQUIRED',
      'Posting a review needs the GitHub App to be set up (pnpm secrets github-app set)',
      409,
    );
  }
}

/** The pull request does not exist or the App cannot see it (closed and deleted, or the repo changed). */
export class GitHubPullRequestNotFoundError extends AppError {
  constructor(owner: string, repo: string, pr: number) {
    super(
      'GITHUB_PR_NOT_FOUND',
      `${owner}/${repo} has no pull request ${String(pr)}, or the App cannot see it`,
      404,
    );
  }
}

/** The file is not at that path and commit, or the App cannot see it. Callers treat it as "could not read". */
export class GitHubFileNotFoundError extends AppError {
  constructor(owner: string, repo: string) {
    super('GITHUB_FILE_NOT_FOUND', `A file of ${owner}/${repo} could not be read`, 404);
  }
}

/** The person is not known to the host, or the App cannot see them. Callers treat it as no access. */
export class GitHubUserNotFoundError extends AppError {
  constructor(owner: string, repo: string) {
    super('GITHUB_USER_NOT_FOUND', `A person could not be found for ${owner}/${repo}`, 404);
  }
}

/** The commit does not exist in the repo or the App cannot see it (a force push removed it, say). */
export class GitHubCommitNotFoundError extends AppError {
  constructor(owner: string, repo: string, sha: string) {
    super(
      'GITHUB_COMMIT_NOT_FOUND',
      `${owner}/${repo} has no commit ${sha.slice(0, 12)}, or the App cannot see it`,
      404,
    );
  }
}

/** GitHub could not be reached or is limiting requests. Trying again later may work. */
export class GitHubApiUnavailableError extends AppError {
  /**
   * When GitHub limited the request, the time it said to try again (its `Retry-After`, or the
   * reset of the rate limit), so a job waits exactly that long instead of guessing.
   */
  readonly retryAt: Date | undefined;

  constructor(detail: string, retryAt?: Date) {
    super('GITHUB_API_UNAVAILABLE', `The GitHub API is not available: ${detail}`, 503);
    this.retryAt = retryAt;
  }
}

export class GitHubBranchNotFoundError extends AppError {
  constructor(owner: string, repo: string, branch: string) {
    super(
      'GITHUB_BRANCH_NOT_FOUND',
      `${owner}/${repo} has no branch ${branch}, or the hub cannot see it`,
      404,
    );
  }
}
