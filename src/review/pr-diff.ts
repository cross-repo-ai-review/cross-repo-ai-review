import { diffContracts } from '../brain/diff.js';
import { repoClassifier } from '../brain/file-classes.js';
import type { ImpactReport } from '../brain/impact.js';
import type { BrainStore } from '../brain/store.js';
import { cloneRepo, type Checkout, type CloneOptions } from '../git/clone.js';
import type { UrlPolicy } from '../git/policy.js';
import type { GitHosts } from '../hosts/registry.js';
import {
  ScanAbortedError,
  ScanHostUnsupportedError,
  ScanRepoNotFoundError,
  ScanShaMismatchError,
} from '../services/scan-errors.js';
import { scanDirectory, type ScanTree } from '../services/scan.js';
import { assessChanges } from '../services/impact.js';
import { prDelta, type PrDelta } from './delta.js';
import { checkChangedUses, type UseMismatch } from './use-checks.js';
import { anchorNamesOf, contractNamesOf, preciseNamesOf } from './name-search.js';
import type { NameIndex } from '../extractors/core/names.js';
import {
  verifyWithTypes,
  type TypeCheckSettings,
  type TypeCheckSummary,
} from './type-check/step.js';
import type { ReviewRunDoc } from './runs.js';
import { readCheckoutFile } from './checkout-files.js';

interface VersionRef {
  /** The brain version compared with; absent for a stacked PR, whose base is a commit that was scanned for this review. */
  version?: number;
  commitSha: string;
}

/**
 * What a PR changes in the contracts its repo exposes, and who is hit (architecture: PR review
 * flow, steps 4 and 5). `no-baseline`: the repo had no brain version when the run pinned its
 * snapshot, so there is nothing to diff against. `not-comparable`: the baseline was scanned by
 * other extractor or parser versions, so a diff would blame the upgrade on the PR.
 */
export type PrDiff =
  | { kind: 'no-baseline' }
  | { kind: 'not-comparable'; base: VersionRef; mismatches: string[] }
  | ({
      kind: 'compared';
      base: VersionRef;
      headSha: string;
      delta: PrDelta;
      /** New or changed uses of other repos' contracts that do not fit them (`review/use-checks.ts`). */
      useMismatches?: UseMismatch[];
      /** The head's name index, and the names the repo offers as contracts at the base. */
      names?: {
        head: NameIndex;
        contractNames: string[];
        precise: string[];
        anchors: string[];
        isTest: (path: string) => boolean;
      };
      /** What the type-checks of uses at risk did; absent when the step is not set up. */
      typeChecks?: TypeCheckSummary;
    } & ImpactReport);

export interface PrDiffService {
  diff(
    run: Pick<ReviewRunDoc, 'repo' | 'headSha' | 'brainVersions'> &
      Partial<Pick<ReviewRunDoc, 'baseSha' | 'stackedOn'>>,
    signal?: AbortSignal,
  ): Promise<PrDiff>;
  /**
   * Files of other repos at the commits of the brain versions the run pinned. Each repo is cloned once and deleted after. A file that cannot be read safely
   * is left out of the answer, keyed `repo NUL path`.
   */
  readPinned(
    run: Pick<ReviewRunDoc, 'brainVersions'>,
    files: readonly { repo: string; path: string }[],
    signal?: AbortSignal,
  ): Promise<Map<string, string>>;
}

/** The key of a file in `readPinned`'s answer. */
export const pinnedKey = (repo: string, path: string): string => `${repo}\u0000${path}`;

export interface PrDiffOptions {
  policy: UrlPolicy;
  hosts: GitHosts;
  /** Fetches the PR head; tests replace it. */
  clone?: (options: CloneOptions) => Promise<Checkout>;
  /** Scans the checkout; the review worker passes `isolatedScanTree`, as the scan worker does. */
  scanTree?: ScanTree;
  /** Also look for consumers of consumers, this many links away (default: direct consumers only). */
  maxDepth?: number;
  /** Type-checks of uses at risk; absent, the step does not run. */
  typeChecks?: {
    settings: () => TypeCheckSettings;
    check?: Parameters<typeof verifyWithTypes>[2]['check'];
  };
}

/**
 * Scans the PR head and diffs it against the version of the repo the run pinned, then looks up
 * the consumers of every changed contract in the reverse index. Nothing is stored: a PR head is
 * not a brain version, and the clone is deleted when the diff is done. The whole head is scanned
 * for now, because the per-file cache does not exist yet. Consumers are judged as they link
 * today (the index holds committed state), also when a consumer's own brain is mid-update.
 */
