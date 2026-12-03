import { describe, expect, it } from 'vitest';
import type { StackProfile } from '../../src/extractors/contracts/profile.js';
import { fileInRepo } from '../../src/review/prompt-loader.js';
import { loadBlocks } from '../../src/review/recommended-prompts/library.js';
import {
  createRecommendedPrompts,
  suggestedUrlOf,
  type PromptRepo,
} from '../../src/review/recommended-prompts/service.js';

const stack: StackProfile = {
  packages: [
    {
      path: '.',
      languages: ['javascript'],
      runtimes: [],
      frameworks: ['react@19.0.0'],
      extractors: [],
    },
  ],
  unsupported: [],
};
const repo = (over: Partial<PromptRepo> = {}): PromptRepo => ({
  gitUrl: 'https://github.com/acme/web.git',
  trackedBranch: 'main',
  host: 'github',
  stack,
  ...over,
});

describe('the recommended prompts of a repo', async () => {
  const prompts = createRecommendedPrompts(await loadBlocks());

  it('is available for a scanned repo with no prompt', () => {
    expect(prompts.offered(repo())).toBe(true);
    const answer = prompts.answer(repo());
    expect(answer.state).toBe('available');
    expect(answer.build?.onlyGeneral).toBe(false);
  });

  it('is not offered for a repo with a prompt, one never scanned, or one that is deleted', () => {
    expect(prompts.answer(repo({ reviewPromptUrl: 'https://example.com/p.md' }))).toEqual({
      state: 'already-set',
    });
    expect(prompts.answer(repo({ stack: undefined }))).toEqual({ state: 'not-scanned' });
    expect(prompts.offered(repo({ deletedAt: new Date() }))).toBe(false);
  });

  it('says nothing matched when the library has nothing for the stack, and onlyGeneral when only general blocks do', () => {
    expect(createRecommendedPrompts([]).answer(repo()).state).toBe('nothing-matched');
    const unknown: StackProfile = {
      packages: [{ path: '.', languages: ['go'], runtimes: [], frameworks: [], extractors: [] }],
      unsupported: [],
    };
    expect(prompts.answer(repo({ stack: unknown })).build?.onlyGeneral).toBe(true);
  });

  it('gives the same text, and so the same id, for the same stack, and another for another', () => {
    const a = prompts.answer(repo()).build;
    expect(prompts.answer(repo({ gitUrl: 'https://github.com/acme/other.git' })).build?.id).toBe(
      a?.id,
    );
    const python: StackProfile = {
      packages: [
        { path: '.', languages: ['python'], runtimes: [], frameworks: ['flask'], extractors: [] },
      ],
      unsupported: [],
    };
    expect(prompts.answer(repo({ stack: python })).build?.id).not.toBe(a?.id);
  });
});

describe('the suggested address', () => {
  it('is a page of the file that the prompt loader reads as the file of this repo, branch with slashes too', () => {
    for (const trackedBranch of ['main', 'release/2026', 'feat/a b']) {
      const r = repo({ trackedBranch });
      const url = suggestedUrlOf(r);
      expect(url).toBeTypeOf('string');
      expect(fileInRepo(url ?? '', { ...r, repoId: 'web' })).toBe('.github/review-prompt.md');
    }
  });

  it('is null for a host other than GitHub, and for a git address it cannot read', () => {
    expect(suggestedUrlOf(repo({ host: 'local' }))).toBeNull();
    expect(suggestedUrlOf(repo({ gitUrl: 'not a url' }))).toBeNull();
  });
});
