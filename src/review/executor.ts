import type { Logger } from 'pino';
import type { ChangeImpact } from '../brain/impact.js';
import type { BrainStore } from '../brain/store.js';
import type { GitHosts } from '../hosts/registry.js';
import type { PullRequestRef, ReviewPublisher } from '../hosts/types.js';
import type { fetchText } from '../git/fetch-text.js';
import type { UrlPolicy } from '../git/policy.js';
import { AppError } from '../lib/errors.js';
import { worseVerdict } from '../brain/impact.js';
import type { RoleRunner } from './agent/runner.js';
import {
  conflictFinding,
  conflictsWith,
  findConflicts,
  staleReviews,
  type PeerRun,
} from './conflicts.js';
import {
  dependenciesOf,
  findMissingUses,
  missingUseFinding,
  staleDependents,
} from './missing-uses.js';
import { reviewWithModel, type AiReview, type AiStatus } from './ai-review.js';
import { renderCheck, type CheckPhase } from './check.js';
import type { InlineComments } from '../config/gate-values.js';
import { issueCounts, type IssueLedger } from './issues.js';
import { REVIEW_BASELINE_NOT_COMPARABLE } from './runs.js';
import type { ModelCall } from './agent/calls.js';
import {
  planInline,
  renderInline,
  renderSummary,
  retirement,
  SUMMARY_MARKER,
  toInlineInput,
  type SummaryInput,
} from './comments.js';
import { deterministicFindings } from './deterministic.js';
import { evidenceOf, fingerprintOf, keepEvidenced, type AgentFinding } from './findings.js';
import { decideGate, type GateSettings, type ReviewOverride } from './gate.js';
import type { Findings } from './findings-store.js';
import { reviewPullRequest, type RepoReviewStatus } from './ai-repo-review.js';
import type { NoticeInput } from '../notices/notify.js';
import {
  findReferences,
  removedFromPatches,
  takenAwayNames,
  unlinkedReferenceFinding,
} from './name-search.js';
import { useMismatchFinding } from './use-checks.js';
import { loadReviewPrompt } from './prompt-loader.js';
import type { RecommendedPrompts } from './recommended-prompts/service.js';
import { pinnedKey, type PrDiff, type PrDiffService } from './pr-diff.js';
import { consumerStep, type ConsumerReviewSummary } from './consumer-step.js';
import { repoClassifier } from '../brain/file-classes.js';
import type { ReviewRunDoc } from './runs.js';
import type { ReviewResult, ReviewExecutor } from './worker.js';

export interface ReviewExecutorOptions {
  /** Runs the model roles; without it every review is the scan's alone. */
  agent?: RoleRunner;
  /** The hard limit on tokens one run may spend, read at the start of each run. 0 or absent is no limit. */
  maxTokensPerRun?: () => number;
  /**
   * Whether a review with a model also reads the code of the repos that talk to the PR's (decision
   * 0012, `review.consumerReview`). Read at each review. Absent: it does.
   */
  consumerReview?: () => boolean;
  /**
   * The gate of a repo as its reviews read it: its override, its repo file, then the
   * platform's value. Without it a review does not say whether it would have blocked.
   */
  gateOf?: (repoId: string) => Promise<GateSettings>;
  /**
   * Whether the repo's reviews place inline comments: its override, its repo file,
   * then the platform's value. Without it, or when it cannot be read, they do. The summary comment
   * is always posted.
   */
  inlineComments?: (repoId: string) => Promise<InlineComments>;
  /**
   * The recommended review prompts and the platform setting that lets the summary
   * point to them. Both are needed for the note, and a repo with a prompt never gets it. Read at
   * the time of the review, so a change to the setting applies at once.
   */
  recommendedPrompts?: Pick<RecommendedPrompts, 'offered'>;
  recommendPrompts?: () => boolean;
  /** Where the hub is reached (`PUBLIC_URL`), so the summary's note can link to the Repos screen. */
  hubUrl?: string;
  /**
   * The override label as it is recorded for this head right now. Read each time the
   * review posts, not once at the start, because the label can be added while the review runs.
   */
  overrideOf?: (key: {
    repo: string;
    pr: number;
    headSha: string;
  }) => Promise<ReviewOverride | undefined>;
  /**
   * Tells the owners of the repos this PR breaks now (architecture: Notices to consumer owners),
   * once the review is posted. A failure of it never fails the review.
   */
  notify?: (input: NoticeInput) => Promise<unknown>;
  store: BrainStore;
  prDiff: PrDiffService;
  hosts: GitHosts;
  findings: Findings;
  logger: Logger;
  /** For fetching an external review prompt. */
  policy: UrlPolicy;
  /** Replaceable in tests. */
  fetchPrompt?: typeof fetchText;
  /**
   * The other open PRs, each by its newest finished review, to compare this PR with. Without it a
   * review knows only its own PR.
   */
  peers?: (exclude: { repo: string; pr: number }) => Promise<PeerRun[]>;
}

