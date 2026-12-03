/**
 * The values of the merge gate settings that more than one layer names: the environment, the
 * registry, the repo file and the review itself. One place, so they cannot drift.
 */

/** What can fail a check in blocking mode, by the name an admin or a repo file uses. */
export const FAIL_ON_VALUES = [
  'breaks_now',
  'breaks_on_upgrade',
  'at_risk',
  'inrepo_high',
] as const;
export type FailOn = (typeof FAIL_ON_VALUES)[number];

export const AT_RISK_VALUES = ['warn', 'fail'] as const;
export type AtRisk = (typeof AT_RISK_VALUES)[number];

/** What a check does when no verdict arrives in time: `open` ends it neutral, `closed` ends it failure. */
export const ON_TIMEOUT_VALUES = ['open', 'closed'] as const;
export type OnTimeout = (typeof ON_TIMEOUT_VALUES)[number];

/** Whether a review places inline comments on the lines of the diff. The summary is always posted. */
export const INLINE_COMMENTS_VALUES = ['enabled', 'disabled'] as const;
export type InlineComments = (typeof INLINE_COMMENTS_VALUES)[number];

/** Whether the review summary says a recommended review prompt is available in the hub. */
export const RECOMMEND_PROMPTS_VALUES = ['enabled', 'disabled'] as const;
export type RecommendPrompts = (typeof RECOMMEND_PROMPTS_VALUES)[number];

/** How long a blocking review may wait for a verdict, in minutes. */
export const TIMEOUT_MINUTES = { min: 1, max: 240, default: 15 } as const;

export const isFailOn = (value: string): value is FailOn =>
  (FAIL_ON_VALUES as readonly string[]).includes(value);
