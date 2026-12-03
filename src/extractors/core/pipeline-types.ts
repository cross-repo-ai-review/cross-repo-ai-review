import type { ConsumedContract, ExposedContract } from '../contracts/contract.js';
import type { FileClassCounts } from '../contracts/file-class.js';
import type { ScanCoverage, ScanProblem } from '../contracts/problems.js';
import type { StackProfile } from '../contracts/profile.js';
import type { RepoFiles } from '../contracts/repo-files.js';
import type { PackRegistry } from './registry.js';

/** Limits per extractor and package; going over gives flagged partial results, not a failed scan. */
export interface Budget {
  timeMs: number;
  maxFiles: number;
  maxContracts: number;
}

export const DEFAULT_BUDGET: Readonly<Budget> = {
  timeMs: 60_000,
  maxFiles: 50_000,
  maxContracts: 100_000,
};

export type RunStatus = 'ok' | 'partial' | 'failed' | 'timeout';

export interface ExtractorRunMetrics {
  pack: string;
  extractor: string;
  version: string;
  packagePath: string;
  status: RunStatus;
  durationMs: number;
  files: number;
  exposes: number;
  consumes: number;
  problems: number;
  confidence: { high: number; possible: number };
}

export interface StoredExposedContract extends ExposedContract {
  contractId: string;
  signatureHash: string;
  packagePath: string;
  /** `name@version` of the extractor, for like-for-like diffs across upgrades. */
  producedBy: string;
}

export interface StoredConsumedContract extends ConsumedContract {
  packagePath: string;
  producedBy: string;
}

import type { RepoIdentity } from '../contracts/identity.js';
import type { NameIndex } from './names.js';

export interface PipelineResult {
  schemaVersion: number;
  exposes: StoredExposedContract[];
  consumes: StoredConsumedContract[];
  problems: ScanProblem[];
  runs: ExtractorRunMetrics[];
  extractorVersions: Record<string, string>;
  parserVersions: Record<string, string>;
  /** Every file of the repo by class, from the packs' rules (architecture: Stack detection). */
  fileClasses: FileClassCounts;
  /** Directories the repo's config names for end-to-end tests; files under them count as `e2e`. */
  e2eDirs: string[];
  scanCoverage: ScanCoverage;
  /** How the repo says others reach it; read by the scan from its config file, not by the pipeline. */
  identity?: RepoIdentity;
  /** The names its text files use, for the name search; set by the scan, not the pipeline. */
  names?: NameIndex;
}

export interface PipelineInput {
  repoId: string;
  repo: RepoFiles;
  profile: StackProfile;
  registry: PackRegistry;
  budget?: Partial<Budget>;
  /** Each extractor's block of the repo's config file (`extractors.<name>`), by extractor name. */
  extractorOptions?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** Clock for durations; injectable for tests. */
  now?: () => number;
}
