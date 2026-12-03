import type { ImpactReport, Verdict } from '../brain/impact.js';
import type { CheckInput } from '../hosts/types.js';
import { VERDICT_LABEL } from './comments.js';
import { failReasons, type ReviewOverride } from './gate.js';
import type { FailOn } from '../config/gate-values.js';
import { CHECK_NAME } from './check-name.js';
import { escapeText } from './markdown.js';

export { CHECK_NAME };

export type CheckPhase =
  | { phase: 'waiting' }
  | { phase: 'running' }
  | {
      phase: 'done';
      verdict: Verdict;
      counts: ImpactReport['counts'];
      /** The other open PRs this one is in conflict with (such as `catalog#1`), and how many conflicts there are. */
      conflicts?: { prs: string[]; count: number };
      /** New uses of something the provider does not expose. */
      missing?: number;
      /** The PR this one is stacked on. */
      stackedOn?: number;
      aiUnavailable?: boolean;
      /** The issues of this PR's reviews: open, how many are new or reopened, and fixed. */
      issues?: { open: number; added: number; reopened: number; fixed: number };
      /** The repo's gate and what it decided. Without it the check is advisory, as before. */
      gate?: {
        mode: 'advisory' | 'blocking';
        failing: readonly FailOn[];
        /** The override label was added at this head. It only counts when something would fail the check. */
        override?: ReviewOverride;
      };
    }
  /** Blocking mode with `staleBrain: fail`: the brain could not be brought up to the PR base. */
  | { phase: 'stale-brain' }
  /** A blocking review got no verdict within the wait. `closed`: the gate says to fail then. */
  | { phase: 'timed-out'; minutes: number; closed: boolean }
  | {
      phase: 'not-reviewed';
      reason: { code: string; message: string };
      /** The repo is in blocking mode: the review not finishing still does not block (fail-open). */
      blocking?: boolean;
    };

const ADVISORY_NOTE =
  'This check is advisory: it never fails and does not block the merge. The details are in the review comment on the pull request.';
const BLOCKING_NOTE =
  'This check is blocking: it fails when the review finds something this repo has chosen to fail on. It only stops a merge if the repo marks it as a required check. The details are in the review comment on the pull request.';

/**
 * The check a run reports in advisory mode (architecture: Merge gate, Advisory and blocking
 * modes): *success* when nothing is hit, *neutral* when something is, and *neutral* "not
 * reviewed" when the review could not finish, so an outage never looks like a pass or a failure.
 * Blocking mode, with its failure result and fail-open timeout, is a later milestone.
 */
