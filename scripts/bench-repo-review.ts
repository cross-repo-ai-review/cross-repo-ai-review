import type { StackProfile } from '../src/extractors/contracts/profile.js';
import type { ChangedFile } from '../src/hosts/types.js';
import type { ModelCall } from '../src/review/agent/calls.js';
import type { RoleRunner } from '../src/review/agent/runner.js';
import { reviewPullRequest, type RepoReviewStatus } from '../src/review/ai-repo-review.js';
import { assembleRecommendedPrompt } from '../src/review/recommended-prompts/assemble.js';
import type { Block } from '../src/review/recommended-prompts/block.js';

// The repo review step of the benchmark replay (owner's choices, 27 November 2026): the product's
// repo reviewer runs on each PR with the recommended prompt for the repo's detected stack
//, as an admin would accept it on setup, so no text is written for the benchmark.
// Its findings become sites in the PR's own repo, as the PR comment lists them, and leave the
// verdict alone, as in the product, where in-repo findings reach only the gate.

/** One site of a result, as `bench-run.ts` writes it. */
export interface RepoReviewSite {
  consumer: string;
  file: string;
  line: number;
  snippet: string;
}

export interface BenchRepoReview {
  sites: RepoReviewSite[];
  calls: ModelCall[];
  status: RepoReviewStatus | { state: 'not-run'; reason: 'no-prompt' };
  /** The ids of the prompt's blocks, for `run.json`; empty when no block matched the stack. */
  blocks: string[];
}

/**
 * The files of a `git diff` as a host lists them: the path on the head side (the old one for a
 * deleted file) and the file's hunks from the first `@@`, the form GitHub's `patch` has. A binary
 * file has no hunks and so no patch.
 */
export function splitPatch(text: string): ChangedFile[] {
  const files: ChangedFile[] = [];
  for (const chunk of text.split(/^(?=diff --git )/m)) {
    if (!chunk.startsWith('diff --git ')) continue;
    const oldPath = /^--- a\/(.+)$/m.exec(chunk)?.[1];
    const newPath = /^\+\+\+ b\/(.+)$/m.exec(chunk)?.[1];
    const header = /^diff --git a\/(.+?) b\/(.+)$/m.exec(chunk);
    const file = newPath ?? oldPath ?? header?.[2];
    if (file === undefined) continue;
    const hunks = chunk.indexOf('\n@@');
    const patch = hunks === -1 ? undefined : chunk.slice(hunks + 1).replace(/\n$/, '');
    files.push({ path: file, ...(patch !== undefined && { patch }) });
  }
  return files;
}

/** Runs the product's repo review on one PR of the replay. Never throws for a failing model. */
export async function benchRepoReview(input: {
  runner: RoleRunner;
  blocks: readonly Block[];
  repo: string;
  stack: StackProfile;
  patch: string;
  /** Where a head line is in the pinned baseline, or `undefined` for a line the PR adds. */
  place: (file: string, line: number) => Promise<{ line: number; snippet: string } | undefined>;
  /** Files that declare a contract the PR changed, as the executor gives them. */
  contractFiles: ReadonlySet<string>;
}): Promise<BenchRepoReview> {
  const prompt = assembleRecommendedPrompt(input.stack, input.blocks);
  if (prompt === undefined)
    return { sites: [], calls: [], status: { state: 'not-run', reason: 'no-prompt' }, blocks: [] };
  const files = splitPatch(input.patch);
  const result = await reviewPullRequest({
    runner: input.runner,
    publisher: { changedFiles: () => Promise.resolve(files) },
    pr: { repo: { repoId: input.repo, gitUrl: '', trackedBranch: '' }, pr: 0 },
    prompt: prompt.text,
    localOnly: false,
    contractFiles: input.contractFiles,
  });
  const sites: RepoReviewSite[] = [];
  for (const f of result.findings) {
    const at = await input.place(f.provider.path, f.provider.line);
    if (at !== undefined) sites.push({ consumer: input.repo, file: f.provider.path, ...at });
  }
  return {
    sites,
    calls: result.calls,
    status: result.status,
    blocks: prompt.blocks.map((b) => `${b.id}@${String(b.version)}`),
  };
}
