/**
 * Pacing for a hosted free tier that limits tokens per minute (`pnpm eval:prompts --pause auto`).
 * The provider says in each answer how many tokens are left and when the count resets, so the
 * evaluation waits only when the next run might not fit, instead of a fixed pause after each.
 */

/** Reads a reset time such as `885ms`, `11.9s`, `1m2.5s` or `2m` into milliseconds. `undefined` when it is not one. */
export function parseResetMs(value: string | null | undefined): number | undefined {
  if (value === null || value === undefined) return undefined;
  const match = /^(?:(\d+(?:\.\d+)?)m(?!s))?(?:(\d+(?:\.\d+)?)s)?(?:(\d+(?:\.\d+)?)ms)?$/.exec(
    value.trim(),
  );
  if (match === null || match[0] === '') return undefined;
  const [, minutes, seconds, millis] = match;
  return Math.round(
    Number(minutes ?? 0) * 60_000 + Number(seconds ?? 0) * 1000 + Number(millis ?? 0),
  );
}

export interface RateState {
  /** Tokens left this minute, as the last answer said. */
  remaining: number;
  /** When the count resets, from the same answer, in milliseconds. */
  resetMs: number;
  /** When that answer arrived. */
  at: number;
}

/** What the last answer said about the limit; `undefined` when it said nothing usable. */
export function rateFrom(headers: Headers, now: number): RateState | undefined {
  const remaining = Number(headers.get('x-ratelimit-remaining-tokens'));
  const resetMs = parseResetMs(headers.get('x-ratelimit-reset-tokens'));
  if (!Number.isFinite(remaining) || headers.get('x-ratelimit-remaining-tokens') === null) return;
  if (resetMs === undefined) return undefined;
  return { remaining, resetMs, at: now };
}

/**
 * How long to wait before the next run: nothing while enough tokens are left, otherwise until the
 * count resets (and a second more). `need` is what one run can take, its input and its answer.
 */
export function waitMs(state: RateState | undefined, now: number, need: number): number {
  if (state === undefined || state.remaining >= need) return 0;
  return Math.max(0, state.resetMs - (now - state.at)) + 1000;
}
