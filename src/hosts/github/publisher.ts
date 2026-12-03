import type { request } from '@octokit/request';
import {
  GitHubApiUnavailableError,
  GitHubAppAuthFailedError,
  GitHubCommitNotFoundError,
  GitHubPullRequestNotFoundError,
} from '../errors.js';
import type {
  ChangedFile,
  CheckInput,
  CommitRef,
  InlineCommentInput,
  InlineResult,
  PostAction,
  PullRequestRef,
  ReviewPublisher,
} from '../types.js';
import { commentableLines, type CommentableLines } from './diff.js';
import type { WriteScope } from './adapter.js';
import { upsertCheckRun, type Call } from './check-runs.js';
import { limited, retryAtOf, statusOf } from './http.js';
import type { GitHubRepo } from './url.js';

/** 100 per page; a PR with more conversation than this is not going to be missing our comment. */
const PER_PAGE = 100;
const MAX_PAGES = 20;
/** GitHub lists at most 3,000 files of a pull request. */
const MAX_FILE_PAGES = 30;

interface WriteAccess {
  writeAccess(
    repo: PullRequestRef['repo'],
    scope: WriteScope,
  ): Promise<{ token: string; appId: number; botLogin: string; target: GitHubRepo }>;
}

interface ReviewComment {
  id: number;
  body?: string | null;
  /** The only thing that says who wrote a review comment: GitHub leaves `performed_via_github_app` empty on them. */
  user?: { login?: string; type?: string } | null;
}

interface IssueComment {
  id: number;
  body?: string | null;
  performed_via_github_app?: { id?: number } | null;
}

/**
 * Writes to pull requests as the GitHub App (architecture: Merge gate, What the PR shows). It
 * uses a token that can comment and nothing else, minted for each call. It edits only comments
 * the App itself made: a comment from anyone else that happens to start with the marker is left
 * alone, so a person cannot make the hub overwrite or fight over their text.
 */
export class GitHubPublisher implements ReviewPublisher {
  constructor(
    private readonly access: WriteAccess,
    private readonly req: typeof request,
    private readonly timeoutMs: number,
  ) {}

  async upsertSummary(
    target: PullRequestRef,
    marker: string,
    body: string,
  ): Promise<{ commentId: number; action: PostAction }> {
    const { token, appId, target: repo } = await this.access.writeAccess(target.repo, 'comments');
    const call = (route: string, parameters: Record<string, unknown>) =>
      this.call(repo, { pr: target.pr }, 'Pull requests: write', route, {
        owner: repo.owner,
        repo: repo.repo,
        ...parameters,
        headers: { authorization: `token ${token}` },
      });

    const ours = await this.findOurs(call, target.pr, marker, appId);
    if (ours === undefined) {
      const created = await call('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', {
        issue_number: target.pr,
        body,
      });
      return { commentId: idOf(created.data), action: 'created' };
    }
    if (ours.body === body) return { commentId: ours.id, action: 'unchanged' };
    await call('PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}', {
      comment_id: ours.id,
      body,
    });
    return { commentId: ours.id, action: 'updated' };
  }

  async setCheck(
    target: CommitRef,
    check: CheckInput,
  ): Promise<{ checkId: number; action: PostAction }> {
    const { token, appId, target: repo } = await this.access.writeAccess(target.repo, 'checks');
    const call: Call = (route, parameters) =>
      this.call(repo, { sha: target.headSha }, 'Checks: write', route, {
        owner: repo.owner,
        repo: repo.repo,
        ...parameters,
        headers: { authorization: `token ${token}` },
      });
    return upsertCheckRun(call, appId, target.headSha, check);
  }