export function createPrDiffService(
  getStore: () => Promise<BrainStore>,
  {
    policy,
    hosts,
    clone = cloneRepo,
    scanTree = scanDirectory,
    maxDepth,
    typeChecks,
  }: PrDiffOptions,
): PrDiffService {
  return {
    async readPinned(run, files, signal) {
      const store = await getStore();
      const checkout = checkoutPinned(store, hosts, policy, clone, run.brainVersions);
      const out = new Map<string, string>();
      const byRepo = new Map<string, string[]>();
      for (const f of files) byRepo.set(f.repo, [...(byRepo.get(f.repo) ?? []), f.path]);
      for (const [repoId, paths] of byRepo) {
        if (signal?.aborted === true) break;
        const repo = await checkout(repoId);
        if (repo === undefined) continue;
        try {
          for (const p of new Set(paths)) {
            const text = await readCheckoutFile(repo.dir, p);
            if (text !== undefined) out.set(pinnedKey(repoId, p), text);
          }
        } finally {
          await repo.dispose();
        }
      }
      return out;
    },

    async diff(run, signal) {
      const store = await getStore();
      const pinned = run.brainVersions?.find((v) => v.repoId === run.repo);
      if (pinned === undefined) return { kind: 'no-baseline' };
      const stacked = run.stackedOn !== undefined && run.baseSha !== undefined;
      // A stacked PR is compared with its base commit, scanned for this review; every other PR with
      // the version of the tracked branch it was written against.
      const version = stacked ? undefined : await store.getVersion(run.repo, pinned.version);
      if (!stacked && version === undefined) return { kind: 'no-baseline' };

      const repo = await store.getRepo(run.repo);
      if (repo === undefined) throw new ScanRepoNotFoundError(run.repo);
      const adapter = hosts.get(repo.host);
      if (adapter === undefined) throw new ScanHostUnsupportedError(repo.host);
      const access = await adapter.cloneAccess({
        repoId: repo.repoId,
        gitUrl: repo.gitUrl,
        trackedBranch: repo.trackedBranch,
      });

      const fetch = (ref: string) =>
        clone({
          url: access.url,
          ref,
          policy,
          ...(access.credentials !== undefined && { credentials: access.credentials }),
        });
      // A consumer of the PR's repo, at the commit of the brain version the run pinned for it.
      const consumerCheckout = checkoutPinned(store, hosts, policy, clone, run.brainVersions);

      // The base side: the pinned brain version, or (stacked) a throwaway scan of the base commit.
      let base: {
        ref: VersionRef;
        exposes: Awaited<ReturnType<ScanTree>>['result']['exposes'];
        consumes: Awaited<ReturnType<ScanTree>>['result']['consumes'];
        extractorVersions: Record<string, string>;
        parserVersions: Record<string, string>;
      };
      if (version !== undefined) {
        base = {
          ref: { version: version.version, commitSha: version.commitSha },
          exposes: version.exposes,
          consumes: version.consumes,
          extractorVersions: version.extractorVersions,
          parserVersions: version.parserVersions,
        };
      } else {
        const baseSha = run.baseSha as string;
        const baseCheckout = await fetch(baseSha);
        try {
          if (baseCheckout.sha !== baseSha)
            throw new ScanShaMismatchError(baseSha, baseCheckout.sha);
          if (signal?.aborted === true) throw new ScanAbortedError();
          const { result: scanned } = await scanTree(run.repo, baseCheckout.dir, signal);
          base = {
            ref: { commitSha: baseSha },
            exposes: scanned.exposes,
            consumes: scanned.consumes,
            extractorVersions: scanned.extractorVersions,
            parserVersions: scanned.parserVersions,
          };
        } finally {
          await baseCheckout.dispose();
        }
      }

      const checkout = await fetch(run.headSha);
      try {
        if (checkout.sha !== run.headSha) throw new ScanShaMismatchError(run.headSha, checkout.sha);
        if (signal?.aborted === true) throw new ScanAbortedError();
        const { result } = await scanTree(run.repo, checkout.dir, signal);
        const baseRef = base.ref;
        const diff = diffContracts(base, result);
        if (!diff.comparable)
          return { kind: 'not-comparable', base: baseRef, mismatches: diff.mismatches };

        const classify = repoClassifier(await store.currentHeaders());
        const report = await assessChanges(
          store,
          run.repo,
          diff.changes,
          classify,
          maxDepth,
          packageVersions(base.exposes, result.exposes),
        );
        // Uses at risk of typed contracts, confirmed by the compiler where it can.
        let baseCheckout: Awaited<ReturnType<typeof fetch>> | undefined;
        const checked =
          typeChecks === undefined
            ? undefined
            : await verifyWithTypes(
                report,
                {
                  providerRepo: run.repo,
                  headDir: checkout.dir,
                  baseDir: async () => {
                    baseCheckout ??= await fetch(baseRef.commitSha).catch(() => undefined);
                    return baseCheckout?.dir;
                  },
                  providerContracts: [...base.exposes, ...result.exposes],
                  ...(signal !== undefined && { signal }),
                },
                {
                  settings: typeChecks.settings,
                  consumerCheckout,
                  ...(typeChecks.check !== undefined && { check: typeChecks.check }),
                },
              ).finally(() => baseCheckout?.dispose());
        const judged = checked?.report ?? report;
        // Every tracked repo's exposes, read once and only if a step asks.
        let providers: ReturnType<typeof providersOf> | undefined;
        const providersOnce = () => (providers ??= providersOf(store));
        const delta = await prDelta({
          repoId: run.repo,
          changes: judged.changes,
          baseConsumes: base.consumes,
          headConsumes: result.consumes,
          headExposes: result.exposes,
          providers: providersOnce,
        });
        // What the PR's new or changed uses read, pass and send, against their providers now.
        const uses = await checkChangedUses({
          repoId: run.repo,
          baseConsumes: base.consumes,
          headConsumes: result.consumes,
          headExposes: result.exposes,
          providers: providersOnce,
          classify,
        });
        return {
          kind: 'compared',
          base: baseRef,
          headSha: run.headSha,
          delta,
          useMismatches: uses.mismatches,
          ...(result.names === undefined
            ? {}
            : {
                names: {
                  head: result.names,
                  contractNames: [...contractNamesOf(base.exposes)],
                  precise: [...preciseNamesOf(base.exposes)],
                  anchors: [...anchorNamesOf(run.repo, base.exposes)],
                  isTest: (path: string) => classify(run.repo, path) !== 'production',
                },
              }),
          ...judged,
          ...(checked !== undefined && { typeChecks: checked.summary }),
        };
      } finally {
        await checkout.dispose();
      }
    },
  };
}

