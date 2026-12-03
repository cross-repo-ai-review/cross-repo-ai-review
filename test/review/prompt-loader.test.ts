import { describe, expect, it } from 'vitest';
import { DEFAULT_MAX_BYTES } from '../../src/git/fetch-text.js';
import { TextFetchError } from '../../src/git/errors.js';
import { fileInRepo, loadReviewPrompt } from '../../src/review/prompt-loader.js';

const policy = { allowedGitHosts: ['github.com'] };
const repo = (
  over: { reviewPromptUrl?: string; trackedBranch?: string; gitUrl?: string } = {},
) => ({
  repoId: 'host',
  gitUrl: 'https://github.com/acme/host.git',
  trackedBranch: 'main',
  ...over,
});
const never = () => Promise.reject(new Error('must not be called'));

describe('where a prompt URL points', () => {
  it.each([
    ['https://github.com/acme/host/blob/main/.github/review-prompt.md', '.github/review-prompt.md'],
    ['https://github.com/acme/host/blob/other-branch/a/b.md', 'a/b.md'],
    ['https://github.com/acme/host/raw/main/p.md', 'p.md'],
    ['https://GitHub.com/ACME/Host/blob/main/p.md', 'p.md'],
    ['https://github.com/acme/host/blob/main/dir%20x/p.md', 'dir x/p.md'],
  ])('%s is a file in the repo: %s', (url, path) => {
    expect(fileInRepo(url, repo())).toBe(path);
  });

  it('takes a tracked branch with slashes off the path', () => {
    const r = repo({ trackedBranch: 'release/2' });
    expect(fileInRepo('https://github.com/acme/host/blob/release/2/p/q.md', r)).toBe('p/q.md');
  });

  it('works for a repo registered with an ssh address', () => {
    const r = repo({ gitUrl: 'git@github.com:acme/host.git' });
    expect(fileInRepo('https://github.com/acme/host/blob/main/p.md', r)).toBe('p.md');
  });

  it.each([
    'https://github.com/acme/other/blob/main/p.md',
    'https://github.com/acme/host/tree/main/p.md',
    'https://github.com/acme/host/blob/main',
    'https://github.com/acme/host/blob/main/../secret.md',
    'https://github.com/acme/host/blob/main/%2e%2e/secret.md',
    'https://github.com/acme/host/blob/main/a%2F..%2F..%2Fsecret.md',
    'https://gitlab.com/acme/host/blob/main/p.md',
    'https://raw.githubusercontent.com/acme/host/main/p.md',
    'http://github.com/acme/host/blob/main/p.md',
    'https://prompts.example/review.md',
    'not a url',
  ])('%s is not', (url) => {
    expect(fileInRepo(url, repo())).toBeUndefined();
  });
});