  async publishInline(
    target: PullRequestRef,
    headSha: string,
    comments: readonly InlineCommentInput[],
    options: { create?: boolean } = {},
  ): Promise<InlineResult[]> {
    if (comments.length === 0) return [];
    const create = options.create !== false;
    const {
      token,
      botLogin,
      target: repo,
    } = await this.access.writeAccess(target.repo, 'comments');
    const call = this.prCall(repo, token, target.pr);

    const files = await this.diffLines(call);
    const existing = await this.ourReviewComments(call, botLogin);
    const results = new Map<string, InlineResult>();
    const fresh: { comment: InlineCommentInput; anchor: Anchor }[] = [];
    const seen = new Set<string>();
    for (const comment of comments) {
      // The same finding given twice is placed once.
      if (seen.has(comment.key)) continue;
      seen.add(comment.key);
      const anchor = anchorOf(files, comment);
      if (anchor === undefined) {
        results.set(comment.key, { key: comment.key, action: 'not-in-diff' });
        continue;
      }
      const prior = [...existing].find(([body]) => body.startsWith(comment.marker))?.[1];
      if (prior === undefined) {
        if (create) fresh.push({ comment, anchor });
        else results.set(comment.key, { key: comment.key, action: 'not-created' });
      } else if (prior.body === comment.body) {
        results.set(comment.key, { key: comment.key, commentId: prior.id, action: 'unchanged' });
      } else {
        await call('PATCH /repos/{owner}/{repo}/pulls/comments/{comment_id}', {
          comment_id: prior.id,
          body: comment.body,
        });
        results.set(comment.key, { key: comment.key, commentId: prior.id, action: 'updated' });
      }
    }
    if (fresh.length > 0) {
      const review = await call('POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews', {
        commit_id: headSha,
        event: 'COMMENT',
        comments: fresh.map(({ comment, anchor }) => ({
          path: anchor.path,
          line: anchor.line,
          side: anchor.side === 'base' ? 'LEFT' : 'RIGHT',
          body: comment.body,
        })),
      });
      const placed = await this.reviewComments(call, idOf(review.data));
      for (const { comment } of fresh) {
        const id = placed.find((p) => (p.body ?? '').startsWith(comment.marker))?.id;
        results.set(comment.key, {
          key: comment.key,
          ...(id !== undefined && { commentId: id }),
          action: 'created',
        });
      }
    }
    return [...seen].flatMap((key) => results.get(key) ?? []);
  }

  async retireInline(
    target: PullRequestRef,
    retire: (body: string) => string | undefined,
  ): Promise<number> {
    const {
      token,
      botLogin,
      target: repo,
    } = await this.access.writeAccess(target.repo, 'comments');
    const call = this.prCall(repo, token, target.pr);
    let edited = 0;
    for (const comment of (await this.ourReviewComments(call, botLogin)).values()) {
      const body = retire(comment.body);
      if (body === undefined || body === comment.body) continue;
      await call('PATCH /repos/{owner}/{repo}/pulls/comments/{comment_id}', {
        comment_id: comment.id,
        body,
      });
      edited += 1;
    }
    return edited;
  }

  async changedFiles(target: PullRequestRef): Promise<ChangedFile[]> {
    // The same token as for comments: it already has Pull requests access, so nothing new is asked of the owner.
    const { token, target: repo } = await this.access.writeAccess(target.repo, 'comments');
    const call = this.prCall(repo, token, target.pr);
    return this.listFiles(call);
  }

  /** The commentable lines of every file the PR changes, by path. */
  private async diffLines(call: Call): Promise<Map<string, CommentableLines>> {
    const files = new Map<string, CommentableLines>();
    for (const file of await this.listFiles(call))
      files.set(file.path, commentableLines(file.patch));
    return files;
  }

  private async listFiles(call: Call): Promise<ChangedFile[]> {
    const files: ChangedFile[] = [];
    for (let page = 1; page <= MAX_FILE_PAGES; page += 1) {
      const response = await call('GET /repos/{owner}/{repo}/pulls/{pull_number}/files', {
        per_page: PER_PAGE,
        page,
      });
      const list = Array.isArray(response.data)
        ? (response.data as { filename?: string; patch?: string }[])
        : [];
      for (const file of list)
        if (typeof file.filename === 'string')
          files.push({
            path: file.filename,
            ...(typeof file.patch === 'string' && { patch: file.patch }),
          });
      if (list.length < PER_PAGE) break;
    }
    return files;
  }

