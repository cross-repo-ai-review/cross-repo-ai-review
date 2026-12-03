import type { FileClassCounts } from '../extractors/contracts/file-class.js';
import type { ScanCoverage } from '../extractors/contracts/problems.js';
import { compareText } from '../lib/hash.js';
import type { LinkReport } from './documents.js';

/** A Module Federation remote that tracked repos load but no tracked repo provides. */
export interface UnresolvedRemote {
  container: string;
  declaredBy: string[];
}

/**
 * What an answer could and could not see. The hub only knows the repos it tracks, so an empty
 * or short answer is only as complete as this says.
 */
export interface Coverage {
  /** Every tracked repo with a stored brain version, sorted. */
  trackedRepos: string[];
  /** Tracked repos the reverse index links to this provider, sorted. */
  consumerRepos: string[];
  /** Remotes that tracked repos declare but no tracked repo provides, sorted. */
  unresolvedRemotes: UnresolvedRemote[];
  /**
   * Files by class, summed over the tracked repos whose stored version recorded it. Tests,
   * stories and end-to-end suites are tagged, not dropped, so this says how much of what was
   * scanned does not ship. Absent when no tracked version recorded it.
   */
  fileClasses?: FileClassCounts;
  /**
   * How much of the code the tracked scans read. Absent when no tracked version recorded it and
   * no tracked repo has an unsupported part. A quiet answer from a half-read repo is not the
   * same as one from a fully read repo.
   */
  scan?: ScanCoverageSummary;
}

/** A tracked repo whose scan did not read everything it could have (architecture: Coverage). */
export interface PartialRepo {
  repoId: string;
  /** Code files its scan was given, when it recorded that. */
  files?: number;
  /** Of those, the ones with a problem or that an extractor did not reach. */
  notFullyRead: number;
  /** Parts of its stack that were detected but have no extractor (`deployment-config`). */
  unsupported: string[];
}

export interface ScanCoverageSummary {
  /** Code files given to extractors, over the tracked repos that recorded it. */
  files: number;
  notFullyRead: number;
  /** Repos with unread files or unsupported parts, sorted. */
  partialRepos: PartialRepo[];
}

export const WARNING_CODES = [
  'NO_CONSUMERS_TRACKED',
  'UNRESOLVED_REMOTES',
  'PARTIAL_SCAN',
] as const;
export type WarningCode = (typeof WARNING_CODES)[number];

/** Never a verdict: it says the answer may be incomplete, whatever the verdict is. */
export interface CoverageWarning {
  code: WarningCode;
  message: string;
}

export interface CoverageReport {
  coverage: Coverage;
  warnings: CoverageWarning[];
}

const LISTED = 8;

/**
 * What coverage reads from a tracked repo's current version: its header, never its entries, so
 * the cost of an answer does not grow with the size of the brains.
 */
export interface CoverageVersion {
  repoId: string;
  fileClasses?: FileClassCounts | undefined;
  scanCoverage?: ScanCoverage | undefined;
  stack?: { unsupported: readonly string[] } | undefined;
}

/** The part of the index state's link reports that coverage reads, by repo id. */
export type CoverageReports = Readonly<Record<string, Pick<LinkReport, 'unresolvedRemotes'>>>;

/**
 * Coverage for an answer about one provider (architecture: Edge cases, "Repos you have not
 * added"). `consumerRepos` and the unresolved remotes come from the reverse index and its link
 * reports, the same source as the answer, so the two always agree; a repo whose report is not
 * there yet (the index has not caught up with its scan) has none to report. Pure.
 */
export function assessCoverage(
  versions: readonly CoverageVersion[],
  provider: string,
  consumerRepos: readonly string[],
  reports: CoverageReports,
): CoverageReport {
  const trackedRepos = versions.map((v) => v.repoId).sort(compareText);
  const consumers = [...new Set(consumerRepos)].sort(compareText);
  const unresolvedRemotes = unresolved(trackedRepos, reports);
  const warnings: CoverageWarning[] = [];

  if (consumers.length === 0) {
    const others = trackedRepos.filter((r) => r !== provider);
    warnings.push({
      code: 'NO_CONSUMERS_TRACKED',
      message:
        others.length === 0
          ? `Only ${provider} is tracked, so no consumer could be checked. An empty result does not mean the change is safe.`
          : `None of the ${others.length} other tracked ${plural(others.length, 'repo')} (${list(others)}) uses anything from ${provider}. Consumers in repos that are not tracked cannot be checked, so an empty result does not mean the change is safe.`,
    });
  }
  if (unresolvedRemotes.length > 0) {
    const what = unresolvedRemotes
      .map((r) => `${r.container} (declared by ${list(r.declaredBy)})`)
      .slice(0, LISTED)
      .join(', ');
    warnings.push({
      code: 'UNRESOLVED_REMOTES',
      message: `Tracked repos load ${unresolvedRemotes.length} ${plural(unresolvedRemotes.length, 'remote')} that no tracked repo provides: ${what}. They may be repos that are not tracked yet; anything they use from other repos cannot be checked.`,
    });
  }
  const fileClasses = sumFileClasses(versions);
  const scan = summariseScans(versions);
  if (scan !== undefined && scan.partialRepos.length > 0) warnings.push(partialScanWarning(scan));
  return {
    coverage: {
      trackedRepos,
      consumerRepos: consumers,
      unresolvedRemotes,
      ...(fileClasses === undefined ? {} : { fileClasses }),
      ...(scan === undefined ? {} : { scan }),
    },
    warnings,
  };
}