/** GitHub being down or limiting us passes; the job is retried, and every step below is safe to repeat. */
const TRANSIENT = 'GITHUB_API_UNAVAILABLE';

/**
 * What a review run does once its snapshot is pinned (architecture: PR review flow, steps 4, 5 and
 * 9, without the model): scan the PR head, diff it against the pinned brain, turn the consumers it
 * hits into findings, store them, and post the summary, the inline comments and the check, all in
 * advisory mode. Every write is idempotent (a comment or check is found and edited, not added), so
 * a retry after any failure repeats nothing. A failure to post never turns into a pass: the check
 * says "not reviewed" instead.
 */
export function createReviewExecutor(options: ReviewExecutorOptions): ReviewExecutor {
  const { store, prDiff, hosts, findings, logger, policy } = options;

  return async ({ run, signal }): Promise<ReviewResult> => {
    const log = logger.child({ repo: run.repo, pr: run.pr, headSha: run.headSha });
    // One budget for everything this run asks of a model, in whichever step.
    const agent = options.agent?.forRun(options.maxTokensPerRun?.() ?? 0);
    // The repo's gate, read once for the whole run. Unreadable or absent: the review is advisory.
    const gate = await gateFor(options, run.repo, log);
    const inlineMode = await inlineFor(options, run.repo, log);
    const repo = await store.getRepo(run.repo);
    const publisher = repo === undefined ? undefined : hosts.get(repo.host)?.publisher;
    if (repo === undefined || publisher === undefined)
      return skipped('REVIEW_HOST_CANNOT_POST', 'The git host of this repo cannot take comments');

    const pr: PullRequestRef = {
      repo: { repoId: repo.repoId, gitUrl: repo.gitUrl, trackedBranch: repo.trackedBranch },
      pr: run.pr,
    };
    const setCheck = (phase: CheckPhase) =>
      publisher.setCheck({ repo: pr.repo, headSha: run.headSha }, renderCheck(phase));
    // The check is a courtesy to the PR page: a refusal (the App was not given Checks: write, say)
    // must not stop the comments. GitHub being down is retried like everything else.
    const check = async (phase: CheckPhase): Promise<void> => {
      try {
        await setCheck(phase);
      } catch (error) {
        if (!(error instanceof AppError) || error.code === TRANSIENT) throw error;
        log.warn({ code: error.code }, 'the check run was not updated');
      }
    };

    try {
      await check({ phase: 'running' });
      // Blocking with `staleBrain: fail`: a brain that is behind the PR base cannot be trusted to
      // say the change is safe, so the check fails and nothing is compared.
      if (gate?.mode === 'blocking' && gate.staleBrain === 'fail' && run.brainBehind === true) {
        await check({ phase: 'stale-brain' });
        return {
          status: 'skipped',
          reason: {
            code: 'REVIEW_BRAIN_STALE',
            message: "The brain was behind the pull request's base and this repo's gate fails then",
          },
          wouldBlock: true,
        };
      }
      const diff = await prDiff.diff(run, signal);
      if (diff.kind !== 'compared') {
        const reason =
          diff.kind === 'no-baseline'
            ? {
                code: 'REVIEW_NO_BASELINE',
                message: 'This repo has no brain version to compare with yet',
              }
            : {
                code: REVIEW_BASELINE_NOT_COMPARABLE,
                message: `The baseline was scanned by other tool versions (${diff.mismatches.join(', ')}); rescan it first`,
              };
        await check({ phase: 'not-reviewed', reason });
        return { status: 'skipped', reason };
      }

      // The prompt is read from the tracked branch (or fetched), never from the PR; whatever
      // happens, the review goes on without it.
      const prompt = await loadReviewPrompt({
        repo,
        adapter: hosts.get(repo.host),
        policy,
        ...(options.fetchPrompt !== undefined && { fetch: options.fetchPrompt }),
      });
      if (prompt.state === 'unreadable')
        log.warn({ reason: prompt.reason }, 'the review prompt could not be read');
      const promptRecord = {
        repoReview: prompt.state,
        ...(prompt.state === 'loaded' && { reviewPromptHash: prompt.hash }),
        ...(prompt.state === 'unreadable' && { repoReviewNote: prompt.reason }),
      } as const;

      // What the summary says about the repo review; it changes when the step has run.
      let repoStep: Pick<
        SummaryInput,
        | 'repoReview'
        | 'repoReviewNote'
        | 'repoReviewScope'
        | 'recommendedPromptAvailable'
        | 'hubUrl'
      > =
        prompt.state === 'skipped'
          ? {
              repoReview: 'skipped',
              ...(options.recommendPrompts?.() === true &&
                options.recommendedPrompts?.offered(repo) === true && {
                  recommendedPromptAvailable: true,
                  ...(options.hubUrl !== undefined && { hubUrl: options.hubUrl }),
                }),
            }
          : prompt.state === 'unreadable'
            ? { repoReview: 'unreadable', repoReviewNote: prompt.reason }
            : agent === undefined
              ? { repoReview: 'not-run', repoReviewNote: 'no model is set up' }
              : { repoReview: 'pending' };

      const found = deterministicFindings(run.repo, diff);
      const { kept, dropped } = keepEvidenced(
        found.findings,
        evidenceOf(run.repo, diff, new Set()),
      );
      if (found.skipped.length > 0 || dropped.length > 0)
        log.warn({ skipped: found.skipped, dropped: dropped.length }, 'findings left out');

      // Two open PRs that are fine alone and break together: found by code from what each PR does
      // to the contracts around it. A PR in conflict is at risk until one of them merges.
      const peers = options.peers === undefined ? [] : await options.peers(run);
      const conflicts = findConflicts({ repo: run.repo, pr: run.pr, delta: diff.delta }, peers);
      const conflictFindings = conflicts.map((c) => conflictFinding(c, run.repo));
      // New uses of something the provider does not expose: what a merged breaker leaves behind, or
      // a name that was never there; or a dependency on an open PR that adds it.
      const missing = findMissingUses({ delta: diff.delta }, peers);
      const missingFindings = missing.map((m) => missingUseFinding(m, run.repo));
      // New or changed uses that do not fit what their provider offers now, at the PR's own lines.
      const mismatches = diff.useMismatches ?? [];
      const mismatchFindings = mismatches.map((m) => useMismatchFinding(m, run.repo));
      const aside = conflicts.length + missing.length;
      let verdict = aside > 0 ? worseVerdict(diff.verdict, 'at-risk') : diff.verdict;
      const counts = { ...diff.counts, 'at-risk': diff.counts['at-risk'] + aside };
      for (const m of mismatches) {
        verdict = worseVerdict(verdict, m.verdict);
        counts[m.verdict] += 1;
      }
      // Places in other repos that still name what this PR takes away: at risk only.
      const nameFindings = await searchNames({
        diff,
        publisher,
        pr,
        repo: run.repo,
        pins: run.brainVersions ?? [],
        store,
        log,
      });
      // Information only (owner, 28 November 2026, after the benchmark graded it): they are listed
      // under "May also be affected" and never change the verdict, the counts or the check.

      const brainVersions = run.brainVersions ?? [];
      const key = { repo: run.repo, pr: run.pr, headSha: run.headSha };
      await findings.saveForRun({
        key,
        brainVersions,
        findings: [
          ...kept,
          ...conflictFindings,
          ...missingFindings,
          ...mismatchFindings,
          ...nameFindings,
        ],
        verified: true, // stated by code from the scan and the stored deltas, not by a model
        ...(run.reviewNo !== undefined && { review: run.reviewNo }),
      });

      // Per shown finding, the files to comment in when its own line is not in the diff.
      const fallbacks = [
        ...entryFiles(kept, diff.changes),
        ...conflicts.map((c) => c.anchor.fallbackPaths),
        ...missing.map((): string[] => []),
        ...mismatches.map((): string[] => []),
        ...nameFindings.map((): string[] => []),
      ];
      // What the last post said, so the summary can be posted again if the override label was added
      // or removed after it and before the check, and the two never disagree.
      let lastPost: Parameters<typeof post> | undefined;
      let postedOverride = 'none';
      // Whether the repo review ran in this review, for the issue list: the notes it made earlier are
      // only called fixed when it did. It is set once that step has run, and the first post is before it.
      let repoReviewRan = false;
      // The issue list of the last post, for the check. Only for a run that has a review number.
      let lastLedger: IssueLedger | undefined;
      // What the consumer review read and found, once it has run.
      let consumerSummary: ConsumerReviewSummary | undefined;
      // The verdict the gate judges: the consumer review's findings never block
      // (point 5 of the consumer review design), so once they raise the verdict the gate keeps the one from before.
      let gateVerdict: typeof verdict | undefined;
      const post = async (
        shown: typeof kept,
        ai: AiStatus | undefined,
        more: { fixed?: number; overview?: string; budgetLimit?: number } = {},
      ) => {
        const override = await overrideFor(options, key, log);
        lastPost = [shown, ai, more];
        lastLedger =
          run.reviewNo === undefined
            ? undefined
            : await findings.ledgerFor({ key, review: run.reviewNo, shown, repoReviewRan });
        // Inline comments: at most the cap, the most severe first, or none created when
        // the repo turned them off. The ones already placed are kept up to date either way.
        const plan = planInline(shown, fallbacks, inlineMode);
        postedOverride = JSON.stringify(override ?? null);
        await publisher.upsertSummary(
          pr,
          SUMMARY_MARKER,
          renderSummary({
            repo: run.repo,
            pr: run.pr,
            headSha: run.headSha,
            verdict,
            mode: gate?.mode ?? 'advisory',
            ...(run.brainBehind === true && { brainBehind: true }),
            ...(gate !== undefined &&
              gate.mode === 'blocking' && {
                gateFailing: decideGate({ verdict: gateVerdict ?? verdict, findings: shown, gate })
                  .failing,
                ...(override !== undefined && { override }),
              }),
            ...(run.stackedOn !== undefined && { stackedOn: run.stackedOn }),
            ...(diff.typeChecks !== undefined && { typeChecks: diff.typeChecks }),
            ...(consumerSummary !== undefined && { consumerReview: consumerSummary }),
            changes: diff.changes.map((c) => ({
              name: c.name,
              change: c.change,
              severity: c.severity,
            })),
            findings: shown,
            ...(lastLedger !== undefined && { issues: lastLedger }),
            ...(plan.note !== undefined && { inline: plan.note }),
            brainVersions,
            ...repoStep,
            ...(ai !== undefined && { ai }),
            ...(more.fixed !== undefined && { fixed: more.fixed }),
            ...(more.overview !== undefined && { overview: more.overview }),
            ...(more.budgetLimit !== undefined && { budgetLimit: more.budgetLimit }),
          }),
        );
        await postInline(
          publisher,
          pr,
          run.headSha,
          plan.findings,
          findings,
          log,
          plan.fallbacks,
          lastLedger,
          plan.create,
        );
      };

      // The scan's findings go out first; a model that is slow, missing or wrong cannot delay or
      // spoil them.
      await post(
        [...kept, ...conflictFindings, ...missingFindings, ...mismatchFindings, ...nameFindings],
        undefined,
      );
      let shownNow: AgentFinding[] = [
        ...kept,
        ...conflictFindings,
        ...missingFindings,
        ...mismatchFindings,
      ];

      const ai = await modelStep(agent === undefined ? options : { ...options, agent }, {
        findings: kept,
        report: diff,
        providerRepo: {
          repoId: repo.repoId,
          gitUrl: repo.gitUrl,
          trackedBranch: repo.trackedBranch,
          host: repo.host,
        },
        commits: { head: run.headSha, base: diff.base.commitSha },
        verdict,
        providerLocalOnly: repo.localOnly,
        signal,
      });

      // The repo's own review against its prompt. Its findings are advice from a model: stored as
      // not verified, shown as AI-written, and never part of the verdict or the check's conclusion.
      let own: AgentFinding[] = [];
      let ownCalls: ModelCall[] = [];
      let ranOwn = false;
      if (prompt.state === 'loaded' && agent !== undefined) {
        const result = await reviewPullRequest({
          runner: agent,
          publisher,
          pr,
          prompt: prompt.text,
          localOnly: repo.localOnly,
          contractFiles: contractFilesOf(diff.changes),
          signal,
        });
        own = result.findings;
        ownCalls = result.calls;
        ranOwn = result.status.state === 'ran';
        repoReviewRan = ranOwn;
        repoStep = repoStepOf(result.status);
        if (result.status.state === 'ran' && result.status.droppedWhy.length > 0)
          log.info(
            { dropped: result.status.droppedWhy, kept: own.length },
            'answers of the repo review that were not kept',
          );
        if (own.length > 0)
          await findings.saveForRun({
            key,
            brainVersions,
            findings: own,
            verified: false,
            ...(run.reviewNo !== undefined && { review: run.reviewNo }),
          });
      }

      // The consumer review: a model reads files of the repos that talk to this one,
      // with the diff. What it keeps is the model's word, saved as not verified, at risk at most.
      const consumer =
        agent === undefined || options.consumerReview?.() === false
          ? undefined
          : await consumerReviewStep({
              runner: agent,
              run,
              providerLocalOnly: repo.localOnly,
              diff,
              publisher,
              pr,
              store,
              prDiff,
              reported: [...kept, ...nameFindings, ...mismatchFindings],
              signal,
              log,
            });
      if (consumer !== undefined) {
        consumerSummary = consumer.summary;
        if (consumer.findings.length > 0) {
          await findings.saveForRun({
            key,
            brainVersions,
            findings: consumer.findings,
            verified: false,
            ...(run.reviewNo !== undefined && { review: run.reviewNo }),
          });
          // At risk at most, never a break: a model said it, code did not.
          gateVerdict = verdict;
          verdict = worseVerdict(verdict, 'at-risk');
          counts['at-risk'] += consumer.findings.length;
        }
      }
      const consumerFindings = consumer?.findings ?? [];
      const consumerCalls = consumer?.calls ?? [];

      // Both saves are done: what earlier heads of this PR had open is fixed or carried on here.
      await findings.settleAfter(key, run.createdAt, undefined, run.reviewNo, {
        repoReviewRan: ranOwn,
      });

      if (
        ai.status.state !== 'nothing-to-judge' ||
        ai.fixed > 0 ||
        ai.overview !== undefined ||
        repoStep.repoReview !== 'skipped' ||
        (consumerSummary !== undefined &&
          (consumerSummary.files > 0 || consumerSummary.leftOut.length > 0))
      ) {
        for (const finding of ai.findings) {
          const fingerprint = fingerprintOf(finding);
          await findings.setConsumers(key, fingerprint, finding.consumers);
          await findings.setFixes(key, fingerprint, finding.fixes);
        }
        // The same comments, edited in place with the model's notes, fixes and overview.
        shownNow = [
          ...ai.findings,
          ...conflictFindings,
          ...missingFindings,
          ...mismatchFindings,
          ...own,
          ...consumerFindings,
        ];
        await post(shownNow, ai.status, {
          fixed: ai.fixed,
          ...(ai.overview !== undefined && { overview: ai.overview }),
          ...(agent?.budget?.stopped === true && { budgetLimit: agent.budget.limit }),
        });
      }
      // A comment of an earlier push whose finding this run no longer reports (a break that was
      // fixed, a note a second look withdrew) is edited to say so, not left looking current.
      await retireStale({
        publisher,
        pr,
        active: new Set(shownNow.map(fingerprintOf)),
        repoReviewRan: ranOwn,
        headSha: run.headSha,
        ...(run.reviewNo !== undefined && { review: run.reviewNo }),
        log,
      });
      const decision =
        gate === undefined
          ? undefined
          : decideGate({ verdict: gateVerdict ?? verdict, findings: shownNow, gate });
      const wouldBlock = decision?.wouldBlock;
      const finalOverride =
        gate?.mode === 'blocking' && decision?.wouldBlock === true
          ? await overrideFor(options, key, log)
          : undefined;
      if (
        lastPost !== undefined &&
        gate?.mode === 'blocking' &&
        decision?.wouldBlock === true &&
        JSON.stringify(finalOverride ?? null) !== postedOverride
      )
        await post(...lastPost);
      await check({
        phase: 'done',
        verdict,
        counts,
        ...(conflicts.length > 0 && {
          conflicts: {
            prs: conflictsWith(conflicts).map((c) => `${c.repo}#${String(c.pr)}`),
            count: conflicts.length,
          },
        }),
        ...(missing.length > 0 && { missing: missing.length }),
        ...(run.stackedOn !== undefined && { stackedOn: run.stackedOn }),
        ...(ai.status.state === 'failed' && { aiUnavailable: true }),
        ...(lastLedger !== undefined && { issues: issueCounts(lastLedger) }),
        ...(gate !== undefined &&
          decision !== undefined && {
            gate: {
              mode: gate.mode,
              failing: decision.failing,
              ...(finalOverride !== undefined && { override: finalOverride }),
            },
          }),
      });
      // After everything is posted: a channel is told about what the PR page already says.
      if (options.notify !== undefined)
        await options
          .notify({
            providerRepo: run.repo,
            pr: run.pr,
            headSha: run.headSha,
            uses: kept.flatMap((f) =>
              f.consumers.map((c) => ({
                repo: c.repo,
                path: c.path,
                line: c.line,
                verdict: c.verdict,
              })),
            ),
          })
          .catch((error: unknown) => {
            log.warn({ err: error }, 'the notices were not sent');
          });
      return {
        status: 'succeeded',
        verdict,
        delta: diff.delta,
        conflictsWith: conflictsWith(conflicts),
        dependsOn: dependenciesOf(missing),
        rerun: outOfDate([
          ...staleReviews({ repo: run.repo, pr: run.pr, headSha: run.headSha }, conflicts, peers),
          ...staleDependents({ repo: run.repo, pr: run.pr, headSha: run.headSha }, peers),
        ]),
        ...promptRecord,
        ...(ranOwn && { repoReview: 'ran' as const }),
        ...(repoStep.repoReviewNote !== undefined &&
          prompt.state === 'loaded' && { repoReviewNote: repoStep.repoReviewNote }),
        ...(ai.status.state === 'failed' && { aiFailed: ai.status.code }),
        ...(ai.calls.length + ownCalls.length + consumerCalls.length > 0 && {
          modelCalls: [...ai.calls, ...ownCalls, ...consumerCalls],
        }),
        ...(wouldBlock !== undefined && { wouldBlock }),
        ...(gate?.mode === 'blocking' &&
          decision !== undefined &&
          decision.failing.length > 0 && { blockedBy: [...decision.failing] }),
      };
    } catch (error) {
      // Best effort and never a reason to hide the real failure: say "not reviewed" on the PR.
      const reason =
        error instanceof AppError
          ? { code: error.code, message: error.message }
          : { code: 'INTERNAL', message: 'The review failed unexpectedly' };
      await setCheck({
        phase: 'not-reviewed',
        reason,
        ...(gate?.mode === 'blocking' && { blocking: true }),
      }).catch((checkError: unknown) => {
        log.warn({ err: checkError }, 'could not report the failed review on the PR');
      });
      throw error;
    }
  };
}

