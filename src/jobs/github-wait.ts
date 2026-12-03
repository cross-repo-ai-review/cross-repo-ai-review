import { GitHubApiUnavailableError } from '../hosts/errors.js';

/** The longest one wait for GitHub lasts, whatever it says (its limits reset within the hour). */
const MAX_WAIT_MS = 60 * 60_000;
/** A job GitHub keeps limiting for this long falls back to the normal retries and dead state. */
const GIVE_UP_AFTER_MS = 6 * 60 * 60_000;
/** Spread, so jobs that were limited together do not all ask again at the same moment. */
const JITTER_MS = 2_000;

/**
 * How long a job waits before it runs again when GitHub limited one of its requests and said when
 * to try again (`Retry-After`, or the reset of the rate limit). Undefined when GitHub said nothing,
 * or the job has been waiting for GitHub for hours: then the normal backoff and attempts apply.
 * A wait spends no attempt: being limited is not the job's failure.
 */
export function githubWait(
  error: unknown,
  jobStartedAt: number,
  now: number = Date.now(),
  random: () => number = Math.random,
): number | undefined {
  if (!(error instanceof GitHubApiUnavailableError) || error.retryAt === undefined)
    return undefined;
  if (now - jobStartedAt > GIVE_UP_AFTER_MS) return undefined;
  const until = Math.min(Math.max(error.retryAt.getTime() - now, 0), MAX_WAIT_MS);
  return until + Math.floor(random() * JITTER_MS);
}
