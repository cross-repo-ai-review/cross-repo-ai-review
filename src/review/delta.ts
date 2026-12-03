import { z } from 'zod';
import type { ChangeImpact } from '../brain/impact.js';
import type { SignatureChange } from '../brain/signature-diff.js';
import { linkAgainst } from '../brain/linker.js';
import type { RepoScan } from '../brain/provider-index.js';
import type {
  StoredConsumedContract,
  StoredExposedContract,
} from '../extractors/core/pipeline-types.js';

/** The most parts of one contract kept. */
export const MAX_PARTS = 50;

/** The most items of each kind kept on a run; a PR with more is marked `truncated`. */
export const MAX_DELTA_ITEMS = 200;

/**
 * What a PR does to the contracts around it, kept on its review run (architecture: PR review
 * flow, Several PRs at once). It is the whole of what another open PR's review needs to know about
 * this one: which contracts it changes, and which uses of other repos' contracts it adds.
 */
export const deltaSchema = z.object({
  changed: z
    .array(
      z.object({
        contractId: z.string().min(1).max(500),
        name: z.string().max(500),
        kind: z.string().max(100),
        change: z.enum(['removed', 'added', 'changed']),
        severity: z.enum(['breaking', 'risky', 'safe']),
        /**
         * Where the contract is declared in the PR (its old place for one the PR removes), for a
         * comment about the change on another PR's behalf; `file` is the entry file that lists a
         * federation module's exports, which is what the PR edits.
         */
        path: z.string().max(1_000).optional(),
        line: z.number().int().min(1).optional(),
        side: z.enum(['base', 'head']).optional(),
        file: z.string().max(1_000).optional(),
        /**
         * What inside the contract changed, for a contract that stays (an export removed from a
         * module, a prop removed from a component): the part, its name and what happened to it.
         * An added use is matched against these by name.
         */
        parts: z
          .array(
            z.object({
              part: z.string().max(50),
              name: z.string().max(500),
              change: z.enum(['removed', 'added', 'changed', 'now-required', 'now-optional']),
              field: z.string().max(100).optional(),
              severity: z.enum(['breaking', 'risky', 'safe']),
            }),
          )
          .max(MAX_PARTS),
      }),
    )
    .max(MAX_DELTA_ITEMS),
  addedUses: z
    .array(
      z.object({
        /** The repo that provides it, and its contract id (absent for a whole remote container). */
        providerRepo: z.string().min(1).max(100),
        target: z.string().min(1).max(500).optional(),
        link: z.enum(['linked', 'missing']),
        kind: z.string().max(100),
        specifier: z.string().max(1_000),
        name: z.string().max(500),
        /** Where the PR first uses it. */
        path: z.string().max(1_000),
        line: z.number().int().min(1),
      }),
    )
    .max(MAX_DELTA_ITEMS),
  /** More than `MAX_DELTA_ITEMS` of either kind were found; the rest are not kept. */
  truncated: z.boolean().optional(),
});
export type PrDelta = z.infer<typeof deltaSchema>;

/** The part of a contract's side that says where it is. */
interface PlaceOf {
  location: { path: string; line: number };
  signature?: unknown;
}

const referenceKey = (c: Pick<StoredConsumedContract, 'kind' | 'reference'>) =>
  `${c.kind}\u0000${c.reference.specifier}\u0000${c.reference.name}`;

/**
 * The changes of a PR and the uses it adds. A use is *added* when the PR's head refers to
 * something (a kind, a source and a name) that the base version did not refer to anywhere in the
 * repo: another call of something already used is not a new dependency, and if the thing is
 * removed elsewhere the existing uses are what that PR's own review reports. Added uses are linked
 * to the tracked providers with the same rules as the brain, against the providers as they are now
 * and the PR repo's own head. A use no tracked repo provides is left out.
 */
export async function prDelta(input: {
  repoId: string;
  changes: readonly (Pick<ChangeImpact, 'contractId' | 'name' | 'kind' | 'change' | 'severity'> & {
    changes: readonly SignatureChange[];
    before?: PlaceOf | undefined;
    after?: PlaceOf | undefined;
  })[];
  baseConsumes: readonly StoredConsumedContract[];
  headConsumes: readonly StoredConsumedContract[];
  headExposes: readonly StoredExposedContract[];
  /** Every tracked repo's exposes, from the current brain versions; asked for only when the PR adds a reference. */
  providers: () => Promise<readonly RepoScan[]>;
}): Promise<PrDelta> {
  const known = new Set(input.baseConsumes.map(referenceKey));
  const fresh = new Set(input.headConsumes.map(referenceKey).filter((key) => !known.has(key)));
  // The linker reads the whole of the repo's references (a remote's alias is declared in the
  // config, away from the import that uses it), so all are linked and the new ones are kept.
  const linked =
    fresh.size === 0
      ? []
      : linkAgainst(
          { repoId: input.repoId, exposes: input.headExposes, consumes: input.headConsumes },
          await input.providers(),
        ).filter((c) => fresh.has(referenceKey(c)));

  // One entry per reference, at the first place the PR uses it: the lowest path and line, so the
  // answer does not depend on the order the scan listed the uses in.
  const byReference = new Map<string, PrDelta['addedUses'][number]>();
  for (const c of linked) {
    if (c.link === 'external' || c.providerRepo === undefined) continue;
    const key = referenceKey(c);
    for (const usage of c.usages) {
      const here = byReference.get(key);
      const { path, line } = usage.location;
      if (here !== undefined && (here.path < path || (here.path === path && here.line <= line)))
        continue;
      byReference.set(key, {
        providerRepo: c.providerRepo,
        ...(c.target !== undefined && { target: c.target }),
        link: c.link,
        kind: c.kind,
        specifier: c.reference.specifier,
        name: c.reference.name,
        path,
        line,
      });
    }
  }
  const addedUses = [...byReference.values()];
  addedUses.sort(
    (a, b) =>
      a.providerRepo.localeCompare(b.providerRepo) ||
      (a.target ?? '').localeCompare(b.target ?? '') ||
      a.path.localeCompare(b.path) ||
      a.line - b.line,
  );
  const changed = input.changes.map((c) => ({
    contractId: c.contractId,
    name: c.name,
    kind: c.kind,
    change: c.change,
    severity: c.severity,
    ...placeOf(c),
    parts: c.changes.slice(0, MAX_PARTS).map((p) => ({
      part: p.part,
      name: p.name,
      change: p.change,
      ...(p.field !== undefined && { field: p.field }),
      severity: p.severity,
    })),
  }));
  const truncated = changed.length > MAX_DELTA_ITEMS || addedUses.length > MAX_DELTA_ITEMS;
  return {
    changed: changed.slice(0, MAX_DELTA_ITEMS),
    addedUses: addedUses.slice(0, MAX_DELTA_ITEMS),
    ...(truncated && { truncated: true }),
  };
}

/** Where a changed contract is: its new place, or its old one when the PR removes it. */
function placeOf(c: { after?: PlaceOf | undefined; before?: PlaceOf | undefined }) {
  const side: 'base' | 'head' = c.after !== undefined ? 'head' : 'base';
  const place = c.after ?? c.before;
  if (place === undefined) return {};
  const file = (place.signature as { file?: unknown } | null | undefined)?.file;
  return {
    path: place.location.path,
    line: place.location.line,
    side,
    ...(typeof file === 'string' && { file }),
  };
}