/**
 * A comment that cannot be placed must not stop the summary and the check from being posted, so
 * a refusal is logged; GitHub being down is not, because the retry will place it.
 */
async function postInline(
  publisher: ReviewPublisher,
  pr: PullRequestRef,
  headSha: string,
  kept: Parameters<typeof renderInline>[0],
  findings: Findings,
  log: Logger,
  /** Per finding, the files to comment in when its declaration is not in the diff. */
  fallbacks: readonly (readonly string[])[],
  /** The issue list, so a comment can say which review found it. */
  ledger: IssueLedger | undefined,
  /** False when the repo turned inline comments off: the ones already placed are kept up to date, none is created. */
  create: boolean,
): Promise<void> {
  const comments = renderInline(kept, ledger);
  try {
    const results = await publisher.publishInline(
      pr,
      headSha,
      comments.map((comment, i) => toInlineInput(comment, fallbacks[i] ?? [])),
      { create },
    );
    for (const result of results)
      // Also for a comment left as it was: each push's findings are separate documents.
      if (result.commentId !== undefined)
        await findings.setCommentId(
          { repo: pr.repo.repoId, pr: pr.pr, headSha },
          result.key,
          result.commentId,
        );
    const missed = results.filter((r) => r.action === 'not-in-diff').length;
    if (missed > 0) log.info({ missed }, 'findings outside the diff stay in the summary');
  } catch (error) {
    if (error instanceof AppError && error.code === TRANSIENT) throw error;
    log.warn({ err: error }, 'inline comments were not placed');
  }
}