function summariseScans(versions: readonly CoverageVersion[]): ScanCoverageSummary | undefined {
  const recorded = versions.flatMap((v) => (v.scanCoverage === undefined ? [] : [v.scanCoverage]));
  const partialRepos = versions
    .map((v): PartialRepo => {
      const unsupported = [...new Set(v.stack?.unsupported ?? [])].sort(compareText);
      return {
        repoId: v.repoId,
        ...(v.scanCoverage === undefined ? {} : { files: v.scanCoverage.files }),
        notFullyRead: v.scanCoverage?.notFullyRead ?? 0,
        unsupported,
      };
    })
    .filter((r) => r.notFullyRead > 0 || r.unsupported.length > 0)
    .sort((a, b) => compareText(a.repoId, b.repoId));
  if (recorded.length === 0 && partialRepos.length === 0) return undefined;
  return {
    files: recorded.reduce((n, s) => n + s.files, 0),
    notFullyRead: recorded.reduce((n, s) => n + s.notFullyRead, 0),
    partialRepos,
  };
}

function partialScanWarning(scan: ScanCoverageSummary): CoverageWarning {
  const unread = scan.partialRepos.filter((r) => r.notFullyRead > 0);
  const unsupported = scan.partialRepos.filter((r) => r.unsupported.length > 0);
  const parts: string[] = [];
  if (unread.length > 0) {
    const n = unread.reduce((sum, r) => sum + r.notFullyRead, 0);
    parts.push(
      `${n} ${plural(n, 'file')} in ${list(unread.map((r) => r.repoId))} could not be fully read`,
    );
  }
  if (unsupported.length > 0) {
    parts.push(
      `${list(unsupported.map((r) => `${r.repoId} (${r.unsupported.join(', ')})`))} ${unsupported.length === 1 ? 'has' : 'have'} parts of the stack that are not scanned`,
    );
  }
  return {
    code: 'PARTIAL_SCAN',
    message: `${parts.join(', and ')}. What those repos use or provide may be missing from this answer.`,
  };
}

function sumFileClasses(
  versions: readonly { fileClasses?: FileClassCounts | undefined }[],
): FileClassCounts | undefined {
  const known = versions.flatMap((v) => (v.fileClasses === undefined ? [] : [v.fileClasses]));
  if (known.length === 0) return undefined;
  return {
    production: known.reduce((n, c) => n + c.production, 0),
    test: known.reduce((n, c) => n + c.test, 0),
    story: known.reduce((n, c) => n + c.story, 0),
    e2e: known.reduce((n, c) => n + c.e2e, 0),
  };
}

/**
 * Declared remotes (`federation-module` with name `*`) that the linker left `external`, read
 * from the link reports of the tracked repos, by container.
 */
function unresolved(tracked: readonly string[], reports: CoverageReports): UnresolvedRemote[] {
  const byContainer = new Map<string, Set<string>>();
  for (const repoId of tracked) {
    for (const container of reports[repoId]?.unresolvedRemotes ?? []) {
      const set = byContainer.get(container) ?? new Set<string>();
      set.add(repoId);
      byContainer.set(container, set);
    }
  }
  return [...byContainer]
    .map(([container, repos]) => ({ container, declaredBy: [...repos].sort(compareText) }))
    .sort((a, b) => compareText(a.container, b.container));
}

function list(items: readonly string[]): string {
  const shown = items.slice(0, LISTED).join(', ');
  return items.length > LISTED ? `${shown} and ${items.length - LISTED} more` : shown;
}

function plural(n: number, word: string): string {
  return n === 1 ? word : `${word}s`;
}
