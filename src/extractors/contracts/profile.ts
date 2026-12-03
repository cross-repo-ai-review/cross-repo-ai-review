import type { ScanProblem } from './problems.js';

/**
 * Names are strings, not closed unions, so a new language pack can introduce its own
 * languages, runtimes and extractors without editing this file. The SDK validates their form.
 */
export type Language = string;
export type Runtime = string;
export type ExtractorName = string;

/** The architecture's extractor catalog. Its order is the order extractors are listed in. */
export const KNOWN_EXTRACTOR_NAMES = [
  'js-modules',
  'react',
  'vue',
  'angular',
  'svelte',
  'web-components',
  'module-federation',
  'micro-frontend-runtime',
  'browser-shared-state',
  'npm-package',
  'http-node',
  'http-python',
  'http-client',
  'openapi',
  'trpc',
  'graphql',
  'events',
  'db-schema',
  'env-config',
  'python-modules',
  'python-package',
] as const;

/** Catalog order first, then any names from newer packs alphabetically. */
export function orderExtractorNames(names: Iterable<ExtractorName>): ExtractorName[] {
  const rank = (name: string) => {
    const index = (KNOWN_EXTRACTOR_NAMES as readonly string[]).indexOf(name);
    return index === -1 ? KNOWN_EXTRACTOR_NAMES.length : index;
  };
  return [...new Set(names)].sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));
}

/** One package's profile; field names follow the architecture's `stack` example. */
export interface PackageProfile {
  /** Relative to the repo root, '.' for the root itself. */
  path: string;
  languages: Language[];
  runtimes: Runtime[];
  /** Detected libraries and frameworks as `name@version`, e.g. `react@18.3.1`. */
  frameworks: string[];
  bundler?: string;
  federation?: string;
  packageManager?: string;
  /** Extractors that apply to this package and are available to run. */
  extractors: ExtractorName[];
}

export interface StackProfile {
  packages: PackageProfile[];
  /** Detected technologies with no available extractor, e.g. `go` or `vue`. */
  unsupported: string[];
}

export type DetectionProblem = ScanProblem;

export interface DetectionResult {
  profile: StackProfile;
  /** Files that could not be read or parsed; detection continued without them. */
  problems: DetectionProblem[];
}