/** The files that declare a contract this PR changed, where it was and where it is. */
/** The files that declare a contract the PR changed; the repo review's planner is told which they are. */
export function contractFilesOf(
  changes: readonly Pick<ChangeImpact, 'before' | 'after'>[],
): Set<string> {
  const files = new Set<string>();
  for (const change of changes)
    for (const side of [change.before, change.after]) {
      if (side === undefined) continue;
      files.add(side.location.path);
      const file = (side.signature as { file?: unknown } | null | undefined)?.file;
      if (typeof file === 'string') files.add(file);
    }
  return files;
}

/** Failing to edit an old comment must not fail the review; GitHub being down is retried with the job. */
async function retireStale(input: {
  publisher: ReviewPublisher;
  pr: PullRequestRef;
  active: ReadonlySet<string>;
  repoReviewRan: boolean;
  headSha: string;
  review?: number;
  log: Logger;
}): Promise<void> {
  if (input.publisher.retireInline === undefined) return;
  try {
    const edited = await input.publisher.retireInline(
      input.pr,
      retirement({
        active: input.active,
        repoReviewRan: input.repoReviewRan,
        headSha: input.headSha,
        ...(input.review !== undefined && { review: input.review }),
      }),
    );
    if (edited > 0)
      input.log.info({ edited }, 'comments of findings no longer reported were edited');
  } catch (error) {
    if (error instanceof AppError && error.code === TRANSIENT) throw error;
    input.log.warn({ err: error }, 'old comments were not edited');
  }
}

