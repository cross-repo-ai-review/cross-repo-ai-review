import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { ImpactReport, Verdict } from '../src/brain/impact.js';
import type { BrainStore } from '../src/brain/store.js';
import type { GitHosts } from '../src/hosts/registry.js';
import type { ModelCall } from '../src/review/agent/calls.js';
import type { RoleRunner } from '../src/review/agent/runner.js';
import { reviewWithModel, type AiStatus } from '../src/review/ai-review.js';
import { deterministicFindings } from '../src/review/deterministic.js';

// The model's part of `pnpm bench:run`: the product's own AI review of the uses the scan was unsure
// about (judge, then a second look), run over the benchmark's work directory, and the rule that
// turns its notes into the result. The product's verdicts stay the scan's; a run with a model asks
// what a reader of the notes would conclude, so it counts a note only when the second look
// supports it (`check: confirmed`).

export interface SiteNote {
  /** What the model judged and the second look supported. */
  assessment: 'breaks' | 'safe';
}

export interface AiStep {
  /** Per site (`repo\0file\0line`): only notes that a second look supported, and only `breaks` or `safe`. */
  notes: Map<string, SiteNote>;
  calls: ModelCall[];
  status: AiStatus;
}

export const siteId = (repo: string, file: string, line: number) =>
  `${repo}\u0000${file}\u0000${String(line)}`;

/** The text of a file at a commit, from the work directory; `undefined` when it is not there. */
function showAt(repoDir: string, sha: string, file: string): string | undefined {
  try {
    return execFileSync('git', ['show', `${sha}:${file}`], {
      cwd: repoDir,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return undefined;
  }
}

export interface AiStepInput {
  runner: RoleRunner;
  /** The work directory `materialize` wrote. */
  work: string;
  /** The PR's repo, its baseline commit, its head commit and the patched copy that holds the head. */
  pr: { repo: string; baseSha: string; headSha: string; headDir: string };
  /** The commit each repo was scanned at (its baseline). */
  commits: ReadonlyMap<string, string>;
  report: Pick<ImpactReport, 'changes'>;
  verdict: Verdict;
}

/** Runs the AI review of one PR and returns the notes that may change the result. */
export async function aiStep(input: AiStepInput): Promise<AiStep> {
  const { runner, work, pr, commits, report } = input;
  const repoDoc = (repoId: string) => ({
    repoId,
    host: 'bench',
    gitUrl: `bench://${repoId}`,
    trackedBranch: 'main',
    localOnly: false,
  });
  // Only what the AI review reads of the store and the host: a repo, and the commit of a version.
  const store = {
    getRepo: (id: string) => Promise.resolve(commits.has(id) ? repoDoc(id) : undefined),
    versionHeader: (repoId: string) => {
      const commitSha = commits.get(repoId);
      return Promise.resolve(commitSha === undefined ? undefined : { commitSha });
    },
  } as unknown as BrainStore;
  const adapter = {
    readFile: async (ref: { repoId: string }, file: string, sha: string) => {
      // The PR's head exists only as the patched copy; every other commit is in the repo's own git.
      if (ref.repoId === pr.repo && sha === pr.headSha)
        return readFile(path.join(pr.headDir, file), 'utf8').catch(() => undefined);
      return showAt(path.join(work, 'repos', ref.repoId), sha, file);
    },
  };
  const hosts = { get: () => adapter } as unknown as GitHosts;

  const { findings } = deterministicFindings(pr.repo, report);
  const review = await reviewWithModel({
    runner,
    store,
    hosts,
    findings,
    report,
    providerRepo: { ...repoDoc(pr.repo), repoId: pr.repo },
    commits: { head: pr.headSha, base: pr.baseSha },
    verdict: input.verdict,
    providerLocalOnly: false,
  });

  const notes = new Map<string, SiteNote>();
  for (const finding of review.findings)
    for (const consumer of finding.consumers) {
      const ai = consumer.ai;
      if (ai?.check !== 'confirmed' || ai.assessment === 'unsure') continue;
      notes.set(siteId(consumer.repo, consumer.path, consumer.line), { assessment: ai.assessment });
    }
  return { notes, calls: review.calls, status: review.status };
}
