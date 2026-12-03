import type { ValidExtractOutput } from '../contracts/contract.js';
import { CONTRACT_SCHEMA_VERSION, extractOutputSchema } from '../contracts/contract.js';
import { contractId } from '../contracts/ids.js';
import type { ScanProblem } from '../contracts/problems.js';
import type { PackageProfile } from '../contracts/profile.js';
import type { RepoFiles } from '../contracts/repo-files.js';
import type { ExtractorManifest, LanguagePack } from '../contracts/sdk.js';
import { sha256Of } from '../../lib/hash.js';
import type { Budget, PipelineInput, PipelineResult, RunStatus } from './pipeline-types.js';

export interface RunOne {
  input: PipelineInput;
  budget: Budget;
  now: () => number;
  pack: LanguagePack;
  extractor: ExtractorManifest;
  pkg: PackageProfile;
  files: readonly string[];
  session: unknown;
  result: PipelineResult;
  /** Filled across every run of a scan: the files handed over and the ones not fully read. */
  coverage: { files: Set<string>; unread: Set<string> };
}

/** Runs one extractor on one package within its budget and records what it produced. */
export async function runOne(run: RunOne): Promise<void> {
  const { input, budget, extractor, pkg, result } = run;
  const label = `${extractor.name}@${extractor.version}`;
  const problems: ScanProblem[] = [];
  const started = run.now();
  let status: RunStatus = 'ok';

  const files = run.files.slice(0, budget.maxFiles);
  for (const f of run.files) run.coverage.files.add(f);
  if (run.files.length > budget.maxFiles) {
    for (const f of run.files.slice(budget.maxFiles)) run.coverage.unread.add(f);
    status = 'partial';
    problems.push({
      path: pkg.path,
      message: `${label} read only the first ${budget.maxFiles} of ${run.files.length} files`,
    });
  }

  const lost = () => {
    files.forEach((f) => run.coverage.unread.add(f));
  };
  const outcome = await withBudget(
    extractor,
    { package: pkg, files },
    input.repo,
    run.session,
    budget.timeMs,
    input.extractorOptions?.[extractor.name],
  );
  let output: ValidExtractOutput | undefined;
  if (outcome.kind === 'timeout') {
    status = 'timeout';
    lost();
    problems.push({
      path: pkg.path,
      message: `${label} stopped after its ${budget.timeMs} ms budget; its results were discarded`,
    });
  } else if (outcome.kind === 'error') {
    status = 'failed';
    lost();
    problems.push({ path: pkg.path, message: `${label} failed: ${outcome.message}` });
  } else {
    const checked = checkOutput(outcome.value, input.repo.files);
    if (typeof checked === 'string') {
      status = 'failed';
      lost();
      problems.push({ path: pkg.path, message: `${label} returned invalid output: ${checked}` });
    } else output = checked;
  }

  if (output !== undefined) {
    const total = output.exposes.length + output.consumes.length;
    if (total > budget.maxContracts) {
      status = 'partial';
      problems.push({
        path: pkg.path,
        message: `${label} produced ${total} contracts; kept the first ${budget.maxContracts}`,
      });
      // The files whose contracts were dropped were not fully read.
      for (const path of droppedPaths(output, budget.maxContracts)) run.coverage.unread.add(path);
      output = truncate(output, budget.maxContracts);
    }
    for (const problem of output.problems) {
      if (files.includes(problem.path)) run.coverage.unread.add(problem.path);
    }
    problems.push(...output.problems);
    record(output, run, label);
  }

  result.problems.push(...problems);
  result.extractorVersions[extractor.name] = extractor.version;
  for (const parser of run.pack.parsers) result.parserVersions[parser.id] = parser.version;
  const contracts = [...(output?.exposes ?? []), ...(output?.consumes ?? [])];
  result.runs.push({
    pack: run.pack.id,
    extractor: extractor.name,
    version: extractor.version,
    packagePath: pkg.path,
    status,
    durationMs: Math.round(run.now() - started),
    files: files.length,
    exposes: output?.exposes.length ?? 0,
    consumes: output?.consumes.length ?? 0,
    problems: problems.length,
    confidence: {
      high: contracts.filter((c) => c.confidence === 'high').length,
      possible: contracts.filter((c) => c.confidence === 'possible').length,
    },
  });
}

type Outcome =
  { kind: 'value'; value: unknown } | { kind: 'error'; message: string } | { kind: 'timeout' };

/**
 * Runs one extractor under its time budget. The abort signal tells a cooperative extractor
 * to stop; one that never yields cannot be interrupted in-process, which is why extractors
 * must check the signal in long loops (see Known limits in the PR and architecture).
 */
async function withBudget(
  extractor: ExtractorManifest,
  input: { package: PackageProfile; files: readonly string[] },
  repo: RepoFiles,
  session: unknown,
  timeMs: number,
  options: Readonly<Record<string, unknown>> | undefined,
): Promise<Outcome> {
  const controller = new AbortController();
  // Promise.resolve().then also catches extractors that throw synchronously.
  const work: Promise<Outcome> = Promise.resolve()
    .then(() =>
      extractor.extract(input, {
        repo,
        session,
        signal: controller.signal,
        ...(options === undefined ? {} : { options }),
      }),
    )
    .then(
      (value): Outcome => ({ kind: 'value', value }),
      (err: unknown): Outcome => ({
        kind: 'error',
        message: err instanceof Error ? err.message : String(err),
      }),
    );
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<Outcome>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ kind: 'timeout' });
    }, timeMs);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Schema-valid, and every location is a file of this repo; otherwise the reason. */
function checkOutput(raw: unknown, files: ReadonlySet<string>): ValidExtractOutput | string {
  const parsed = extractOutputSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return `does not match contract schema v${CONTRACT_SCHEMA_VERSION} (${issue?.path.join('.') ?? ''}: ${issue?.message ?? 'invalid'})`;
  }
  const locations = [
    ...parsed.data.exposes.map((c) => c.location),
    ...parsed.data.consumes.flatMap((c) => c.usages.map((u) => u.location)),
  ];
  const outside = locations.find((l) => !files.has(l.path));
  return outside === undefined
    ? parsed.data
    : `location ${outside.path} is not a file in this repo`;
}

/** The files of the contracts `truncate` would cut. */
function droppedPaths(output: ValidExtractOutput, max: number): string[] {
  const kept = truncate(output, max);
  return [
    ...output.exposes.slice(kept.exposes.length).map((c) => c.location.path),
    ...output.consumes
      .slice(kept.consumes.length)
      .flatMap((c) => c.usages.map((u) => u.location.path)),
  ];
}

function truncate(output: ValidExtractOutput, max: number): ValidExtractOutput {
  const exposes = output.exposes.slice(0, max);
  return { ...output, exposes, consumes: output.consumes.slice(0, max - exposes.length) };
}

function record(output: ValidExtractOutput, run: RunOne, producedBy: string): void {
  const packagePath = run.pkg.path;
  for (const c of output.exposes) {
    run.result.exposes.push({
      ...c,
      contractId: contractId({ repoId: run.input.repoId, packagePath, kind: c.kind, name: c.name }),
      signatureHash: sha256Of({ kind: c.kind, name: c.name, signature: c.signature ?? null }),
      packagePath,
      producedBy,
    });
  }
  for (const c of output.consumes) run.result.consumes.push({ ...c, packagePath, producedBy });
}