/** The same PR named by both rules is run again once. */
function outOfDate<T extends { repo: string; pr: number }>(refs: readonly T[]): T[] {
  return [...new Map(refs.map((r) => [`${r.repo}\u0000${String(r.pr)}`, r])).values()];
}

/** What the summary says of a repo review that was tried. */
function repoStepOf(
  status: RepoReviewStatus,
): Pick<SummaryInput, 'repoReview' | 'repoReviewNote' | 'repoReviewScope'> {
  switch (status.state) {
    case 'ran':
      return {
        repoReview: 'ran',
        repoReviewScope: {
          reviewed: status.reviewed,
          total: status.total,
          ...(status.planned && { planned: true }),
          ...(status.checks.withdrawn > 0 && { withdrawn: status.checks.withdrawn }),
        },
      };
    case 'failed':
      return { repoReview: 'failed', repoReviewNote: status.code };
    case 'not-run':
      return {
        repoReview: 'not-run',
        repoReviewNote: {
          'no-model': 'no model is set up for it',
          policy: "this repo's code may not be sent to the model that is set up",
          'nothing-to-review': 'no changed file could be read',
          'window-too-small': "the model's window is too small to read any of this PR's files",
          'no-diff': "this git host cannot list the PR's files",
        }[status.reason],
      };
  }
}

