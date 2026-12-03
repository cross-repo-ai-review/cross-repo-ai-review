import { diffContracts } from '../brain/diff.js';
import type { BrainVersionDoc } from '../brain/documents.js';
import { assessCoverage, type CoverageReport } from '../brain/coverage.js';
import type { ReverseIndexConsumer, ReverseIndexEntry } from '../brain/documents.js';
import { satisfies } from '../brain/linker.js';
import { satisfiesPython } from '../brain/pep440.js';
import { repoClassifier, type RepoClassifier } from '../brain/file-classes.js';
import { assessImpact, withTransitiveImpact, type ImpactReport } from '../brain/impact.js';
import { walkTransitive, type TransitiveWalk } from '../brain/transitive.js';
import type { BrainStore } from '../brain/store.js';
import { AppError } from '../lib/errors.js';

export class RepoNotFoundError extends AppError {
  constructor(repoId: string) {
    super('REPO_NOT_FOUND', `No brain version is stored for ${repoId}`, 404);
  }
}

export class VersionNotFoundError extends AppError {
  constructor(message: string) {
    super('VERSION_NOT_FOUND', message, 404);
  }
}

export interface ImpactQuery {
  repoId: string;
  /** Defaults to the version the reverse index was built from, else the one before `head`. */
  base?: number;
  /** Defaults to the latest version. */
  head?: number;
  /** Also look for consumers of consumers, up to this many links away (default: not). */
  transitive?: { maxDepth: number };
}

interface VersionRef {
  version: number;
  commitSha: string;
}

export type ImpactResult = {
  repoId: string;
  base: VersionRef;
  head: VersionRef;
  /** The provider version the consumers' links were built against; null before any build. */
  consumersBuiltAgainst: number | null;
} & CoverageReport &
  (({ comparable: true } & ImpactReport) | { comparable: false; mismatches: string[] });

export interface ImpactService {
  find(query: ImpactQuery): Promise<ImpactResult>;
}

/**
 * "This change breaks these consumer call sites" (architecture: Contract diff, Cross-repo
 * impact): the provider's two versions are diffed, and every change is checked against the
 * consumers in the reverse index, which holds committed state.
 */
export function createImpactService(getStore: () => Promise<BrainStore>): ImpactService {
  return {
    async find(query) {
      const store = await getStore();
      const latest = await store.latestVersion(query.repoId);
      if (latest === undefined || (await store.isDeleted(query.repoId)))
        throw new RepoNotFoundError(query.repoId);
      const builtFrom = (await store.indexBuiltFrom())?.[query.repoId];

      const head = await version(store, query.repoId, query.head ?? latest.version);
      const baseNumber = query.base ?? builtFrom ?? head.version - 1;
      if (baseNumber < 1)
        throw new VersionNotFoundError(
          `${query.repoId} has no version before ${head.version} to compare with`,
        );
      const base = await version(store, query.repoId, baseNumber);

      // Coverage is read from the same index as the answer, so the two always agree.
      const headers = await store.currentHeaders();
      const covered = assessCoverage(
        headers,
        query.repoId,
        await store.consumerReposOf(query.repoId),
        (await store.indexState())?.reports ?? {},
      );
      const refs = {
        ...covered,
        repoId: query.repoId,
        base: { version: base.version, commitSha: base.commitSha },
        head: { version: head.version, commitSha: head.commitSha },
        consumersBuiltAgainst: builtFrom ?? null,
      };
      const diff = diffContracts(base, head);
      if (!diff.comparable) return { ...refs, comparable: false, mismatches: diff.mismatches };

      // Each consumer's own configured end-to-end directories count, not only the path patterns.
      const report = await assessChanges(
        store,
        query.repoId,
        diff.changes,
        repoClassifier(headers),
        query.transitive?.maxDepth,
      );
      return { ...refs, comparable: true, ...report };
    },
  };
}

/**
 * Checks contract changes of `repoId` against the consumers in the reverse index, which holds
 * committed state (architecture: Cross-repo impact). Shared by the hub's impact answer and the
 * PR review, so both grade a change the same way. With `maxDepth`, consumers of consumers too.
 */
export async function assessChanges(
  store: BrainStore,
  repoId: string,
  changes: Parameters<typeof assessImpact>[0],
  classify: RepoClassifier,
  maxDepth?: number,
  /** The version each package contract will have after the change (a PR head): npm ranges are judged against it. */
  providerVersions?: ReadonlyMap<string, string>,
): Promise<ImpactReport> {
  if (maxDepth !== undefined)
    return withWalks(store, changes, maxDepth, classify, providerVersions);
  const index = new Map(
    (await store.consumersOfProvider(repoId)).map((d) => [d.contractId, d.consumers]),
  );
  return assessImpact(
    changes,
    (id) => (index.get(id) ?? []).map((e) => judgedAt(e, providerVersions?.get(id))),
    classify,
  );
}

/**
 * A consumer is "in range" when its declared range takes the provider's version. The index
 * judged that against the version before a PR; when the PR changes the version, judge it again, so
 * a major bump reaches `breaks-on-upgrade` for consumers still on the old major.
 */
export function judgedAt(
  entry: ReverseIndexConsumer,
  version: string | undefined,
): ReverseIndexConsumer {
  if (version === undefined || entry.range === undefined) return entry;
  // A Python consumer's range is PEP 440 (`~=1.4`, `>=2,<3`), not an npm range.
  const python =
    entry.evidence === 'python-import' || entry.reference.specifier.startsWith('pypi:');
  const inRange = python ? satisfiesPython(version, entry.range) : satisfies(version, entry.range);
  return inRange === undefined ? entry : { ...entry, inRange };
}

/**
 * The direct impact and the walks from the consumers it hits, all read from one snapshot of the
 * index, so the two halves of the answer always come from the same moment.
 */
async function withWalks(
  store: BrainStore,
  changes: Parameters<typeof assessImpact>[0],
  maxDepth: number,
  classify: RepoClassifier,
  providerVersions?: ReadonlyMap<string, string>,
): Promise<ImpactReport> {
  return store.readIndexSnapshot(async (read) => {
    const wanted = changes.filter((c) => c.severity !== 'safe').map((c) => c.contractId);
    const entries = new Map<string, ReverseIndexEntry>();
    for (let i = 0; i < wanted.length; i += READ_BATCH) {
      for (const entry of await read(wanted.slice(i, i + READ_BATCH)))
        entries.set(entry.contractId, entry);
    }
    const direct = assessImpact(
      changes,
      (id) => (entries.get(id)?.consumers ?? []).map((e) => judgedAt(e, providerVersions?.get(id))),
      classify,
    );
    const walks = new Map<string, TransitiveWalk>();
    for (const change of direct.changes) {
      const start = entries.get(change.contractId);
      if (start === undefined || change.consumers.length === 0) continue;
      // Only the consumers the change hits lead further: a wrapper of an untouched use is fine.
      const hit = new Set(change.consumers.map((c) => `${c.repo}\u0000${c.packagePath}`));
      walks.set(
        change.contractId,
        await walkTransitive(start, maxDepth, read, (c) =>
          hit.has(`${c.repo}\u0000${c.packagePath}`),
        ),
      );
    }
    return withTransitiveImpact(direct, walks, maxDepth, classify);
  });
}

const READ_BATCH = 100;

async function version(store: BrainStore, repoId: string, n: number): Promise<BrainVersionDoc> {
  const doc = await store.getVersion(repoId, n);
  if (doc === undefined) throw new VersionNotFoundError(`${repoId} has no brain version ${n}`);
  return doc;
}
