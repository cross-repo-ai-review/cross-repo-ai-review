import { describe, expect, it, vi } from 'vitest';
import { GitHosts } from '../../src/hosts/registry.js';
import type { GitHostAdapter } from '../../src/hosts/types.js';
import { createRoleRunner } from '../../src/review/agent/runner.js';
import { createAiContext } from '../../src/review/ai-context.js';

const FILE = Array.from({ length: 30 }, (_, i) => `line ${String(i + 1)}`).join('\n');
const repo = {
  repoId: 'cart',
  host: 'github',
  gitUrl: 'https://github.com/acme/cart.git',
  trackedBranch: 'main',
};

function contextWith(blockedPaths: readonly string[]) {
  const readFile = vi.fn<NonNullable<GitHostAdapter['readFile']>>(() => Promise.resolve(FILE));
  const adapter = {
    id: 'github',
    assertRepoUrl: () => undefined,
    cloneAccess: () => Promise.reject(new Error('unused')),
    headOf: () => Promise.resolve('a'.repeat(40)),
    readFile,
  } satisfies GitHostAdapter;
  const runner = createRoleRunner({
    settings: undefined as never,
    blockedPaths: () => blockedPaths,
  });
  const context = createAiContext({
    runner,
    store: undefined as never,
    hosts: new GitHosts([adapter]),
    findings: [],
    report: { changes: [] },
    providerRepo: repo,
    commits: { head: 'a'.repeat(40), base: 'b'.repeat(40) },
    verdict: 'safe',
    providerLocalOnly: false,
  });
  return { context, readFile };
}

describe('the code around a use, for a model', () => {
  it('is read for an ordinary file', async () => {
    const { context, readFile } = contextWith(['**/.env']);
    const snippet = await context.snippetAtCommit(repo, 'src/cart.ts', 15, 'c'.repeat(40));
    expect(snippet).toContain('line 15');
    expect(readFile).toHaveBeenCalledTimes(1);
  });

  it('is not read at all for a blocked file, so nothing of it can reach a model', async () => {
    const { context, readFile } = contextWith(['**/.env', '**/secrets/**']);
    for (const path of ['config/.env', '.ENV', 'app/secrets/keys.ts'])
      expect(await context.snippetAtCommit(repo, path, 15, 'c'.repeat(40)), path).toBeUndefined();
    expect(readFile).not.toHaveBeenCalled();
  });

  it('follows a change of the list at once', () => {
    let blocked: string[] = [];
    const runner = createRoleRunner({ settings: undefined as never, blockedPaths: () => blocked });
    expect(runner.pathBlocked('src/cart.ts')).toBe(false);
    blocked = ['src/*.ts'];
    expect(runner.pathBlocked('src/cart.ts')).toBe(true);
  });
});
