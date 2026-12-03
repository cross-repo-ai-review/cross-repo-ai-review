import { describe, expect, it, vi } from 'vitest';
import type { BrainStore } from '../../src/brain/store.js';
import { GitHosts } from '../../src/hosts/registry.js';
import type { CheckInput, GitHostAdapter, ReviewPublisher } from '../../src/hosts/types.js';
import { createLogger } from '../../src/lib/logger.js';
import { createWaitingCheck } from '../../src/review/waiting-check.js';
import type { ReviewRunDoc } from '../../src/review/runs.js';

const run = { repo: 'host', pr: 4, headSha: 'a'.repeat(40) } as ReviewRunDoc;
const repo = {
  repoId: 'host',
  host: 'github',
  gitUrl: 'https://github.com/acme/host.git',
  trackedBranch: 'main',
};

function setup(over: { repo?: typeof repo | undefined; fail?: boolean } = {}) {
  const posted: { headSha: string; check: CheckInput }[] = [];
  const publisher = {
    setCheck: vi.fn((target: { headSha: string }, check: CheckInput) => {
      if (over.fail) return Promise.reject(new Error('GitHub is down'));
      posted.push({ headSha: target.headSha, check });
      return Promise.resolve({ checkId: 1, action: 'created' as const });
    }),
  } as unknown as ReviewPublisher;
  const hosts = new GitHosts([{ id: 'github', publisher } as unknown as GitHostAdapter]);
  const store = {
    getRepo: () => Promise.resolve('repo' in over ? over.repo : repo),
  } as unknown as BrainStore;
  const warn = vi.fn();
  const logger = Object.assign(createLogger('silent'), { warn });
  return { posted, warn, post: createWaitingCheck({ store, hosts, logger }) };
}

describe('the waiting check', () => {
  it('posts a queued check on the head commit that says what the run waits for', async () => {
    const { posted, post } = setup();
    await post(run);
    expect(posted).toHaveLength(1);
    expect(posted[0]?.headSha).toBe(run.headSha);
    expect(posted[0]?.check).toMatchObject({ state: 'pending', title: 'Waiting for the brain' });
  });

  it('does nothing for a repo that is not registered', async () => {
    const { posted, post } = setup({ repo: undefined });
    await post(run);
    expect(posted).toEqual([]);
  });

  it('logs a failure and does not throw, so the review is not stopped', async () => {
    const { warn, post } = setup({ fail: true });
    await expect(post(run)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
  });
});