  /** Review comments this App's bot account placed on the PR, by body, so a later push edits them in place. */
  private async ourReviewComments(
    call: Call,
    botLogin: string,
  ): Promise<Map<string, ReviewComment & { body: string }>> {
    const ours = new Map<string, ReviewComment & { body: string }>();
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const response = await call('GET /repos/{owner}/{repo}/pulls/{pull_number}/comments', {
        per_page: PER_PAGE,
        page,
      });
      const list = Array.isArray(response.data) ? (response.data as ReviewComment[]) : [];
      for (const c of list)
        if (c.user?.type === 'Bot' && c.user.login === botLogin && typeof c.body === 'string')
          ours.set(c.body, { ...c, body: c.body });
      if (list.length < PER_PAGE) break;
    }
    return ours;
  }

  private async reviewComments(call: Call, reviewId: number): Promise<ReviewComment[]> {
    const response = await call(
      'GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews/{review_id}/comments',
      { review_id: reviewId, per_page: PER_PAGE },
    );
    return Array.isArray(response.data) ? (response.data as ReviewComment[]) : [];
  }

  private async findOurs(
    call: (route: string, parameters: Record<string, unknown>) => Promise<{ data: unknown }>,
    pr: number,
    marker: string,
    appId: number,
  ): Promise<IssueComment | undefined> {
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const response = await call('GET /repos/{owner}/{repo}/issues/{issue_number}/comments', {
        issue_number: pr,
        per_page: PER_PAGE,
        page,
      });
      const comments = Array.isArray(response.data) ? (response.data as IssueComment[]) : [];
      const found = comments.find(
        (c) => c.performed_via_github_app?.id === appId && (c.body ?? '').startsWith(marker),
      );
      if (found !== undefined) return found;
      if (comments.length < PER_PAGE) return undefined;
    }
    return undefined;
  }

  /**
   * Calls about one pull request. The PR number goes only to routes that have it in their path:
   * GitHub refuses a body with a key it does not know (`"pull_number" is not a permitted key`), so
   * editing a review comment, whose path has no PR number, would fail with it.
   */
  private prCall(repo: GitHubRepo, token: string, pr: number): Call {
    return (route, parameters) =>
      this.call(repo, { pr }, 'Pull requests: write', route, {
        owner: repo.owner,
        repo: repo.repo,
        ...(route.includes('{pull_number}') && { pull_number: pr }),
        ...parameters,
        headers: { authorization: `token ${token}` },
      });
  }

  /** One API call with a time limit; every failure becomes one of our errors, carrying nothing from the request. */
  private async call(
    target: GitHubRepo,
    subject: Subject,
    grant: string,
    route: string,
    parameters: Record<string, unknown>,
  ): Promise<{ data: unknown }> {
    try {
      return await this.req(route, {
        ...parameters,
        request: { signal: AbortSignal.timeout(this.timeoutMs) },
      });
    } catch (error) {
      throw failure(error, target, subject, grant);
    }
  }
}

interface Anchor {
  path: string;
  line: number;
  side: 'base' | 'head';
}

/**
 * Where on the diff a comment can go. Its own line, if that is in the diff; otherwise the first
 * line the PR changed in the first fallback file it changed (see `InlineCommentInput`).
 */
function anchorOf(
  files: ReadonlyMap<string, CommentableLines>,
  comment: InlineCommentInput,
): Anchor | undefined {
  const own = files.get(comment.path);
  if ((comment.side === 'base' ? own?.base : own?.head)?.has(comment.line) === true)
    return { path: comment.path, line: comment.line, side: comment.side };
  for (const path of comment.fallbackPaths ?? []) {
    const change = files.get(path)?.firstChange;
    if (change !== undefined) return { path, ...change };
  }
  return undefined;
}

function idOf(data: unknown): number {
  const id = (data as { id?: unknown }).id;
  if (typeof id !== 'number')
    throw new GitHubApiUnavailableError('it answered with something unexpected');
  return id;
}

/** What a call is about, for the message when GitHub cannot find it. */
type Subject = { pr: number } | { sha: string };

function failure(error: unknown, target: GitHubRepo, subject: Subject, grant: string): Error {
  const status = statusOf(error);
  if (status === undefined) return new GitHubApiUnavailableError('the request did not complete');
  if (status === 404)
    return 'pr' in subject
      ? new GitHubPullRequestNotFoundError(target.owner, target.repo, subject.pr)
      : new GitHubCommitNotFoundError(target.owner, target.repo, subject.sha);
  if (status === 401) return new GitHubAppAuthFailedError('the installation token was refused');
  if (status === 403 && !limited(error))
    return new GitHubAppAuthFailedError(
      `the App may not do this on the repository; it needs ${grant}`,
    );
  if (status === 422)
    return new GitHubAppAuthFailedError(
      'GitHub refused it (the pull request may be locked, or a line is not in its diff)',
    );
  return new GitHubApiUnavailableError(
    status === 403 || status === 429 ? 'it is limiting requests' : `it answered ${String(status)}`,
    status === 403 || status === 429 ? retryAtOf(error) : undefined,
  );
}