const skipped = (code: string, message: string): ReviewResult => ({
  status: 'skipped',
  reason: { code, message },
});

/**
 * A contract is declared in one place and changed in another: a federation module is declared in
 * a config file, but its exports are listed in an entry file, which is what a PR edits. The
 * contract's signature names that file, so a comment can go where the change is.
 */
function entryFiles(
  kept: readonly { contractId?: string | undefined }[],
  changes: readonly Pick<ChangeImpact, 'contractId' | 'before' | 'after'>[],
): string[][] {
  const byContract = new Map(changes.map((c) => [c.contractId, c]));
  return kept.map((finding) => {
    const change =
      finding.contractId === undefined ? undefined : byContract.get(finding.contractId);
    const files = [change?.after?.signature, change?.before?.signature].flatMap((signature) => {
      const file = (signature as { file?: unknown } | null | undefined)?.file;
      return typeof file === 'string' ? [file] : [];
    });
    return [...new Set(files)];
  });
}

/**
 * The model's part of a review. A model that is missing, forbidden or failing leaves the findings
 * as they are, and the summary says so; it is never a reason to fail the review.
 */
async function modelStep(
  options: ReviewExecutorOptions,
  input: {
    findings: readonly AgentFinding[];
    report: Parameters<typeof reviewWithModel>[0]['report'];
    providerRepo: Parameters<typeof reviewWithModel>[0]['providerRepo'];
    commits: { head: string; base: string };
    verdict: Parameters<typeof reviewWithModel>[0]['verdict'];
    providerLocalOnly: boolean;
    signal: AbortSignal;
  },
): Promise<AiReview> {
  const { agent, store, hosts } = options;
  if (agent === undefined)
    return {
      findings: [...input.findings],
      calls: [],
      status: { state: 'nothing-to-judge' },
      fixed: 0,
    };
  try {
    return await reviewWithModel({ runner: agent, store, hosts, ...input });
  } catch (error) {
    if (error instanceof AppError)
      return {
        findings: [...input.findings],
        calls: [],
        status: { state: 'failed', code: error.code },
        fixed: 0,
      };
    throw error;
  }
}

