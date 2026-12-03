/** A pull request of a registered repo. */
export interface PullRequestRef {
  repo: RepoRef;
  pr: number;
}

/** One inline comment to place on a file of the pull request. */
export interface InlineCommentInput {
  /** Identifies the comment across pushes; results come back under it. */
  key: string;
  /** What `body` starts with, so the comment can be found again and edited in place. */
  marker: string;
  path: string;
  line: number;
  /** Which version of the file `line` belongs to; `base` for a line the PR removed. */
  side: 'base' | 'head';
  body: string;
  /**
   * Files to put the comment in when `path` has no changed line to hold it. A federation module is
   * declared in a config file, but the PR changes the entry file that lists its exports; the
   * comment then goes on the first line the PR changed in the first of these that it changed.
   */
  fallbackPaths?: readonly string[];
}

export interface InlineResult {
  key: string;
  /** Absent when the comment was not placed. */
  commentId?: number;
  /**
   * `not-in-diff`: GitHub only takes comments on lines the PR changed or shows, so it stays in the
   * summary. `not-created`: the comment would be new and the caller asked for none to be created.
   */
  action: PostAction | 'not-in-diff' | 'not-created';
}

/** A commit of a registered repo, the thing a check run is reported on. */
export interface CommitRef {
  repo: RepoRef;
  headSha: string;
}

export const CHECK_CONCLUSIONS = ['success', 'neutral', 'failure', 'cancelled', 'skipped'] as const;

/** A check on a commit, as the review reports it. `conclusion` is set exactly when `state` is `completed`. */
export interface CheckInput {
  /** The name branch protection lists as a required check. */
  name: string;
  state: 'pending' | 'running' | 'completed';
  conclusion?: (typeof CHECK_CONCLUSIONS)[number];
  title: string;
  summary: string;
}

export type PostAction = 'created' | 'updated' | 'unchanged';

/** What the hub writes to a pull request. Everything it posts is rendered by code from templates. */
export interface ReviewPublisher {
  /**
   * Posts the summary, or edits the one this App posted before: found by `marker` at the start
   * of its body, and only among comments the App itself made.
   */
  upsertSummary(
    target: PullRequestRef,
    marker: string,
    body: string,
  ): Promise<{ commentId: number; action: PostAction }>;

  /**
   * Places inline comments on the PR's diff at its head commit. New ones go in one review (one
   * notification); ones this App placed before are edited in place, found by their marker. A
   * comment on a line outside the diff is not placed and is reported as such. With
   * `create: false` none is created: only the ones that already exist are kept up to date.
   */
  publishInline(
    target: PullRequestRef,
    headSha: string,
    comments: readonly InlineCommentInput[],
    options?: { create?: boolean },
  ): Promise<InlineResult[]>;

  /**
   * Edits the App's own inline comments on a PR that `retire` says are out of date: it is given a
   * comment's body and returns the new body, or `undefined` to leave the comment as it is. Only
   * comments this App's bot wrote are offered, never anyone else's; none is deleted. Returns how
   * many were edited.
   */
  retireInline?(
    target: PullRequestRef,
    retire: (body: string) => string | undefined,
  ): Promise<number>;

  /**
   * The files a pull request changes, each with its patch when the host shows one (binary and very
   * large files have none). Read-only; present when the host can list them. At most 3,000 files.
   */
  changedFiles?(target: PullRequestRef): Promise<ChangedFile[]>;

  /**
   * Reports the check on a commit: creates it, or updates the one this App made with the same
   * name (a run per push, and a retried job never makes a second).
   */
  setCheck(target: CommitRef, check: CheckInput): Promise<{ checkId: number; action: PostAction }>;
}

/** One file of a pull request, as the host lists it. */
export interface ChangedFile {
  path: string;
  /** The unified diff of the file; absent for a binary or very large file. */
  patch?: string;
}

/** What a person may do in a repo, as the host says: the four levels every host maps its roles to. */
export type RepoPermission = 'admin' | 'write' | 'read' | 'none';

/** What an adapter needs to know about a registered repo. */
export interface RepoRef {
  repoId: string;
  gitUrl: string;
  trackedBranch: string;
}

/**
 * A short-lived credential for cloning over https. It reaches git through its environment
 * (never a URL, an argument or a file), and only for requests to `origin`.
 */
export interface CloneCredentials {
  /** The https origin the credential is for, such as `https://github.com`. */
  origin: string;
  username: string;
  /** Secret. Never log it, store it or put it in an error. */
  token: string;
}

/** Where and how to clone a repo. */
export interface CloneAccess {
  /** The https URL to clone, without credentials. */
  url: string;
  /** Absent when the repo is cloned anonymously (a public repo, no App configured). */
  credentials?: CloneCredentials;
}

/**
 * A git host the hub can read repos from (architecture: Git layer). GitHub is the first; GitLab
 * and Bitbucket implement the same interface. Everything host-specific lives behind it: how a
 * repo URL is read, how access is obtained, and how a branch's head commit is found.
 */
export interface GitHostAdapter {
  /** Present when the host can take comments; GitHub is the first. */
  readonly publisher?: ReviewPublisher;
  /** The id stored on a repo as `host`, such as `github`. */
  readonly id: string;
  /** Throws a typed error if `gitUrl` is not a repository on this host. */
  assertRepoUrl(gitUrl: string): void;
  /** Access for cloning the repo now. May call the host's API, so it can fail transiently. */
  cloneAccess(repo: RepoRef): Promise<CloneAccess>;
  /** The commit the tracked branch points at now. */
  headOf(repo: RepoRef): Promise<string>;
  /**
   * The text of one file at one commit, for showing the review agent the code around a use
   * (architecture: Review agent, Tools: read-only). `undefined` when it cannot be read: not
   * there, too large, not text, or not visible to the hub. Never writes anything.
   */
  readFile?(repo: RepoRef, path: string, commitSha: string): Promise<string | undefined>;
  /**
   * What `login` may do in the repo (who may use the override label). `none` for a
   * person the host does not know or who has no access. A host that is down or limiting requests
   * throws, so the caller can tell "no" from "could not find out". Never writes anything.
   */
  permissionOf?(repo: RepoRef, login: string): Promise<RepoPermission>;
}
