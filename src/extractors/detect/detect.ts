import {
  uniqueLabels,
  type DetectionContext,
  type PackageAnalysis,
  type RepoPackage,
} from '../contracts/detection.js';
import { ManifestReader } from '../contracts/manifest-reader.js';
import {
  orderExtractorNames,
  type DetectionResult,
  type ExtractorName,
  type PackageProfile,
} from '../contracts/profile.js';
import type { RepoFiles } from '../contracts/repo-files.js';
import type { LanguagePack } from '../contracts/sdk.js';
import { sharedRegistry } from '../core/packs.js';
import type { PackRegistry } from '../core/registry.js';
import { openRepo } from '../core/repo-files.js';
import { findPackages } from './packages.js';
import { recordUnsupported } from './unsupported.js';

export interface DetectOptions {
  /** Extractors that are implemented and may run; anything else is reported as unsupported. */
  availableExtractors: ReadonlySet<ExtractorName>;
  /** The language packs to detect with; defaults to every built-in pack. */
  registry?: PackRegistry;
}

/**
 * Works out what a checked-out repo is built with, without running any of its code.
 * The engine knows no language: every rule comes from the registered packs.
 * See docs/architecture/stack-detection-and-extractors.md and docs/architecture/extensibility-and-versioning.md ("Language packs").
 */
export async function detectStack(root: string, options: DetectOptions): Promise<DetectionResult> {
  return detectRepoStack(await openRepo(root), options);
}

export async function detectRepoStack(
  repo: RepoFiles,
  options: DetectOptions,
): Promise<DetectionResult> {
  const registry = options.registry ?? sharedRegistry();
  const reader = new ManifestReader(repo);
  const ctx: DetectionContext = { files: repo.files, reader };

  const packageDirs: string[] = [];
  for (const pack of registry.packs())
    packageDirs.push(...((await pack.detection.packageDirs?.(ctx)) ?? []));

  const unsupported = new Set<string>();
  const packages: PackageProfile[] = [];
  for (const pkg of findPackages([...repo.files], packageDirs)) {
    packages.push(
      await profilePackage(pkg, ctx, registry, options.availableExtractors, unsupported),
    );
  }
  return { profile: { packages, unsupported: [...unsupported].sort() }, problems: reader.problems };
}

/** Asks every pack about one package, in registration order, and merges the answers. */
async function profilePackage(
  pkg: RepoPackage,
  ctx: DetectionContext,
  registry: PackRegistry,
  available: ReadonlySet<ExtractorName>,
  unsupported: Set<string>,
): Promise<PackageProfile> {
  const answers: [LanguagePack, PackageAnalysis][] = [];
  for (const pack of registry.packs()) {
    const analysis = await pack.detection.analyse(pkg, ctx);
    if (analysis !== undefined) answers.push([pack, analysis]);
  }
  const analyses = answers.map(([, a]) => a);
  const detections = analyses.flatMap((a) => a.detections);
  const applicable = new Set(analyses.flatMap((a) => a.applicable));
  const first = (key: 'bundler' | 'federation' | 'packageManager') =>
    analyses.map((a) => a[key]).find((v) => v !== undefined);

  recordUnsupported(
    {
      detections,
      packLanguages: answers.map(([pack, a]) => ({
        languages: a.languages,
        languageExtractor: pack.detection.languageExtractor,
      })),
      files: pkg.files,
      available,
      claims: (extension) => registry.claims(extension),
    },
    unsupported,
  );

  const bundler = first('bundler');
  const federation = first('federation');
  const packageManager = first('packageManager');
  return {
    path: pkg.dir,
    languages: sortedUnion(analyses.map((a) => a.languages)),
    runtimes: sortedUnion(analyses.map((a) => a.runtimes)),
    frameworks: uniqueLabels(detections.filter((d) => d.kind === 'framework')),
    ...(bundler === undefined ? {} : { bundler }),
    ...(federation === undefined ? {} : { federation }),
    ...(packageManager === undefined ? {} : { packageManager }),
    extractors: orderExtractorNames([...applicable].filter((e) => available.has(e))),
  };
}

function sortedUnion(lists: readonly (readonly string[])[]): string[] {
  return [...new Set(lists.flat())].sort();
}