export function renderCheck(phase: CheckPhase): CheckInput {
  switch (phase.phase) {
    case 'waiting':
      return {
        name: CHECK_NAME,
        state: 'pending',
        title: 'Waiting for the brain',
        summary:
          "The review starts when the repository's brain has caught up with the pull request.",
      };
    case 'running':
      return {
        name: CHECK_NAME,
        state: 'running',
        title: 'Review in progress',
        summary: 'Checking which other repositories use what this pull request changes.',
      };
    case 'stale-brain':
      return {
        name: CHECK_NAME,
        state: 'completed',
        conclusion: 'failure',
        title: '⛔ Blocked: the brain is out of date',
        summary: [
          "The brain of this repo could not be brought up to the pull request's base in time, and this repo's gate is set to fail when that happens (`staleBrain: fail`). Nothing was compared, so nothing is known about this pull request yet.",
          'The brain is updated by scans of the tracked branch. A new commit on the pull request is reviewed again, and so is a pull request that is re-opened once the brain has caught up.',
          BLOCKING_NOTE,
        ].join('\n\n'),
      };
    case 'timed-out':
      return {
        name: CHECK_NAME,
        state: 'completed',
        conclusion: phase.closed ? 'failure' : 'neutral',
        title: phase.closed ? '⛔ Not reviewed in time' : 'Not reviewed in time',
        summary: [
          `No verdict arrived within ${String(phase.minutes)} minute${phase.minutes === 1 ? '' : 's'}. The hub, a worker or a model may be down or slow.`,
          phase.closed
            ? "This repo's gate is set to fail when that happens (`onTimeout: closed`), so this check fails and stops the merge until a verdict arrives."
            : 'This check is neutral so that an outage does not stop merges (`onTimeout: open`). It does not mean the pull request is safe.',
          'If the review finishes later, its result replaces this one.',
          BLOCKING_NOTE,
        ].join('\n\n'),
      };
    case 'not-reviewed':
      return {
        name: CHECK_NAME,
        state: 'completed',
        conclusion: 'neutral',
        title: 'Not reviewed',
        summary: [
          `The review could not finish (${escapeText(phase.reason.code)}): ${escapeText(phase.reason.message)}`,
          phase.blocking === true
            ? 'This check is neutral because the review could not finish, so it does not block the merge.'
            : ADVISORY_NOTE,
        ].join('\n\n'),
      };
    case 'done': {
      // These are counted with the at-risk ones, but they are not call sites.
      const conflictCount = phase.conflicts?.count ?? 0;
      const missing = phase.missing ?? 0;
      const counts = {
        ...phase.counts,
        'at-risk': phase.counts['at-risk'] - conflictCount - missing,
      };
      const hits = Object.entries(counts).filter(([, n]) => n > 0);
      const sites = hits.reduce((sum, [, n]) => sum + n, 0);
      const withPrs = phase.conflicts?.prs.map(escapeText).join(', ');
      const label = VERDICT_LABEL[phase.verdict];
      const parts = [
        ...(sites > 0 ? [`${String(sites)} call site${sites === 1 ? '' : 's'} affected`] : []),
        ...(withPrs === undefined ? [] : [`conflicts with ${withPrs}`]),
        ...(missing > 0
          ? [`${String(missing)} use${missing === 1 ? '' : 's'} of something not exposed`]
          : []),
      ];
      const failing =
        phase.gate?.mode === 'blocking' && phase.gate.failing.length > 0 ? phase.gate.failing : [];
      const override = failing.length > 0 ? phase.gate?.override : undefined;
      const overridden = override?.allowed === true;
      // Let through by the label: the reasons stay in the check, and so does who allowed it.
      const blocked = overridden ? [] : failing;
      const blocking = phase.gate?.mode === 'blocking';
      return {
        name: CHECK_NAME,
        state: 'completed',
        conclusion:
          blocked.length > 0
            ? 'failure'
            : overridden || phase.verdict === 'safe'
              ? 'success'
              : 'neutral',
        title: `${
          overridden
            ? `✅ Overridden by ${escapeText(override.by)}`
            : blocked.length > 0
              ? `⛔ Blocked: ${failReasons(blocked)}`
              : phase.verdict === 'safe'
                ? '✅ No cross-repo breaks found'
                : `${label}: ${parts.join(', ')}`
        }${phase.stackedOn === undefined ? '' : ` (stacked on \\#${String(phase.stackedOn)})`}`,
        summary: [
          ...(hits.length > 0 || withPrs !== undefined || missing > 0
            ? [
                [
                  ...hits.map(
                    ([verdict, n]) => `- ${VERDICT_LABEL[verdict as Verdict]}: ${String(n)}`,
                  ),
                  ...(withPrs === undefined
                    ? []
                    : [`- Conflicts with other open PRs: ${String(conflictCount)} (${withPrs})`]),
                  ...(missing > 0
                    ? [`- New uses of something the provider does not expose: ${String(missing)}`]
                    : []),
                ].join('\n'),
              ]
            : []),
          ...(phase.issues === undefined || phase.issues.open + phase.issues.fixed === 0
            ? []
            : [issuesLine(phase.issues)]),
          ...(phase.stackedOn === undefined
            ? []
            : [
                `Stacked on \\#${String(phase.stackedOn)}: compared with that pull request's branch, not with the tracked branch.`,
              ]),
          ...(phase.aiUnavailable === true
            ? ['The AI review was not available; this is what the code found on its own.']
            : []),
          ...(overridden
            ? [
                `This review would fail the check because ${failReasons(failing)}. ${escapeText(override.by)} let it through with the label \`${escapeText(override.label)}\`${override.permission === undefined ? '' : `, as someone with ${escapeText(override.permission)} access to the repo`}. The findings in the review comment are unchanged.`,
              ]
            : []),
          ...(blocked.length > 0
            ? [
                `This check fails because ${failReasons(blocked)}. Fix what the review comment lists, or ask an admin to change the gate of this repo.`,
              ]
            : []),
          ...(override !== undefined && !overridden
            ? [
                `${escapeText(override.by)} added the label \`${escapeText(override.label)}\`, but it did not count: ${escapeText(override.reason ?? 'they may not override')}.`,
              ]
            : []),
          blocking ? BLOCKING_NOTE : ADVISORY_NOTE,
        ].join('\n\n'),
      };
    }
  }
}

/** One line for the check: how many issues are open, how many of those came in with this review, and how many are fixed. */
function issuesLine(c: { open: number; added: number; reopened: number; fixed: number }): string {
  const news = [
    ...(c.added > 0 ? [`${String(c.added)} new`] : []),
    ...(c.reopened > 0 ? [`${String(c.reopened)} reopened`] : []),
  ];
  return `Issues: ${String(c.open)} open${news.length > 0 ? ` (${news.join(', ')})` : ''}, ${String(c.fixed)} fixed.`;
}
