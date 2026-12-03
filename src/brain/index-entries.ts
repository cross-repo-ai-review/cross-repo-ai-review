import { compareText } from '../lib/hash.js';
import type { ReverseIndexDoc, ReverseIndexEntry } from './documents.js';
import { IndexInconsistentError } from './errors.js';

/**
 * Puts the buckets of each contract back together: every consumer of it, in the order the
 * buckets were built in, with the versions all of them were built from. Pure.
 */
export function assembleEntries(docs: readonly ReverseIndexDoc[]): ReverseIndexEntry[] {
  const byContract = new Map<string, ReverseIndexDoc[]>();
  for (const doc of docs)
    byContract.set(doc.contractId, [...(byContract.get(doc.contractId) ?? []), doc]);

  return [...byContract]
    .sort(([a], [b]) => compareText(a, b))
    .map(([contractId, buckets]) => {
      const sorted = [...buckets].sort((a, b) => compareText(a.consumerRepo, b.consumerRepo));
      const [first] = sorted;
      if (first === undefined) throw new Error('unreachable: a contract has a bucket');
      // Buckets of one contract are written together, so a reader that sees them disagree
      // read across a write, or the index is damaged: either way it is not an answer.
      for (const b of sorted)
        if (
          b.providerRepo !== first.providerRepo ||
          b.providerVersion !== first.providerVersion ||
          b.kind !== first.kind
        )
          throw new IndexInconsistentError(contractId);
      const versions = new Map<string, number>();
      for (const b of sorted)
        for (const [repo, version] of Object.entries(b.builtFromVersions))
          versions.set(repo, version);
      return {
        schemaVersion: first.schemaVersion,
        contractId,
        providerRepo: first.providerRepo,
        providerVersion: first.providerVersion,
        kind: first.kind,
        consumers: sorted.flatMap((b) => b.consumers),
        builtFromVersions: Object.fromEntries([...versions].sort(([a], [b]) => compareText(a, b))),
      };
    });
}
