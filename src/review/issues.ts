// The issue list of a review: what a pull request's reviews have found, and what
// became of each, as the one summary comment shows it. Built from the stored findings.

export interface Issue {
  /** The finding's fingerprint, which is what its inline comment is found again by. */
  fingerprint: string;
  title: string;
  severity: 'high' | 'medium' | 'low';
  /** The first review of the PR that found it. */
  foundIn: number;
  /** How many uses it affects. */
  uses: number;
  /** An earlier review had it fixed and this one found it again. */
  reopened?: boolean;
  /** For a fixed issue: the head and the review that saw it gone. */
  fixedInSha?: string;
  fixedInReview?: number;
}

export interface IssueLedger {
  /** The review these lists are for. */
  review: number;
  open: readonly Issue[];
  fixed: readonly Issue[];
  /** Fixed issues that are not listed because there are more than the limit. */
  moreFixed: number;
}

/** At most this many fixed issues are listed; the oldest are left out and counted. */
export const MAX_FIXED_ISSUES = 30;

/** What the Found column says, in words and an icon, because colour is never the only signal. */
export function foundLabel(issue: Issue, review: number): string {
  if (issue.reopened === true)
    return `🔁 Reopened in review ${String(review)} (first found in review ${String(issue.foundIn)})`;
  if (review > 1 && issue.foundIn === review) return `🆕 New, found in review ${String(review)}`;
  return `Review ${String(issue.foundIn)}`;
}

/** The counts the check shows: open issues, how many of them are new or reopened, and how many are fixed. */
export function issueCounts(ledger: IssueLedger): {
  open: number;
  added: number;
  reopened: number;
  fixed: number;
} {
  return {
    open: ledger.open.length,
    added: ledger.open.filter(
      (i) => ledger.review > 1 && i.foundIn === ledger.review && i.reopened !== true,
    ).length,
    reopened: ledger.open.filter((i) => i.reopened === true).length,
    fixed: ledger.fixed.length + ledger.moreFixed,
  };
}