/**
 * The consumer review of one run. It needs the PR's patches and the name index of
 * its head; without them, or when anything goes wrong, it is left out and logged, and the review
 * goes on with what it has.
 */
async function consumerReviewStep(input: {
  runner: RoleRunner;
  run: { repo: string; brainVersions?: ReviewRunDoc['brainVersions'] };
  providerLocalOnly: boolean;
  diff: Extract<PrDiff, { kind: 'compared' }>;
  publisher: Pick<ReviewPublisher, 'changedFiles'>;
  pr: PullRequestRef;
  store: BrainStore;
  prDiff: PrDiffService;
  reported: readonly AgentFinding[];
  signal: AbortSignal;
  log: Logger;
}): Promise<
  { findings: AgentFinding[]; calls: ModelCall[]; summary: ConsumerReviewSummary } | undefined
> {
  const names = input.diff.names;
  if (names === undefined || input.publisher.changedFiles === undefined) return undefined;
  try {
    const reported = new Set<string>();
    for (const change of input.diff.changes)
      for (const consumer of [...change.consumers, ...(change.transitive ?? [])])
        for (const u of consumer.usages)
          reported.add(`${consumer.repo}\u0000${u.path}\u0000${String(u.line)}`);
    for (const f of input.reported)
      for (const c of f.consumers) reported.add(`${c.repo}\u0000${c.path}\u0000${String(c.line)}`);
    const pins = input.run.brainVersions ?? [];
    return await consumerStep({
      runner: input.runner,
      repo: input.run.repo,
      providerLocalOnly: input.providerLocalOnly,
      pins,
      changes: input.diff.changes,
      names,
      patches: await input.publisher.changedFiles(input.pr),
      classify: repoClassifier(await input.store.currentHeaders()),
      store: input.store,
      read: (files) => input.prDiff.readPinned({ brainVersions: pins }, files, input.signal),
      key: pinnedKey,
      reported,
      signal: input.signal,
    });
  } catch (error) {
    if (error instanceof AppError && error.code === TRANSIENT) throw error;
    input.log.warn(
      { code: error instanceof AppError ? error.code : 'CONSUMER_REVIEW_FAILED' },
      'consumer review skipped',
    );
    return undefined;
  }
}

