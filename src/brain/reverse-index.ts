import { DOCUMENT_SCHEMA_VERSION } from '../db/collections.js';
import { compareText, sha256Of } from '../lib/hash.js';
import type { BrainVersionDoc, ReverseIndexConsumer, ReverseIndexDoc } from './documents.js';
import type { RepoClassifier } from './file-classes.js';
import {
  linkRepos,
  type LinkedConsumedContract,
  type LinkProblem,
  type LinkResult,
  type LinkStatus,
} from './linker.js';

export interface ReverseIndexBuild {
  docs: ReverseIndexDoc[];
  /** The brain version of every repo the build read; each entry records only its own subset. */
  builtFromVersions: Record<string, number>;
  /** The linking the entries came from, for link reports. */
  linked: LinkResult;
  /** Every consumed contract by link status, including those not indexed (missing, external). */
  counts: Record<LinkStatus, number>;
  problems: LinkProblem[];
}

/** The unique key of a stored bucket. */
export const bucketKey = (doc: Pick<ReverseIndexDoc, 'contractId' | 'consumerRepo'>): string =>
  `${doc.contractId}\u0000${doc.consumerRepo}`;

/**
 * "Who uses me" from the latest brain version of every repo: one document per contract and
 * consumer repo that links to it. Pure; the store writes the result.
 */
export function buildReverseIndex(
  versions: readonly BrainVersionDoc[],
  now: Date,
  classify: RepoClassifier,
): ReverseIndexBuild {
  const byRepo = new Map(versions.map((v) => [v.repoId, v]));
  const builtFromVersions = Object.fromEntries(
    [...byRepo.values()]
      .sort((a, b) => compareText(a.repoId, b.repoId))
      .map((v) => [v.repoId, v.version]),
  );
  const exposed = new Map(
    versions.flatMap((v) =>
      v.exposes.map((e) => [e.contractId, { repo: v, contract: e }] as const),
    ),
  );
  const linked = linkRepos(versions);

  // contract id -> consumer repo -> that repo's uses of it
  const consumers = new Map<string, Map<string, ReverseIndexConsumer[]>>();
  for (const repo of linked.repos) {
    const version = byRepo.get(repo.repoId)?.version;
    if (version === undefined) continue;
    for (const c of repo.consumes) {
      if (c.link !== 'linked' || c.target === undefined) continue;
      const buckets = consumers.get(c.target) ?? new Map<string, ReverseIndexConsumer[]>();
      buckets.set(repo.repoId, [
        ...(buckets.get(repo.repoId) ?? []),
        {
          ...consumedPart(c),
          ...wrapsOf(c, byRepo.get(repo.repoId), classify),
          repo: repo.repoId,
          version,
        },
      ]);
      consumers.set(c.target, buckets);
    }
  }

  const docs: ReverseIndexDoc[] = [];
  for (const [contractId, buckets] of [...consumers].sort(([a], [b]) => compareText(a, b))) {
    const provider = exposed.get(contractId);
    if (provider === undefined) continue;
    for (const [consumerRepo, list] of [...buckets].sort(([a], [b]) => compareText(a, b))) {
      const version = list[0]?.version;
      if (version === undefined) continue;
      docs.push({
        schemaVersion: DOCUMENT_SCHEMA_VERSION,
        contractId,
        consumerRepo,
        providerRepo: provider.repo.repoId,
        providerVersion: provider.repo.version,
        kind: provider.contract.kind,
        consumers: list.sort(byConsumer),
        builtFromVersions: bucketVersions(provider.repo, consumerRepo, version),
        builtAt: now,
      });
    }
  }
  return {
    docs: docs.map((d) => ({ ...d, entryHash: entryHashOf(d) })),
    builtFromVersions,
    linked,
    counts: linked.counts,
    problems: linked.problems,
  };
}

/**
 * The edges of the transitive index: the contracts the consumer repo exposes from a file where
 * this use is, in the same package. Same file is the rule agreed for the first version; files
 * that do not ship (tests, stories, end-to-end suites) never wrap, because nothing is loaded
 * from them.
 */
function wrapsOf(
  c: LinkedConsumedContract,
  consumer: BrainVersionDoc | undefined,
  classify: RepoClassifier,
): { wraps?: string[] } {
  if (consumer === undefined) return {};
  const files = new Set(
    c.usages
      .map((u) => u.location.path)
      .filter((path) => classify(consumer.repoId, path) === 'production'),
  );
  const wraps = consumer.exposes
    .filter((e) => e.packagePath === c.packagePath && files.has(e.location.path))
    .map((e) => e.contractId);
  return wraps.length === 0 ? {} : { wraps: [...new Set(wraps)].sort(compareText) };
}

/** The versions one bucket depends on: its provider and its consumer repo. */
function bucketVersions(
  provider: BrainVersionDoc,
  consumerRepo: string,
  consumerVersion: number,
): Record<string, number> {
  const versions = new Map<string, number>([
    [provider.repoId, provider.version],
    [consumerRepo, consumerVersion],
  ]);
  return Object.fromEntries([...versions].sort(([a], [b]) => compareText(a, b)));
}

/** Everything about a bucket except when it was written. */
export function entryHashOf(doc: ReverseIndexDoc): string {
  return sha256Of({ ...doc, builtAt: undefined, entryHash: undefined });
}

/** The consumed contract as scanned, plus `inRange`; the document key already is the target. */
function consumedPart(c: LinkedConsumedContract): Omit<ReverseIndexConsumer, 'repo' | 'version'> {
  return {
    kind: c.kind,
    reference: c.reference,
    usages: c.usages,
    confidence: c.confidence,
    evidence: c.evidence,
    ...(c.dialect === undefined ? {} : { dialect: c.dialect }),
    packagePath: c.packagePath,
    producedBy: c.producedBy,
    ...(c.inRange === undefined ? {} : { inRange: c.inRange }),
    ...(c.range === undefined ? {} : { range: c.range }),
  };
}

function byConsumer(a: ReverseIndexConsumer, b: ReverseIndexConsumer): number {
  return (
    compareText(a.repo, b.repo) ||
    compareText(a.packagePath, b.packagePath) ||
    compareText(a.reference.specifier, b.reference.specifier) ||
    compareText(a.reference.name, b.reference.name) ||
    compareText(a.kind, b.kind) ||
    compareText(a.producedBy, b.producedBy)
  );
}