/**
 * A checkout of another repo at the commit of the brain version `pins` holds for it, or nothing
 * when the repo, its version or its host is unknown. The caller disposes of it.
 */
function checkoutPinned(
  store: BrainStore,
  hosts: GitHosts,
  policy: UrlPolicy,
  clone: (options: CloneOptions) => Promise<Checkout>,
  pins: ReviewRunDoc['brainVersions'],
) {
  return async (repoId: string): Promise<Checkout | undefined> => {
    const pin = pins?.find((v) => v.repoId === repoId);
    if (pin === undefined) return undefined;
    const header = await store.versionHeader(repoId, pin.version);
    const repo = await store.getRepo(repoId);
    const host = repo === undefined ? undefined : hosts.get(repo.host);
    if (header === undefined || repo === undefined || host === undefined) return undefined;
    const access = await host.cloneAccess({
      repoId: repo.repoId,
      gitUrl: repo.gitUrl,
      trackedBranch: repo.trackedBranch,
    });
    return clone({
      url: access.url,
      ref: header.commitSha,
      policy,
      ...(access.credentials !== undefined && { credentials: access.credentials }),
    });
  };
}

/** Every tracked repo's exposes at its current version: what a use can link to. */
async function providersOf(store: BrainStore) {
  return (await store.currentSections(['exposes'])).map(({ header, content }) => ({
    repoId: header.repoId,
    exposes: content.exposes,
    identity: header.identity,
  }));
}

/**
 * The version each package will have after the PR, for every contract id of that package, those
 * the PR removes included (so they come from the base). A package whose version is unknown is left out.
 */
function packageVersions(base: readonly Exposed[], head: readonly Exposed[]): Map<string, string> {
  const versions = new Map<string, string>();
  for (const c of head) {
    const sig = c.signature;
    const version =
      c.kind === 'package' && typeof sig === 'object' && sig !== null
        ? (sig as { version?: unknown }).version
        : undefined;
    if (typeof version === 'string') versions.set(c.packagePath, version);
  }
  const out = new Map<string, string>();
  for (const c of [...base, ...head]) {
    const version = versions.get(c.packagePath);
    if (version !== undefined) out.set(c.contractId, version);
  }
  return out;
}

interface Exposed {
  contractId: string;
  kind: string;
  packagePath: string;
  signature?: unknown;
}