/**
 * The gate of the repo, for the run. Reading it is a courtesy to the review and never a reason to
 * lose it: if it cannot be read the review is advisory, as before, and says nothing about blocking.
 */
/** Whether this repo's reviews place inline comments. Unreadable or absent: they do, as the setting's default is. */
async function inlineFor(
  options: ReviewExecutorOptions,
  repoId: string,
  log: Logger,
): Promise<InlineComments> {
  if (options.inlineComments === undefined) return 'enabled';
  try {
    return await options.inlineComments(repoId);
  } catch (error) {
    log.warn(
      { err: error },
      'the inline comments setting of the repo could not be read, so they stay on',
    );
    return 'enabled';
  }
}

async function gateFor(
  options: ReviewExecutorOptions,
  repoId: string,
  log: Logger,
): Promise<GateSettings | undefined> {
  if (options.gateOf === undefined) return undefined;
  try {
    return await options.gateOf(repoId);
  } catch (error) {
    log.warn({ err: error }, 'the gate of the repo could not be read, so the review is advisory');
    return undefined;
  }
}

/**
 * The override recorded for this head, read when the review posts. Unreadable counts as none: the
 * check then stays as the review decided, which is the safe side.
 */
async function overrideFor(
  options: ReviewExecutorOptions,
  key: { repo: string; pr: number; headSha: string },
  log: Logger,
): Promise<ReviewOverride | undefined> {
  if (options.overrideOf === undefined) return undefined;
  try {
    return await options.overrideOf(key);
  } catch (error) {
    log.warn(
      { err: error },
      'the override of the run could not be read, so the check is not let through',
    );
    return undefined;
  }
}

/**
 * The name search of a review. It never fails the review: a host that cannot list
 * the PR's files, or anything else that goes wrong, leaves the step out and is logged.
 */
async function searchNames(input: {
  diff: Extract<PrDiff, { kind: 'compared' }>;
  publisher: Pick<ReviewPublisher, 'changedFiles'>;
  pr: PullRequestRef;
  repo: string;
  pins: readonly { repoId: string; version: number }[];
  store: Pick<BrainStore, 'namesAt'>;
  log: Logger;
}): Promise<AgentFinding[]> {
  const names = input.diff.names;
  if (names === undefined || input.publisher.changedFiles === undefined) return [];
  try {
    const files = await input.publisher.changedFiles(input.pr);
    const taken = takenAwayNames({
      removed: removedFromPatches(files),
      head: names.head,
      contractNames: new Set(names.contractNames),
      precise: new Set(names.precise),
      isTest: names.isTest,
    });
    const reported = new Set<string>();
    for (const change of input.diff.changes)
      for (const consumer of [...change.consumers, ...(change.transitive ?? [])])
        for (const u of consumer.usages)
          reported.add(`${consumer.repo}\u0000${u.path}\u0000${String(u.line)}`);
    const hits = await findReferences({
      taken,
      myRepo: input.repo,
      lookup: (tokens) => input.store.namesAt(tokens, input.pins),
      reported,
      anchors: new Set(names.anchors),
    });
    return hits.map((h) => unlinkedReferenceFinding(h, input.repo));
  } catch (error) {
    input.log.warn(
      { code: error instanceof AppError ? error.code : 'NAME_SEARCH_FAILED' },
      'name search skipped',
    );
    return [];
  }
}
