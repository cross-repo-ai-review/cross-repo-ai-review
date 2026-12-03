import semver from 'semver';
import type { Confidence } from './contract.js';
import type { PackageProfile } from './profile.js';
import type { VersionSupport } from './sdk.js';

/** The dialect to read with, and how sure the choice is. */
export interface DialectChoice {
  dialect: string;
  confidence: Confidence;
  /** Coverage note when the version is outside every supported range, e.g. "react 20: untested version". */
  note?: string;
}

/**
 * The lowest version a package's declared framework version allows: `react@^18.3.1` → 18.3.1,
 * `react@18.3.1` → 18.3.1, `react@latest` → undefined. Resolved lockfile versions are exact.
 */
export function frameworkVersion(pkg: PackageProfile, framework: string): string | undefined {
  const entry = pkg.frameworks.find((f) => f.startsWith(`${framework}@`));
  if (entry === undefined) return undefined;
  const declared = entry.slice(framework.length + 1);
  const exact = semver.valid(declared);
  if (exact !== null) return exact;
  try {
    return semver.minVersion(declared)?.version ?? semver.coerce(declared)?.version;
  } catch {
    // Not a range (`latest`, `workspace:*`, a git URL): the version is unknown, not an error.
    return semver.coerce(declared)?.version;
  }
}

/**
 * Chooses the dialect for a framework version from an extractor's `supports` list
 * (architecture: Framework versions: dialects). Ranges end at the newest tested major, so a
 * new major is reported until a dialect is confirmed for it. A version newer than every range gets the
 * newest dialect, an older one the oldest, both at `possible` confidence with a note.
 * `undefined` version (none declared) gives `undefined`: the file's syntax must decide.
 */
export function dialectForVersion(
  supports: readonly VersionSupport[],
  framework: string,
  version: string | undefined,
): DialectChoice | undefined {
  const ranges = supports.filter((s) => s.framework === framework);
  if (version === undefined || ranges.length === 0) return undefined;
  // A prerelease behaves like its release (19.0.0-rc.1 is React 19), though semver sorts it before.
  const release = semver.coerce(version)?.version ?? version;
  const match = ranges.find((s) => semver.satisfies(release, s.range));
  if (match !== undefined) return { dialect: match.dialect, confidence: 'high' };
  const major = semver.major(release);
  const newest = ranges[ranges.length - 1];
  const oldest = ranges[0];
  if (newest !== undefined && ranges.every((s) => semver.gtr(release, s.range))) {
    return {
      dialect: newest.dialect,
      confidence: 'possible',
      note: `${framework} ${major}: untested version`,
    };
  }
  if (oldest !== undefined) {
    return {
      dialect: oldest.dialect,
      confidence: 'possible',
      note: `${framework} ${major}: older than supported`,
    };
  }
  return undefined;
}

/**
 * Per file, syntax wins over the version hint: the dialect whose markers appear in the file,
 * else the version's choice, else the fallback (architecture: "Syntax decides per file").
 */
export function dialectForFile(
  fromSyntax: string | undefined,
  fromVersion: DialectChoice | undefined,
  fallback: string,
): DialectChoice {
  if (fromSyntax !== undefined) {
    return fromVersion?.dialect === fromSyntax
      ? fromVersion
      : { dialect: fromSyntax, confidence: 'high' };
  }
  return (
    fromVersion ?? { dialect: fallback, confidence: 'possible', note: 'framework version unknown' }
  );
}
