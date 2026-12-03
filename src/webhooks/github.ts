import { z } from 'zod';
import type { BrainStore } from '../brain/store.js';
import { parseGitHubRepoUrl } from '../hosts/github/url.js';
import { scanShaSchema } from '../jobs/scan-jobs.js';
import type { ScanQueue } from '../jobs/scan-queue.js';
import type { OverrideQueue } from '../review/override-queue.js';
import type { ReviewQueue } from '../review/queue.js';
import type { ReviewRuns } from '../review/runs.js';
import { loadGitHubWebhookSecret } from '../secrets/github-webhook.js';
import type { SecretStore } from '../secrets/store.js';
import { WebhookNotConfiguredError, WebhookPayloadError, WebhookSignatureError } from './errors.js';
import { hasSignatureShape, verifySignature } from './signature.js';

const GITHUB_HOST_ID = 'github';
const SECRET_TTL_MS = 30_000;
const NO_COMMIT = /^0+$/;

export interface WebhookDelivery {
  /** `X-GitHub-Event`. */
  event: string | undefined;
  /** `X-GitHub-Delivery`, only for the log. */
  delivery: string | undefined;
  /** `X-Hub-Signature-256`. */
  signature: string | undefined;
  /** The exact bytes received. */
  body: Buffer;
}

export type WebhookOutcome =
  | { status: 'pong' }
  | { status: 'ignored'; reason: string }
  | { status: 'queued'; scans: { repoId: string; sha: string; accepted: boolean }[] }
  | {
      status: 'claimed';
      runs: { repoId: string; pr: number; headSha: string; accepted: boolean }[];
    }
  | { status: 'cancelled'; runs: number; rerun: number }
  /** The override label was added or removed on a blocking repo: the worker judges who may. */
  | { status: 'override'; repos: string[] };

export interface GitHubWebhookService {
  handle(delivery: WebhookDelivery): Promise<WebhookOutcome>;
}

export interface GitHubWebhookOptions {
  secrets: SecretStore;
  store: () => Promise<BrainStore>;
  queue: Pick<ScanQueue, 'enqueue'>;
  reviewRuns: Pick<
    ReviewRuns,
    'claim' | 'cancel' | 'conflictingWith' | 'requeue' | 'parentOf' | 'rebase'
  >;
  reviewQueue: Pick<ReviewQueue, 'enqueue'>;
  /** Carries override label events to the worker. Without it the label does nothing. */
  overrideQueue?: Pick<OverrideQueue, 'enqueue'>;
  /**
   * The override label a repo watches for, or `undefined` when it does not (it is not in blocking
   * mode). Asked before anything is queued, so labels that mean nothing here cost no job.
   */
  overrideLabelOf?: (repoId: string) => Promise<string | undefined>;
  /**
   * A PR of a registered repo was closed, merged or not. Keeps the outcome of its findings
   * (analytics). A failure here is logged by the caller and never fails the delivery.
   */
  onPrClosed?: (repoId: string, pr: number, merged: boolean) => Promise<void>;
  /** The web host of the GitHub the hub talks to, `github.com` unless it is Enterprise Server. */
  webHost?: string;
  /** How long a read secret is reused, so unauthenticated requests do not each hit the database. */
  secretTtlMs?: number;
  now?: () => number;
}

/** The `pull_request` actions that mean "review this head"; `closed` is handled on its own. */
const REVIEWED_ACTIONS = new Set(['opened', 'synchronize', 'reopened', 'ready_for_review']);

const pullRequestSchema = z.object({
  action: z.string(),
  number: z.number().int().min(1),
  pull_request: z.object({
    draft: z.boolean().optional(),
    /** Present on a close: true when the PR was merged rather than just closed. */
    merged: z.boolean().optional(),
    user: z.object({ type: z.string() }).optional(),
    head: z.object({
      sha: z.string(),
      ref: z.string().min(1).max(255),
      /** `owner:branch`, how GitHub names the head of a PR from a fork. */
      label: z.string().min(1).max(300).optional(),
      /** The repo the head is in: another one for a fork, `null` when that fork was deleted. */
      repo: z.object({ full_name: z.string() }).nullable().optional(),
    }),
    base: z.object({ ref: z.string().min(1).max(255), sha: z.string() }),
  }),
  /** On `labeled` and `unlabeled`: the label that was added or removed. */
  label: z.object({ name: z.string().min(1).max(100) }).optional(),
  /** Who caused the event. GitHub puts it on every delivery; it is what the override label is judged by. */
  sender: z.object({ login: z.string().min(1).max(100), type: z.string().max(40) }).optional(),
  /** On `edited`: what changed. Only a changed base matters here. */
  changes: z.object({ base: z.unknown().optional() }).optional(),
  repository: z.object({ full_name: z.string() }),
});

const pushSchema = z.object({
  ref: z.string(),
  after: z.string(),
  deleted: z.boolean().optional(),
  repository: z.object({ full_name: z.string() }),
});

