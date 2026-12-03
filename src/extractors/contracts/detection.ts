import type { ManifestReader } from './manifest-reader.js';
import { baseName } from './paths.js';
import type { ExtractorName, Language, Runtime } from './profile.js';

/** `signal` selects extractors without being reported as a framework (deployment files, specs). */
export type TechnologyKind = 'framework' | 'bundler' | 'federation' | 'signal';

/** Dependency name → declared version or range (`undefined` when none is given). */
export type Dependencies = Map<string, string | undefined>;

/** One technology found in a package, before it is turned into profile fields. */
export interface Detection {
  label: string;
  version: string | undefined;
  kind: TechnologyKind;
  /** Empty means detected but covered by no extractor (reported as unsupported). */
  extractors: readonly ExtractorName[];
  priority: number;
}

/** Turns a dependency into a detected technology. Data only, so a framework is a new row. */
export interface DependencyRule {
  /** Dependency names as the ecosystem writes them (normalised by the pack). */
  packages: readonly string[];
  /** Name reported in the profile; defaults to the matched package name. */
  label?: string;
  kind: TechnologyKind;
  extractors: readonly ExtractorName[];
  /** Higher wins when several bundlers match. */
  priority?: number;
}

/** A file-name signal: a match adds a technology even when no dependency names it. */
export interface FileRule {
  /** Matched against the file's base name. */
  pattern: RegExp;
  label: string;
  kind: TechnologyKind;
  extractors: readonly ExtractorName[];
}

export function rule(
  packages: string | readonly string[],
  extractors: readonly ExtractorName[],
  options: { kind?: TechnologyKind; label?: string; priority?: number } = {},
): DependencyRule {
  return {
    packages: typeof packages === 'string' ? [packages] : packages,
    kind: options.kind ?? 'framework',
    extractors,
    ...(options.label === undefined ? {} : { label: options.label }),
    ...(options.priority === undefined ? {} : { priority: options.priority }),
  };
}

export function matchDependencyRules(
  rules: readonly DependencyRule[],
  deps: Dependencies,
  versionOf: (name: string) => string | undefined,
): Detection[] {
  return rules.flatMap((r) =>
    r.packages
      .filter((name) => deps.has(name))
      .map((name) => ({
        label: r.label ?? name,
        version: versionOf(name),
        kind: r.kind,
        extractors: r.extractors,
        priority: r.priority ?? 0,
      })),
  );
}

export function matchFileRules(rules: readonly FileRule[], files: readonly string[]): Detection[] {
  const names = new Set(files.map(baseName));
  return rules
    .filter((r) => [...names].some((n) => r.pattern.test(n)))
    .map((r) => ({
      label: r.label,
      version: undefined,
      kind: r.kind,
      extractors: r.extractors,
      priority: 0,
    }));
}

export function formatLabel(d: Pick<Detection, 'label' | 'version'>): string {
  return d.version === undefined ? d.label : `${d.label}@${d.version}`;
}

/** One entry per label, keeping the versioned one when a file rule found the same framework. */
export function uniqueLabels(detections: readonly Detection[]): string[] {
  const byLabel = new Map<string, Detection>();
  for (const d of detections) {
    const existing = byLabel.get(d.label);
    if (existing?.version === undefined) {
      byLabel.set(d.label, existing === undefined || d.version !== undefined ? d : existing);
    }
  }
  return [...byLabel.values()].map(formatLabel).sort();
}

/** A directory of the repo and the files it owns (not those of a nested package). */
export interface RepoPackage {
  /** Relative to the repo root, '.' for the root package. */
  dir: string;
  files: string[];
}

export interface DetectionContext {
  files: ReadonlySet<string>;
  reader: ManifestReader;
}

/** What one pack found in one package; the core merges the answers of all packs. */
export interface PackageAnalysis {
  languages: Language[];
  detections: Detection[];
  /** Extractors that apply, whether or not they are available. */
  applicable: ExtractorName[];
  runtimes: Runtime[];
  packageManager?: string;
  bundler?: string;
  federation?: string;
}

/** A pack's part of stack detection (architecture: Stack detection, Language packs). */
export interface PackDetection {
  /** Directories, other than the root, that are packages in this ecosystem. */
  packageDirs?(ctx: DetectionContext): Promise<string[]>;
  /** `undefined` when the pack finds nothing of its own in the package. */
  analyse(pkg: RepoPackage, ctx: DetectionContext): Promise<PackageAnalysis | undefined>;
  /** Without this extractor, the pack's languages are not scanned at all. */
  languageExtractor?: ExtractorName;
}
