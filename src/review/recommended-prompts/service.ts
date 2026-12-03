import { createHash } from 'node:crypto';
import type { StackProfile } from '../../extractors/contracts/profile.js';
import { fileInRepo } from '../prompt-loader.js';
import { assembleRecommendedPrompt, type AssembledPrompt } from './assemble.js';
import type { Block, BlockCategory } from './block.js';

/** Where the hub suggests the prompt is kept in the repo; the admin may choose another place. */
export const SUGGESTED_PATH = '.github/review-prompt.md';

/** What the hub knows about a repo that decides whether a prompt can be offered. */
export interface PromptRepo {
  gitUrl: string;
  trackedBranch: string;
  host: string;
  reviewPromptUrl?: string | undefined;
  stack?: StackProfile | undefined;
  deletedAt?: Date | undefined;
}

export type RecommendedPromptState =
  'available' | 'already-set' | 'nothing-matched' | 'not-scanned';

export interface RecommendedPromptBuild {
  /** A short hash of the text: the same text is the same build, so a later check can tell. */
  id: string;
  source: 'blocks';
  text: string;
  chars: number;
  /** Only blocks for every repo matched: nothing in the prompt is about this stack. */
  onlyGeneral: boolean;
  blocks: {
    id: string;
    version: number;
    category: BlockCategory;
    sources: { url: string; readAt: string }[];
  }[];
  leftOut: string[];
  suggestedPath: string;
  /** A page of the file as the hub's prompt loader reads it, or `null` when the host is not GitHub. */
  suggestedUrl: string | null;
}

export interface RecommendedPromptAnswer {
  state: RecommendedPromptState;
  build?: RecommendedPromptBuild;
}

export interface RecommendedPrompts {
  /** Whether the Repos screen should offer a prompt for this repo. */
  offered(repo: PromptRepo): boolean;
  /** What a prompt for this repo is, or why there is none. Reads nothing: it works from the repo's stored stack. */
  answer(repo: PromptRepo): RecommendedPromptAnswer;
}

/**
 * The recommended prompts over a loaded library of blocks. Building is deterministic and cheap, and
 * a list of repos asks once per repo, so the result is kept by stack.
 */
export function createRecommendedPrompts(blocks: readonly Block[]): RecommendedPrompts {
  const built = new Map<string, AssembledPrompt | undefined>();
  const assembled = (stack: StackProfile): AssembledPrompt | undefined => {
    const key = JSON.stringify(stack);
    if (!built.has(key)) {
      // Stacks are few and small, but a long-running hub must not grow without end.
      if (built.size >= 500) built.clear();
      built.set(key, assembleRecommendedPrompt(stack, blocks));
    }
    return built.get(key);
  };
  const stateOf = (repo: PromptRepo): RecommendedPromptState => {
    if (repo.reviewPromptUrl !== undefined) return 'already-set';
    if (repo.stack === undefined) return 'not-scanned';
    return assembled(repo.stack) === undefined ? 'nothing-matched' : 'available';
  };
  return {
    offered: (repo) => repo.deletedAt === undefined && stateOf(repo) === 'available',
    answer(repo) {
      const state = stateOf(repo);
      if (state !== 'available' || repo.stack === undefined) return { state };
      const prompt = assembled(repo.stack);
      if (prompt === undefined) return { state: 'nothing-matched' };
      return {
        state,
        build: {
          id: createHash('sha256').update(prompt.text).digest('hex').slice(0, 16),
          source: 'blocks',
          text: prompt.text,
          chars: prompt.text.length,
          onlyGeneral: prompt.onlyGeneral,
          blocks: prompt.blocks.map((b) => ({
            id: b.id,
            version: b.version,
            category: b.category,
            sources: b.sources.map((s) => ({ url: s.url, readAt: s.readAt })),
          })),
          leftOut: prompt.leftOut,
          suggestedPath: SUGGESTED_PATH,
          suggestedUrl: suggestedUrlOf(repo),
        },
      };
    },
  };
}

/**
 * A page of the suggested file on the repo's tracked branch, built so that the prompt loader
 * (`fileInRepo`) reads it as a file of this repo. Only for GitHub, whose pages it knows.
 */
export function suggestedUrlOf(
  repo: Pick<PromptRepo, 'gitUrl' | 'trackedBranch' | 'host'>,
): string | null {
  if (repo.host !== 'github') return null;
  const branch = repo.trackedBranch.split('/').map(encodeURIComponent).join('/');
  const page = `${repo.gitUrl.replace(/\.git$/, '').replace(/\/+$/, '')}/blob/${branch}/${SUGGESTED_PATH}`;
  return fileInRepo(page, { ...repo, repoId: 'suggested' }) === SUGGESTED_PATH ? page : null;
}
