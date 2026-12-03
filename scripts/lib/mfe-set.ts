import { execFile } from 'node:child_process';
import { buildNameIndex, type NameIndex } from '../../src/extractors/core/names.js';
import { classifyFile } from '../../src/extractors/contracts/file-class.js';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { BrainVersionDoc } from '../../src/brain/documents.js';
import { openRepo } from '../../src/extractors/core/repo-files.js';
import { defaultRegistry } from '../../src/extractors/core/packs.js';
import { runExtractors } from '../../src/extractors/core/pipeline.js';
import { detectRepoStack } from '../../src/extractors/detect/detect.js';
import { cloneRepo, type Checkout } from '../../src/git/clone.js';

// Shared by the evaluations of the test sets: an answer
// key written without the scanner, and cloning and scanning its repos at the commits the key
// pins. A scenario is a commit of the provider, or a patch applied to the provider at its pinned
// commit when the repos are not ours to branch.

export const KEY_FILE = 'test/eval/mfe/answer-key.json';
const git = promisify(execFile);

const site = z.object({ consumer: z.string(), file: z.string(), line: z.number().int() });
const scenarioSchema = z
  .object({
    name: z.string(),
    repo: z.string(),
    /** The provider at this commit is the change. */
    commit: z.string().optional(),
    /** Or: a patch file (relative to the key) applied to the provider at its pinned `main`. */
    patch: z.string().optional(),
    expect: z.enum(['breaks', 'at-risk', 'safe']),
    sites: z.array(site),
  })
  .refine((s) => (s.commit === undefined) !== (s.patch === undefined), {
    message: 'a scenario gives either a commit or a patch',
  });

export const keySchema = z.object({
  /** What the report calls the set. */
  title: z.string().optional(),
  /**
   * What the set must reach to pass. The Module Federation set uses the defaults (the M1 go / no-go
   * numbers); a set still being brought up sets its measured level here, so a regression fails
   * and an improvement is a reason to raise it. `knownFailingScenarios` may fail without failing
   * the run, and say when they start to pass.
   */
  thresholds: z
    .object({
      minRecall: z.number().min(0).max(1),
      maxFalsePositives: z.number().int().min(0),
      knownFailingScenarios: z.array(z.string()).default([]),
    })
    .optional(),
  /**
   * Where each repo comes from: a git `url` pinned to the full commit `main`, or a `dir` of the
   * set itself (relative to the key) for repos written for the evaluation and kept with the code.
   */
  repos: z.record(
    z.string(),
    z.union([z.object({ url: z.string(), main: z.string() }), z.object({ dir: z.string() })]),
  ),
  importLines: z.record(
    z.string(),
    z.record(z.string(), z.array(z.tuple([z.number(), z.number()]))),
  ),
  usages: z.array(site.extend({ provider: z.string(), module: z.string(), export: z.string() })),
  scenarios: z.array(scenarioSchema),
});
export type Key = z.infer<typeof keySchema>;
export type Site = z.infer<typeof site>;

/** The commit a repo is scanned at: the pinned one, or `local` for a directory kept with the set. */
export const pinOf = (repo: Key['repos'][string]): string => ('main' in repo ? repo.main : 'local');

export async function readKey(file: string = KEY_FILE): Promise<Key> {
  return keySchema.parse(JSON.parse(await readFile(file, 'utf8')));
}

/** Scans a checked-out directory as `repoId` at `commit`, shaped like a stored brain version. */
/** The name index and the folder of each scan, by `repoId\0commit` as `scanDir` was given them. */
export const scannedNames = new Map<string, NameIndex>();
export const scannedDirs = new Map<string, string>();

export async function scanDir(
  repoId: string,
  dir: string,
  commit: string,
): Promise<BrainVersionDoc> {
  const repo = await openRepo(dir);
  const registry = defaultRegistry();
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: registry.availableExtractors(),
    registry,
  });
  const result = await runExtractors({ repoId, repo, profile, registry });
  // The names of its files, for the name search's check (`eval-set --name-search`).
  const rules = registry.fileClassRules();
  scannedNames.set(
    `${repoId}\u0000${commit}`,
    await buildNameIndex(repo, (p) => classifyFile(p, rules, result.e2eDirs)),
  );
  scannedDirs.set(`${repoId}\u0000${commit}`, dir);
  return {
    schemaVersion: 1,
    repoId,
    version: 1,
    commitSha: commit,
    stack: profile,
    exposes: result.exposes,
    consumes: result.consumes,
    problems: result.problems,
    extractorVersions: result.extractorVersions,
    parserVersions: result.parserVersions,
    fileClasses: result.fileClasses,
    scanCoverage: result.scanCoverage,
    contentHash: '',
    scannedAt: new Date(0),
  };
}

/** Shallow-clones the key's repos at exactly the commits it pins, and deletes them when done. */
export class PinnedScans {
  private readonly checkouts: Checkout[] = [];

  /** `keyDir` is where the key is, for the patch files its scenarios name. */
  constructor(
    private readonly key: Key,
    private readonly keyDir: string = path.dirname(KEY_FILE),
  ) {}

  async scanAt(id: string, commit: string): Promise<BrainVersionDoc> {
    const checkout = await this.checkout(id, commit);
    return scanDir(id, checkout.dir, commit);
  }

  /** The repo at `commit` with a scenario's patch applied, scanned as the provider after the change. */
  async scanPatched(id: string, commit: string, patch: string): Promise<BrainVersionDoc> {
    const checkout = await this.checkout(id, commit);
    // `git apply` fails, and so does the evaluation, if the patch no longer fits the pinned commit.
    await git('git', [
      '-C',
      checkout.dir,
      'apply',
      '--whitespace=nowarn',
      path.resolve(this.keyDir, patch),
    ]);
    return scanDir(id, checkout.dir, `${commit}+${patch}`);
  }

  /** A clone at the pinned commit, or a copy of the set's own directory, so a patch never changes it. */
  private async checkout(id: string, commit: string): Promise<Checkout> {
    const repo = this.key.repos[id];
    if (repo === undefined) throw new Error(`answer key names an unknown repo ${id}`);
    let checkout: Checkout;
    if ('dir' in repo) {
      const dir = await mkdtemp(path.join(os.tmpdir(), 'eval-set-'));
      await cp(path.resolve(this.keyDir, repo.dir), dir, { recursive: true });
      checkout = {
        url: repo.dir,
        dir,
        sha: commit,
        dispose: () => rm(dir, { recursive: true, force: true }),
      };
    } else {
      checkout = await cloneRepo({ url: repo.url, ref: commit });
    }
    this.checkouts.push(checkout);
    return checkout;
  }

  async dispose(): Promise<void> {
    await Promise.all(this.checkouts.map((c) => c.dispose()));
  }
}
