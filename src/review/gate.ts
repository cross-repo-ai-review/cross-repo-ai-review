import type { Verdict } from '../brain/impact.js';
import type { AtRisk, FailOn, OnTimeout } from '../config/gate-values.js';
import type { AgentFinding, FindingCategory } from './findings.js';

/** The gate of one repo as a review reads it: the platform's values with the repo's own on top. */
export interface GateSettings {
  mode: 'advisory' | 'blocking';
  failOn: readonly FailOn[];
  atRisk: AtRisk;
  staleBrain: 'use_last_good' | 'fail';
  /** How long a blocking review may wait for a verdict, and what its check does then. */
  timeoutMinutes: number;
  onTimeout: OnTimeout;
  overrideLabel: string;
}

/**
 * The verdict each `failOn` value names. `breaks-tests` (a use in a test or a story) and `safe`
 * can never fail a check; a test fails if a verdict is in neither place.
 */
export const FAIL_ON_VERDICT = {
  breaks_now: 'breaks-now',
  breaks_on_upgrade: 'breaks-on-upgrade',
  at_risk: 'at-risk',
} as const satisfies Partial<Record<FailOn, Verdict>>;
export const NEVER_FAILS: readonly Verdict[] = ['breaks-tests', 'safe'];

/** Findings about the repo's own code, from its review prompt: advice from a model, not a scan result. */
const IN_REPO: readonly FindingCategory[] = ['static', 'security', 'unit_test', 'integration'];

export interface GateInput {
  /** The worst verdict of the review, computed by code from the scan. */
  verdict: Verdict;
  findings: readonly AgentFinding[];
  gate: GateSettings;
}

export interface GateDecision {
  /** What the check ends as in blocking mode, and in advisory mode what it ends as now. */
  conclusion: 'success' | 'neutral' | 'failure';
  /** What made it fail, or would have. */
  failing: FailOn[];
  /** A repo in blocking mode would have failed this review, whatever mode the repo is in. */
  wouldBlock: boolean;
}

/**
 * The one place that decides whether a review fails its check. It uses the verdict
 * the scan computed, never a model's note. The one model finding that can count is a high severity
 * finding about the repo's own code that the second check confirmed: an unconfirmed one is advice
 * and never fails a check.
 */
export function decideGate(input: GateInput): GateDecision {
  const { verdict, findings, gate } = input;
  const hits: FailOn[] = [];
  if (verdict === 'breaks-now') hits.push('breaks_now');
  if (verdict === 'breaks-on-upgrade') hits.push('breaks_on_upgrade');
  if (verdict === 'at-risk') hits.push('at_risk');
  if (
    findings.some(
      (f) => IN_REPO.includes(f.category) && f.severity === 'high' && f.check === 'confirmed',
    )
  )
    hits.push('inrepo_high');

  const fails = (hit: FailOn) =>
    gate.failOn.includes(hit) || (hit === 'at_risk' && gate.atRisk === 'fail');
  const failing = hits.filter(fails);
  const wouldBlock = failing.length > 0;
  const base = verdict === 'safe' ? 'success' : 'neutral';
  return {
    conclusion: gate.mode === 'blocking' && wouldBlock ? 'failure' : base,
    failing,
    wouldBlock,
  };
}

/** What each reason that fails a check says, in words. */
export const FAIL_REASON: Readonly<Record<FailOn, string>> = {
  breaks_now: 'it breaks a consumer on its next deploy',
  breaks_on_upgrade: 'it breaks a consumer that upgrades',
  at_risk: 'it puts uses at risk that the scan could not settle',
  inrepo_high: 'a high severity finding about the repo’s own code, confirmed by a second check',
};

/** The reasons as one sentence part: "a, b and c". */
export function failReasons(failing: readonly FailOn[]): string {
  const words = failing.map((f) => FAIL_REASON[f]);
  return words.length <= 1
    ? (words[0] ?? '')
    : `${words.slice(0, -1).join(', ')} and ${words.at(-1) ?? ''}`;
}

/** The override label added at a head, as a review reads it. */
export interface ReviewOverride {
  by: string;
  label: string;
  /** The person may override: write or admin access to the repo, and not a bot. */
  allowed: boolean;
  permission?: string;
  /** Why it did not count, when it was not allowed. */
  reason?: string;
}