/**
 * Turns a signed GitHub `push` into a scan of the new head (architecture: Change detection) and a
 * `pull_request` into a claimed review run (architecture: PR review flow, step 2).
 * Nothing in a delivery is believed until its signature is checked against the stored secret, and
 * even then only a repo the admin registered, and only its tracked branch, can queue anything.
 * A duplicate delivery asks for the same scan and so queues nothing new.
 */
export function createGitHubWebhookService(options: GitHubWebhookOptions): GitHubWebhookService {
  const { secrets, store, queue, reviewRuns, reviewQueue } = options;
  const webHost = options.webHost ?? 'github.com';
  const ttl = options.secretTtlMs ?? SECRET_TTL_MS;
  const now = options.now ?? Date.now;
  let cached: { secret: string | undefined; at: number } | undefined;

  async function secret(): Promise<string | undefined> {
    if (cached !== undefined && now() - cached.at < ttl) return cached.secret;
    const secret = await loadGitHubWebhookSecret(secrets);
    cached = { secret, at: now() };
    return secret;
  }

  /**
   * A reviewed action claims a run for the PR's head when the PR targets a registered repo's
   * tracked branch; drafts and bot authors are left out. `closed` stops the PR's open runs.
   * Fork PRs are matched by the base repository, which is the one the admin registered.
   */
  async function handlePullRequest(body: Buffer, delivery?: string): Promise<WebhookOutcome> {
    const parsed = pullRequestSchema.safeParse(parseJson(body));
    if (!parsed.success) throw new WebhookPayloadError('pull_request');
    const { action, number: pr, pull_request: pull, repository } = parsed.data;
    if (action === 'labeled' || action === 'unlabeled') return handleLabel(parsed.data, delivery);
    const closing = action === 'closed';
    // A retargeted PR (its base changed, e.g. the PR it was stacked on merged) is reviewed again.
    const retargeted = action === 'edited' && parsed.data.changes?.base !== undefined;
    if (!closing && !retargeted && !REVIEWED_ACTIONS.has(action))
      return { status: 'ignored', reason: `pull_request ${action} is not used` };

    const fullName = repository.full_name.toLowerCase();
    const repos = (await (await store()).listRepos(GITHUB_HOST_ID)).filter((repo) =>
      sameRepo(repo.gitUrl, fullName, webHost),
    );

    if (closing) {
      let cancelled = 0;
      for (const repo of repos) {
        cancelled += await reviewRuns.cancel(repo.repoId, pr);
        await options.onPrClosed?.(repo.repoId, pr, pull.merged === true);
      }
      // A PR that recorded a conflict with one that was closed *without merging*, or depends on it,
      // is out of date: that is gone, so its review runs again and the comment about it retires. A
      // merge is not that: the conflict has come true. The changes land on the tracked branch with
      // the scan that follows, and the new version sends those PRs back then (see `rerunAfterScan`),
      // when they can see the use is missing; running them now would call them safe for a moment.
      let rerun = 0;
      for (const repo of pull.merged === true ? [] : repos)
        for (const peer of await reviewRuns.conflictingWith(repo.repoId, pr)) {
          const key = { repo: peer.repo, pr: peer.pr, headSha: peer.headSha };
          const again = await reviewRuns.requeue(key);
          if (again === undefined) continue;
          await reviewQueue.enqueue(key, again.reruns ?? 1);
          rerun += 1;
        }
      return { status: 'cancelled', runs: cancelled, rerun };
    }

    if (pull.draft === true) return { status: 'ignored', reason: 'a draft PR' };
    if (pull.user?.type === 'Bot') return { status: 'ignored', reason: 'a bot PR' };
    const headSha = scanShaSchema.safeParse(pull.head.sha);
    if (!headSha.success) throw new WebhookPayloadError('pull_request');
    const baseSha = scanShaSchema.safeParse(pull.base.sha);
    if (!baseSha.success) throw new WebhookPayloadError('pull_request');
    const runs = [];
    for (const repo of repos) {
      // A PR onto the tracked branch, or onto the branch of another open PR we review (a stack).
      // Any other base is not reviewed: that would be every feature-branch PR.
      const tracked = repo.trackedBranch === pull.base.ref;
      const parent = tracked ? undefined : await reviewRuns.parentOf(repo.repoId, pull.base.ref);
      if (!tracked && parent === undefined) continue;
      const key = { repo: repo.repoId, pr, headSha: headSha.data };
      const options = {
        baseSha: baseSha.data,
        headRef: headRefOf(pull.head, repository.full_name),
        baseRef: pull.base.ref,
        ...(parent !== undefined && { stackedOn: parent.pr }),
      };
      const { run, accepted } = await reviewRuns.claim(key, options);
      if (!accepted && retargeted) {
        // The same head with a new base: the run takes it, and a finished review is run again.
        const again = await reviewRuns.rebase(key, options);
        if (again !== undefined) await reviewQueue.enqueue(key, again.reruns ?? 1);
        else if (run.status === 'pending') await reviewQueue.enqueue(key);
      } else if (run.status === 'pending') {
        // Also for a repeat while the run has not started: adding a job twice is a no-op, and it
        // repairs a queue that lost the job after the claim.
        await reviewQueue.enqueue(key);
      }
      runs.push({ repoId: repo.repoId, pr, headSha: headSha.data, accepted });
    }
    if (runs.length === 0) return { status: 'ignored', reason: 'not a tracked branch' };
    return { status: 'claimed', runs };
  }

  /**
   * The override label: queued only for a repo that is in blocking mode and watches
   * for that label, with who did it as the signed delivery said. What that person may do is not
   * decided here.
   */
  async function handleLabel(
    event: z.infer<typeof pullRequestSchema>,
    delivery: string | undefined,
  ): Promise<WebhookOutcome> {
    const { overrideQueue, overrideLabelOf } = options;
    const label = event.label?.name;
    if (overrideQueue === undefined || overrideLabelOf === undefined || label === undefined)
      return { status: 'ignored', reason: `pull_request ${event.action} is not used` };
    const headSha = scanShaSchema.safeParse(event.pull_request.head.sha);
    if (!headSha.success) throw new WebhookPayloadError('pull_request');
    const fullName = event.repository.full_name.toLowerCase();
    const repos = (await (await store()).listRepos(GITHUB_HOST_ID)).filter((repo) =>
      sameRepo(repo.gitUrl, fullName, webHost),
    );
    const queued: string[] = [];
    for (const repo of repos) {
      const watched = await overrideLabelOf(repo.repoId);
      if (watched === undefined || watched.toLowerCase() !== label.toLowerCase()) continue;
      await overrideQueue.enqueue({
        repo: repo.repoId,
        pr: event.number,
        headSha: headSha.data,
        action: event.action as 'labeled' | 'unlabeled',
        label,
        ...(event.sender !== undefined && {
          login: event.sender.login,
          senderType: event.sender.type,
        }),
        ...(delivery !== undefined && { delivery }),
      });
      queued.push(repo.repoId);
    }
    return queued.length === 0
      ? { status: 'ignored', reason: 'not the override label of a blocking repo' }
      : { status: 'override', repos: queued };
  }

  return {
    async handle({ event, delivery, signature, body }) {
      // The cheap checks first: a request that cannot be a GitHub delivery costs no database read.
      if (!hasSignatureShape(signature)) throw new WebhookSignatureError();
      const key = await secret();
      if (key === undefined) throw new WebhookNotConfiguredError();
      if (!verifySignature(key, body, signature)) throw new WebhookSignatureError();

      if (event === 'ping') return { status: 'pong' };
      if (event === 'pull_request') return handlePullRequest(body, delivery);
      if (event !== 'push')
        return { status: 'ignored', reason: `${event ?? 'no'} events are not used` };

      const parsed = pushSchema.safeParse(parseJson(body));
      if (!parsed.success) throw new WebhookPayloadError('push');
      const push = parsed.data;

      if (!push.ref.startsWith('refs/heads/')) return { status: 'ignored', reason: 'not a branch' };
      if (push.deleted === true || NO_COMMIT.test(push.after))
        return { status: 'ignored', reason: 'the branch was deleted' };
      const sha = scanShaSchema.safeParse(push.after);
      if (!sha.success) throw new WebhookPayloadError('push');

      const branch = push.ref.slice('refs/heads/'.length);
      const fullName = push.repository.full_name.toLowerCase();
      const tracked = (await (await store()).listRepos(GITHUB_HOST_ID)).filter(
        (repo) => repo.trackedBranch === branch && sameRepo(repo.gitUrl, fullName, webHost),
      );
      if (tracked.length === 0) return { status: 'ignored', reason: 'not a tracked branch' };

      const scans = [];
      for (const repo of tracked) {
        const { accepted } = await queue.enqueue({
          repoId: repo.repoId,
          sha: sha.data,
          type: 'incremental',
        });
        scans.push({ repoId: repo.repoId, sha: sha.data, accepted });
      }
      return { status: 'queued', scans };
    },
  };
}

/** GitHub names are case-insensitive; a registered URL that is not a GitHub one never matches. */
function sameRepo(gitUrl: string, fullName: string, webHost: string): boolean {
  try {
    const { owner, repo } = parseGitHubRepoUrl(gitUrl, webHost);
    return `${owner}/${repo}`.toLowerCase() === fullName;
  } catch {
    return false;
  }
}

/** The body as JSON, or undefined when it is not; the schema then refuses it like any other bad payload. */
function parseJson(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    return undefined;
  }
}

/**
 * The head branch as a run records it. A PR from a fork is named `owner:branch`, as GitHub labels
 * it: the branch is in the fork, so a PR of this repo onto a branch of the same name is not stacked
 * on it, and a git branch name cannot contain `:`, so it never matches a base branch.
 */
export function headRefOf(
  head: {
    ref: string;
    label?: string | undefined;
    repo?: { full_name: string } | null | undefined;
  },
  repository: string,
): string {
  const fork =
    head.repo === null ||
    (head.repo !== undefined && head.repo.full_name.toLowerCase() !== repository.toLowerCase());
  if (!fork) return head.ref;
  return (head.label ?? `fork:${head.ref}`).slice(0, 255);
}
