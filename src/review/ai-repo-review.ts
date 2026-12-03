import type { ModelCall } from './agent/calls.js';
import { planReview } from './agent/planner.js';
import { candidateFiles, reviewBudget, reviewRepo, selectFiles } from './agent/repo-reviewer.js';
import type { RoleRunner } from './agent/runner.js';
import type { PullRequestRef, ReviewPublisher } from '../hosts/types.js';
import { AppError } from '../lib/errors.js';
import type { AgentFinding } from './findings.js';

/** What the repo review did, for the summary and the run record. */
export type RepoReviewStatus =
  | {
      state: 'ran';
      reviewed: number;
      total: number;
      dropped: number;
      /** Why each answer of the model was not kept (never the model's text), for the log. */
      droppedWhy: string[];
      planned: boolean;
      checks: { confirmed: number; unconfirmed: number; withdrawn: number };
    }
  | {
      state: 'not-run';
      reason: 'no-model' | 'policy' | 'nothing-to-review' | 'no-diff' | 'window-too-small';
    }
  | { state: 'failed'; code: string };

export interface RepoReviewResult {
  findings: AgentFinding[];
  calls: ModelCall[];
  status: RepoReviewStatus;
}

/**
 * The repo review step of a review, run only when
 * the repo has a review prompt that was read. It reads the PR's changes from the host, picks the
 * files that fit the budget, and asks the model to review them against the prompt. Nothing here
 * throws for a missing or failing model, or a host that cannot list the files: the step is then
 * `not-run` or `failed`, the scan's findings stand, and the summary says so.
 */
export async function reviewPullRequest(input: {
  runner: RoleRunner;
  publisher: Pick<ReviewPublisher, 'changedFiles'>;
  pr: PullRequestRef;
  prompt: string;
  localOnly: boolean;
  /** Files that declare a contract this PR changed; the planner is told which they are. */
  contractFiles?: ReadonlySet<string>;
  signal?: AbortSignal;
}): Promise<RepoReviewResult> {
  if (input.publisher.changedFiles === undefined)
    return { findings: [], calls: [], status: { state: 'not-run', reason: 'no-diff' } };
  let files;
  try {
    files = await input.publisher.changedFiles(input.pr);
  } catch (error) {
    // The host being down is retried with the job; anything it refuses leaves the step undone.
    if (error instanceof AppError && error.code === 'GITHUB_API_UNAVAILABLE') throw error;
    if (error instanceof AppError)
      return { findings: [], calls: [], status: { state: 'not-run', reason: 'no-diff' } };
    throw error;
  }
  // The hard limit on paths: a blocked file's changes are never read by a model.
  const candidates = candidateFiles(files.filter((f) => !input.runner.pathBlocked(f.path)));
  const total = files.length;
  if (candidates.length === 0)
    return { findings: [], calls: [], status: { state: 'not-run', reason: 'nothing-to-review' } };

  // What the model can take decides how much is sent, so a small model reads less, not nothing.
  const room = await input.runner.room('reasoning', { localOnly: input.localOnly });
  const budget = reviewBudget(room, input.prompt.length);
  // The planner is asked only when not every file fits; it can only reorder, never block.
  let chosen = selectFiles(candidates, [], budget);
  const planCalls: ModelCall[] = [];
  let planned = false;
  if (chosen.length < candidates.length) {
    const plan = await planReview(
      input.runner,
      {
        criteria: input.prompt,
        files: candidates.map((c) => ({
          path: c.path,
          size: c.shown.length,
          holdsContract: input.contractFiles?.has(c.path) === true,
        })),
        localOnly: input.localOnly,
        ...(room !== undefined && { room }),
      },
      input.signal,
    );
    planCalls.push(...plan.calls);
    if (plan.order.length > 0) {
      chosen = selectFiles(candidates, plan.order, budget);
      planned = true;
    }
  }

  if (chosen.length === 0)
    return {
      findings: [],
      calls: planCalls,
      status: { state: 'not-run', reason: 'window-too-small' },
    };

  const outcome = await reviewRepo(
    input.runner,
    {
      repoId: input.pr.repo.repoId,
      criteria: input.prompt,
      files: chosen,
      localOnly: input.localOnly,
      ...(room !== undefined && { room }),
    },
    input.signal,
  );
  switch (outcome.kind) {
    case 'no-model':
      return {
        findings: [],
        calls: [...planCalls, ...outcome.calls],
        status: {
          state: 'not-run',
          reason: outcome.reason === 'blocked-by-policy' ? 'policy' : 'no-model',
        },
      };
    case 'failed':
      return {
        findings: [],
        calls: [...planCalls, ...outcome.calls],
        status: { state: 'failed', code: outcome.code },
      };
    case 'ran':
      return {
        findings: outcome.findings,
        calls: [...planCalls, ...outcome.calls],
        status: {
          state: 'ran',
          reviewed: chosen.length,
          total,
          dropped: outcome.dropped.length,
          droppedWhy: outcome.dropped,
          planned,
          checks: outcome.checks,
        },
      };
  }
}
