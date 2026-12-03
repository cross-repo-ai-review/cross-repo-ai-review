/** The HTTP status an `@octokit/request` error carries, if it carries one. */
export function statusOf(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null || !('status' in error)) return undefined;
  return typeof error.status === 'number' ? error.status : undefined;
}

/** Whether a 403 is rate limiting (try later) rather than a refusal. */
export function limited(error: unknown): boolean {
  const headers = (error as { response?: { headers?: Record<string, string | undefined> } })
    .response?.headers;
  return headers?.['x-ratelimit-remaining'] === '0' || headers?.['retry-after'] !== undefined;
}

/**
 * When GitHub said to try again, for a request it limited: `Retry-After` (seconds) first, then
 * `x-ratelimit-reset` (epoch seconds) when no requests are left. Undefined when it said neither.
 */
export function retryAtOf(error: unknown, now: number = Date.now()): Date | undefined {
  const headers = (error as { response?: { headers?: Record<string, string | undefined> } })
    .response?.headers;
  const after = Number(headers?.['retry-after']);
  if (headers?.['retry-after'] !== undefined && Number.isFinite(after) && after >= 0)
    return new Date(now + after * 1000);
  const reset = Number(headers?.['x-ratelimit-reset']);
  if (headers?.['x-ratelimit-remaining'] === '0' && Number.isFinite(reset) && reset > 0)
    return new Date(Math.max(reset * 1000, now));
  return undefined;
}
