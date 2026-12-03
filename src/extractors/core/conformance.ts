import path from 'node:path';
import type { ExtractorManifest, LanguagePack } from '../contracts/sdk.js';
import { detectRepoStack } from '../detect/detect.js';
import { canonicalJson } from '../../lib/hash.js';
import { memoryRepo } from './memory-repo.js';
import { runExtractors, type Budget, type PipelineResult } from './pipeline.js';
import { PackRegistry } from './registry.js';

/** One fixture repo for an extractor, held in memory. */
export interface ConformanceCase {
  name: string;
  /** The dialect this fixture exercises; every dialect in `supports` needs one. */
  dialect: string;
  files: ReadonlyMap<string, string>;
  /** Golden output (`exposes` and `consumes` as the pipeline stores them), if recorded. */
  expected?: { exposes: unknown[]; consumes: unknown[] };
}

/** Kept small so the kit stays fast; each variant is a full extractor run. */
const MAX_FUZZED_FILES = 20;
const REPO_ID = 'conformance';

/**
 * The conformance kit every extractor must pass in CI (architecture: Conformance and
 * production standards). Returns human-readable failures; an empty list means it conforms.
 * Containment (no file system, network or processes) is enforced by lint, not here.
 */
export async function checkConformance(params: {
  pack: LanguagePack;
  extractor: ExtractorManifest;
  cases: readonly ConformanceCase[];
  budget?: Partial<Budget>;
}): Promise<string[]> {
  const { pack, extractor, cases } = params;
  const failures: string[] = [];
  const registry = new PackRegistry().register(pack);

  const covered = new Set(cases.map((c) => c.dialect));
  const missing = [...new Set(extractor.supports.map((s) => s.dialect))].filter(
    (d) => !covered.has(d),
  );
  if (cases.length === 0) failures.push(`${extractor.name}: no fixture cases`);
  if (missing.length > 0)
    failures.push(`${extractor.name}: no fixture for dialects ${missing.join(', ')}`);

  for (const testCase of cases) {
    const where = `${extractor.name} / ${testCase.name}`;
    const run = (files: ReadonlyMap<string, string>, order?: readonly string[]) =>
      runOnce(registry, extractor, files, order, params.budget);

    const first = await run(testCase.files);
    const own = first.runs.filter((r) => r.extractor === extractor.name);
    if (own.length === 0)
      failures.push(`${where}: the extractor did not run (not detected for this fixture)`);
    for (const r of own) {
      if (r.status !== 'ok')
        failures.push(
          `${where}: status ${r.status} (${first.problems.map((p) => p.message).join('; ')})`,
        );
    }

    // Deterministic: the same files give identical output, also when listed in reverse order.
    const again = await run(testCase.files);
    const reversed = await run(testCase.files, [...testCase.files.keys()].sort().reverse());
    if (fingerprint(again) !== fingerprint(first))
      failures.push(`${where}: output differs between two identical runs`);
    if (fingerprint(reversed) !== fingerprint(first))
      failures.push(`${where}: output depends on file order`);

    if (testCase.expected !== undefined) {
      const actual = canonicalJson({ exposes: first.exposes, consumes: first.consumes });
      if (actual !== canonicalJson(testCase.expected))
        failures.push(`${where}: output differs from the golden expected output`);
    }

    // Robust: malformed input yields recorded problems, never a failed or timed-out run.
    for (const [file, variant, files] of corruptedVariants(pack, testCase.files)) {
      const result = await run(files);
      for (const r of result.runs.filter((x) => x.extractor === extractor.name)) {
        if (r.status === 'failed' || r.status === 'timeout') {
          failures.push(`${where}: ${r.status} on ${variant} ${file}`);
        }
      }
    }
  }
  return failures;
}

async function runOnce(
  registry: PackRegistry,
  extractor: ExtractorManifest,
  files: ReadonlyMap<string, string>,
  order: readonly string[] | undefined,
  budget: Partial<Budget> | undefined,
): Promise<PipelineResult> {
  const repo = memoryRepo(files, order);
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: new Set([extractor.name]),
    registry,
  });
  return runExtractors({
    repoId: REPO_ID,
    repo,
    profile,
    registry,
    ...(budget === undefined ? {} : { budget }),
  });
}

/** What must not change between runs: contracts and problems, not timings. */
function fingerprint(result: PipelineResult): string {
  const problems = result.problems.map((p) => `${p.path}\u0000${p.message}`).sort();
  return canonicalJson({ exposes: result.exposes, consumes: result.consumes, problems });
}

/** Truncated, emptied and garbage versions of the pack's own files in a fixture. */
function corruptedVariants(
  pack: LanguagePack,
  files: ReadonlyMap<string, string>,
): [string, string, ReadonlyMap<string, string>][] {
  const targets = [...files.keys()]
    .filter((f) => pack.extensions.length === 0 || pack.extensions.includes(path.posix.extname(f)))
    .sort()
    .slice(0, MAX_FUZZED_FILES);
  const variants: [string, string, ReadonlyMap<string, string>][] = [];
  for (const file of targets) {
    const original = files.get(file) ?? '';
    const replace = (text: string) => new Map([...files, [file, text]]);
    variants.push([file, 'truncated', replace(original.slice(0, Math.floor(original.length / 2)))]);
    variants.push([file, 'empty', replace('')]);
    variants.push([file, 'garbage', replace(garbage(original.length || 64, file))]);
  }
  return variants;
}

/** Deterministic pseudo-random text, seeded by the file name, so failures are reproducible. */
function garbage(length: number, seed: string): string {
  let state = 2166136261;
  for (let i = 0; i < seed.length; i++) state = (Math.imul(state, 31) + seed.charCodeAt(i)) >>> 0;
  let out = '';
  const alphabet = '{}[]()<>=;:,.\'"`/\\*+-!?@#$%^&|~ \n\tabcxyz0123456789';
  for (let i = 0; i < Math.min(length, 4_000); i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out += alphabet[state % alphabet.length] ?? ' ';
  }
  return out;
}
