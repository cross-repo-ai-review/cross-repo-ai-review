import path from 'node:path';
import { CONTRACT_SCHEMA_VERSION } from '../contracts/contract.js';
import { countFileClasses } from '../contracts/file-class.js';
import { PAYLOAD_ONLY_DIALECT } from '../contracts/events.js';
import type { ScanProblem } from '../contracts/problems.js';
import type { PackageProfile } from '../contracts/profile.js';
import type { RepoFiles } from '../contracts/repo-files.js';
import type { ExtractorManifest, LanguagePack } from '../contracts/sdk.js';
import { findPackages } from '../detect/packages.js';
import { compareText, sha256Of } from '../../lib/hash.js';
import {
  DEFAULT_BUDGET,
  type Budget,
  type PipelineInput,
  type PipelineResult,
  type StoredConsumedContract,
  type StoredExposedContract,
} from './pipeline-types.js';
import { runOne } from './run-extractor.js';

export * from './pipeline-types.js';

type Session = { ok: true; value: unknown } | { ok: false };

/**
 * Runs every applicable extractor of every registered pack over a detected repo, each within
 * its budget. A failing, hanging or misbehaving extractor is recorded as a problem and the
 * others still run (architecture: Conformance and production standards).
 */
export async function runExtractors(input: PipelineInput): Promise<PipelineResult> {
  const budget: Budget = { ...DEFAULT_BUDGET, ...input.budget };
  const now = input.now ?? (() => performance.now());
  const owned = new Map(
    findPackages(
      [...input.repo.files],
      input.profile.packages.map((p) => p.path).filter((p) => p !== '.'),
    ).map((p) => [p.dir, p.files]),
  );
  const sessions = new Map<string, Promise<Session>>();
  const { dirs: e2eDirs, problems: e2eProblems } = await input.registry.e2eDirs(input.repo);
  const result: PipelineResult = {
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    exposes: [],
    consumes: [],
    problems: [...e2eProblems],
    runs: [],
    extractorVersions: {},
    parserVersions: {},
    fileClasses: countFileClasses(input.repo.files, input.registry.fileClassRules(), e2eDirs),
    e2eDirs,
    scanCoverage: { files: 0, notFullyRead: 0 },
  };
  const coverage = { files: new Set<string>(), unread: new Set<string>() };

  for (const pkg of input.profile.packages) {
    for (const pack of input.registry.packs()) {
      for (const extractor of pack.extractors) {
        if (!pkg.extractors.includes(extractor.name) || !applies(extractor, pkg, result.problems))
          continue;
        const session = await sessionFor(pack, input.repo, sessions, result.problems);
        if (!session.ok) continue;
        const files = claimedFiles(pack, owned.get(pkg.path) ?? []);
        await runOne({
          input,
          budget,
          now,
          pack,
          extractor,
          pkg,
          files,
          session: session.value,
          result,
          coverage,
        });
      }
    }
  }
  // Two extractors can report the same problem for a file they both read (a component's syntax error).
  const seen = new Set<string>();
  result.problems = result.problems.filter((p) => {
    const key = `${p.path}\u0000${p.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  result.scanCoverage = {
    files: coverage.files.size,
    // Only files that were handed over count; a problem against a package path is not a file.
    notFullyRead: [...coverage.unread].filter((f) => coverage.files.has(f)).length,
  };
  const merged = mergeEvents(result.exposes);
  result.exposes = merged.exposes;
  result.problems.push(...merged.problems);
  result.exposes.sort(compareExposed);
  result.consumes.sort(compareConsumed);
  return result;
}

function applies(
  extractor: ExtractorManifest,
  pkg: PackageProfile,
  problems: ScanProblem[],
): boolean {
  try {
    return extractor.detect(pkg);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    problems.push({
      path: pkg.path,
      message: `${extractor.name}@${extractor.version} detect failed: ${message}`,
    });
    return false;
  }
}

async function sessionFor(
  pack: LanguagePack,
  repo: RepoFiles,
  sessions: Map<string, Promise<Session>>,
  problems: ScanProblem[],
): Promise<Session> {
  let pending = sessions.get(pack.id);
  if (pending === undefined) {
    pending = Promise.resolve()
      .then(() => pack.createSession?.(repo))
      .then(
        (value): Session => ({ ok: true, value }),
        (err: unknown): Session => {
          const message = err instanceof Error ? err.message : String(err);
          problems.push({
            path: '.',
            message: `pack ${pack.id}@${pack.version} could not start: ${message}`,
          });
          return { ok: false };
        },
      );
    sessions.set(pack.id, pending);
  }
  return pending;
}

/** The package's files whose extension the pack claims; a pack claiming none sees all files. */
function claimedFiles(pack: LanguagePack, files: readonly string[]): string[] {
  if (pack.extensions.length === 0) return [...files];
  return files.filter((f) => pack.extensions.includes(path.posix.extname(f)));
}

function compareExposed(a: StoredExposedContract, b: StoredExposedContract): number {
  return (
    compareText(a.contractId, b.contractId) ||
    compareText(a.producedBy, b.producedBy) ||
    compareText(a.location.path, b.location.path) ||
    a.location.line - b.location.line
  );
}

function compareConsumed(a: StoredConsumedContract, b: StoredConsumedContract): number {
  const [ua, ub] = [a.usages[0]?.location, b.usages[0]?.location];
  return (
    compareText(a.packagePath, b.packagePath) ||
    compareText(a.kind, b.kind) ||
    compareText(a.reference.specifier, b.reference.specifier) ||
    compareText(a.reference.name, b.reference.name) ||
    compareText(a.producedBy, b.producedBy) ||
    compareText(ua?.path ?? '', ub?.path ?? '') ||
    (ua?.line ?? 0) - (ub?.line ?? 0)
  );
}

/**
 * An event that is declared in an AsyncAPI file and also sent in code (or sent from two languages of
 * one repo) is one event, which the brain must hold once: the fields of its payload are the union of
 * what each says, and it is `high` when any of them is. The first by `compareExposed` supplies the
 * rest (its location and `producedBy`). An event that only lends its payload (a schema file attached
 * by its name, `PAYLOAD_ONLY_DIALECT`) never supplies the rest, and is dropped with a problem when
 * nothing else in the repo sends it.
 */
function mergeEvents(list: StoredExposedContract[]): {
  exposes: StoredExposedContract[];
  problems: ScanProblem[];
} {
  const problems: ScanProblem[] = [];
  const groups = new Map<string, StoredExposedContract[]>();
  const rest: StoredExposedContract[] = [];
  for (const c of list) {
    if (c.kind !== 'event') rest.push(c);
    else groups.set(c.contractId, [...(groups.get(c.contractId) ?? []), c]);
  }
  const lends = (c: StoredExposedContract) => c.dialect === PAYLOAD_ONLY_DIALECT;
  for (const group of groups.values()) {
    const [first, ...others] = group.sort(
      (a, b) => Number(lends(a)) - Number(lends(b)) || compareExposed(a, b),
    );
    if (first === undefined) continue;
    if (lends(first)) {
      for (const c of group)
        problems.push({
          path: c.location.path,
          message: `${c.location.path} is named for the event ${c.name}, which this repo does not send, so its fields are not used`,
        });
      continue;
    }
    if (others.length === 0) {
      rest.push(first);
      continue;
    }
    const fields = [
      ...new Set(
        group.flatMap((c) => {
          const payload = (c.signature as { payload?: { fields?: unknown } } | undefined)?.payload;
          return Array.isArray(payload?.fields) ? payload.fields.map(String) : [];
        }),
      ),
    ].sort();
    const base = (first.signature ?? {}) as Record<string, unknown>;
    const withoutPayload = Object.fromEntries(
      Object.entries(base).filter(([k]) => k !== 'payload'),
    );
    const signature = {
      ...withoutPayload,
      ...(fields.length === 0 ? {} : { payload: { fields } }),
    };
    rest.push({
      ...first,
      signature,
      signatureHash: sha256Of({ kind: first.kind, name: first.name, signature }),
      confidence: group.some((c) => c.confidence === 'high') ? 'high' : first.confidence,
    });
  }
  return { exposes: rest, problems };
}
