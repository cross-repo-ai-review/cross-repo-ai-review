import type { Verdict } from '../brain/impact.js';
import type { ImpactReport } from '../brain/impact.js';
import type { BrainStore } from '../brain/store.js';
import type { GitHosts } from '../hosts/registry.js';
import type { RepoRef } from '../hosts/types.js';
import { AppError } from '../lib/errors.js';
import type { RoleRunner } from './agent/runner.js';
import { snippetAround } from './agent/snippets.js';
import type { AgentFinding } from './findings.js';

export interface AiReviewInput {
  runner: RoleRunner;
  store: BrainStore;
  hosts: GitHosts;
  findings: readonly AgentFinding[];
  /** Where each use's brain version comes from, so its line numbers mean what they say. */
  report: Pick<ImpactReport, 'changes'>;
  /** The PR repo, as the host knows it: where the provider's code is read. */
  providerRepo: RepoRef & { host: string };
  /** The commits the provider's lines belong to: the PR head, and the version it is compared with. */
  commits: { head: string; base: string };
  /** The worst verdict of the review, for the overview. */
  verdict: Verdict;
  /** The PR repo is marked local-only. */
  providerLocalOnly: boolean;
  signal?: AbortSignal;
}

type RepoDoc = NonNullable<Awaited<ReturnType<BrainStore['getRepo']>>>;

export const siteKey = (repo: string, path: string, line: number) =>
  `${repo}\u0000${path}\u0000${String(line)}`;

/** What the model phases of a review share: where each use's code is read from, and the repos asked about. */
export interface AiContext {
  input: AiReviewInput;
  /** The brain version a use's line belongs to, by site. */
  versions: Map<string, number>;
  /** Why the scan was unsure of a use, by site. */
  whyUnsure: Map<string, readonly string[]>;
  repoOf: (id: string) => Promise<RepoDoc | undefined>;
  /** The code around a use at the commit of the brain version its line belongs to. */
  snippetOf(
    repo: RepoDoc,
    path: string,
    line: number,
    version: number,
  ): Promise<string | undefined>;
  /** The code around a line at a given commit of a repo. */
  snippetAtCommit: (
    repo: RepoRef & { host: string },
    path: string,
    line: number,
    commitSha: string,
  ) => Promise<string | undefined>;
}

export function createAiContext(input: AiReviewInput): AiContext {
  const versions = new Map<string, number>();
  const whyUnsure = new Map<string, readonly string[]>();
  for (const change of input.report.changes)
    for (const consumer of [...change.consumers, ...(change.transitive ?? [])])
      for (const usage of consumer.usages) {
        const key = siteKey(consumer.repo, usage.path, usage.line);
        versions.set(key, consumer.version);
        whyUnsure.set(key, usage.reasons);
      }

  const repos = new Map<string, RepoDoc | undefined>();
  const repoOf = async (id: string) => {
    if (!repos.has(id)) repos.set(id, await input.store.getRepo(id));
    return repos.get(id);
  };

  const snippetAtCommit: AiContext['snippetAtCommit'] = async (repo, path, line, commitSha) => {
    // The hard limit on paths: a blocked file is never even read, so it cannot reach a model.
    if (input.runner.pathBlocked(path)) return undefined;
    const adapter = input.hosts.get(repo.host);
    if (adapter?.readFile === undefined) return undefined;
    try {
      const ref: RepoRef = {
        repoId: repo.repoId,
        gitUrl: repo.gitUrl,
        trackedBranch: repo.trackedBranch,
      };
      const text = await adapter.readFile(ref, path, commitSha);
      return text === undefined ? undefined : snippetAround(text, line);
    } catch (error) {
      // A host that is down or refuses is no reason to lose the rest of the review.
      if (error instanceof AppError) return undefined;
      throw error;
    }
  };

  return {
    input,
    versions,
    whyUnsure,
    repoOf,
    snippetAtCommit,
    async snippetOf(repo, path, line, version) {
      const header = await input.store.versionHeader(repo.repoId, version);
      return header === undefined ? undefined : snippetAtCommit(repo, path, line, header.commitSha);
    },
  };
}
