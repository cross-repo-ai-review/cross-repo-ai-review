import { describe, expect, it } from 'vitest';
import { GitHubApiUnavailableError } from '../../src/hosts/errors.js';
import { retryAtOf } from '../../src/hosts/github/http.js';
import { githubWait } from '../../src/jobs/github-wait.js';

const NOW = Date.UTC(2026, 10, 26, 12, 0, 0);
const limited = (headers: Record<string, string>) => ({ status: 403, response: { headers } });
const noJitter = () => 0;

describe('when GitHub says to try again', () => {
  it('reads Retry-After first, then the reset of the rate limit when none is left', () => {
    expect(retryAtOf(limited({ 'retry-after': '60' }), NOW)).toEqual(new Date(NOW + 60_000));
    expect(
      retryAtOf(
        limited({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(NOW / 1000 + 900) }),
        NOW,
      ),
    ).toEqual(new Date(NOW + 900_000));
    // A reset in the past means now; a limit with requests left, or no header, says nothing.
    expect(
      retryAtOf(limited({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1' }), NOW),
    ).toEqual(new Date(NOW));
    expect(
      retryAtOf(limited({ 'x-ratelimit-remaining': '10', 'x-ratelimit-reset': '9' }), NOW),
    ).toBeUndefined();
    expect(retryAtOf(limited({}), NOW)).toBeUndefined();
    expect(retryAtOf(new Error('network'), NOW)).toBeUndefined();
  });

  it('waits until then, at most an hour, and gives up waiting after six hours', () => {
    const at = (ms: number) => new GitHubApiUnavailableError('limited', new Date(NOW + ms));
    expect(githubWait(at(30_000), NOW, NOW, noJitter)).toBe(30_000);
    expect(githubWait(at(5 * 3_600_000), NOW, NOW, noJitter)).toBe(3_600_000);
    expect(githubWait(at(-1_000), NOW, NOW, noJitter)).toBe(0);
    expect(githubWait(at(30_000), NOW - 7 * 3_600_000, NOW, noJitter)).toBeUndefined();
    expect(githubWait(at(30_000), NOW, NOW, () => 0.999)).toBeLessThan(32_000);
  });

  it('does not wait for other failures, or a limit with no time given', () => {
    expect(githubWait(new GitHubApiUnavailableError('down'), NOW, NOW)).toBeUndefined();
    expect(githubWait(new Error('boom'), NOW, NOW)).toBeUndefined();
  });
});