describe('loading the review prompt', () => {
  const external = 'https://prompts.example/review.md';
  const inRepo = 'https://github.com/acme/host/blob/main/review.md';
  const ok = (text: string) => () =>
    Promise.resolve({ text, bytes: text.length, host: 'prompts.example' });

  it('is skipped when the repo has none, and touches nothing', async () => {
    const result = await loadReviewPrompt({
      repo: repo(),
      adapter: undefined,
      policy,
      fetch: never,
    });
    expect(result).toEqual({ state: 'skipped' });
  });

  it('fetches an external prompt through the safe fetcher with the policy', async () => {
    let seen: unknown;
    const result = await loadReviewPrompt({
      repo: repo({ reviewPromptUrl: external }),
      adapter: undefined,
      policy,
      fetch: (url, options) => {
        seen = [url, options.policy];
        return ok('Be strict.')();
      },
    });
    expect(seen).toEqual([external, policy]);
    expect(result).toEqual({
      state: 'loaded',
      text: 'Be strict.',
      hash: expect.stringMatching(/^[0-9a-f]{64}$/) as string,
      source: 'external',
    });
  });

  it('gives the same hash for the same text and another for a changed one', async () => {
    const hashOf = async (text: string) => {
      const r = await loadReviewPrompt({
        repo: repo({ reviewPromptUrl: external }),
        adapter: undefined,
        policy,
        fetch: ok(text),
      });
      return r.state === 'loaded' ? r.hash : undefined;
    };
    expect(await hashOf('a')).toBe(await hashOf('a'));
    expect(await hashOf('a')).not.toBe(await hashOf('b'));
  });

  it('reads a file in the repo from the head of the tracked branch, and does not fetch', async () => {
    const calls: unknown[][] = [];
    const result = await loadReviewPrompt({
      repo: repo({ reviewPromptUrl: 'https://github.com/acme/host/blob/pr-branch/review.md' }),
      adapter: {
        headOf: (r) => {
          calls.push(['head', r.trackedBranch]);
          return Promise.resolve('c'.repeat(40));
        },
        readFile: (_r, path, sha) => {
          calls.push(['read', path, sha]);
          return Promise.resolve('From the repo.');
        },
      },
      policy,
      fetch: never,
    });
    expect(calls).toEqual([
      ['head', 'main'],
      ['read', 'review.md', 'c'.repeat(40)],
    ]);
    expect(result).toMatchObject({ state: 'loaded', text: 'From the repo.', source: 'repo' });
  });

  describe('when it cannot be had, the review goes on', () => {
    const run = (text: () => Promise<string | undefined>, url = inRepo) =>
      loadReviewPrompt({
        repo: repo({ reviewPromptUrl: url }),
        adapter: { headOf: () => Promise.resolve('d'.repeat(40)), readFile: async () => text() },
        policy,
        fetch: never,
      });

    it('is unreadable when the file is not on the tracked branch', async () => {
      expect(await run(() => Promise.resolve(undefined))).toEqual({
        state: 'unreadable',
        reason: 'The review prompt was not found on the tracked branch',
      });
    });
    it.each([
      ['empty', '', 'is empty'],
      ['only blanks', ' \n\t\n', 'is empty'],
      ['with a NUL', 'a\u0000b', 'is not text'],
      ['over the limit', 'x'.repeat(DEFAULT_MAX_BYTES + 1), 'is larger than 64 KiB'],
    ])('is unreadable when the text is %s', async (_n, text, why) => {
      expect(await run(() => Promise.resolve(text))).toEqual({
        state: 'unreadable',
        reason: `The review prompt ${why}`,
      });
    });
    it('takes text of exactly the limit', async () => {
      expect((await run(() => Promise.resolve('x'.repeat(DEFAULT_MAX_BYTES)))).state).toBe(
        'loaded',
      );
    });
    it('counts bytes, not characters', async () => {
      expect((await run(() => Promise.resolve('é'.repeat(DEFAULT_MAX_BYTES / 2 + 1)))).state).toBe(
        'unreadable',
      );
    });
    it('is unreadable when the host cannot read files', async () => {
      const r = await loadReviewPrompt({
        repo: repo({ reviewPromptUrl: inRepo }),
        adapter: { headOf: never },
        policy,
        fetch: never,
      });
      expect(r).toMatchObject({
        state: 'unreadable',
        reason: expect.stringContaining('git host') as string,
      });
    });
    it('is unreadable when the host is down, without its error text', async () => {
      const r = await run(() => Promise.reject(new Error('ECONNRESET 10.0.0.1')));
      expect(r).toEqual({ state: 'unreadable', reason: 'The review prompt could not be read' });
    });
    it('is unreadable, with the fetcher’s own message, when an external URL fails', async () => {
      const r = await loadReviewPrompt({
        repo: repo({ reviewPromptUrl: external }),
        adapter: undefined,
        policy,
        fetch: () =>
          Promise.reject(new TextFetchError('TEXT_FETCH_BLOCKED', 'blocked: prompts.example')),
      });
      expect(r).toEqual({ state: 'unreadable', reason: 'blocked: prompts.example' });
    });
  });
});
