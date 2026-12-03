import type { Db } from 'mongodb';
import { SecretStore } from '../../src/secrets/store.js';
import { generateKey, keyRingFrom } from '../../src/secrets/crypto.js';
import { ProviderSettings } from '../../src/providers/settings.js';
import { createRoleRunner } from '../../src/review/agent/runner.js';
import { numbered, reviewRepo } from '../../src/review/agent/repo-reviewer.js';
import { totalsOf } from '../../src/review/agent/calls.js';
import { CRITERIA, MODEL_CASES, TOLERANCE, addedPatch } from './model-cases.js';

export interface ModelOptions {
  model: string;
  baseUrl: string;
  /** The model's window in tokens; the review is sized by it. */
  window: number;
  maxOutput: number;
  /** The name of an environment variable that holds the API key, if the endpoint needs one. */
  apiKeyEnv?: string;
  /** The endpoint is outside the network; the cases are synthetic, so nothing real leaves. */
  external: boolean;
  /** For tests: stands in for the network. */
  fetch?: typeof fetch;
}

export interface ModelResult {
  id: string;
  title: string;
  planted: boolean;
  /** A finding names the planted line, or (for a clean file) there is none. */
  right: boolean;
  findings: string[];
  note?: string;
  /** Answers the model gave that code did not keep, and why. */
  dropped: string[];
  inputTokens: number;
  outputTokens: number;
  ms: number;
}

/**
 * A role runner over the model given, with the provider saved in the database given. The
 * `reasoning` role is mapped to it. Shared by the model replay and the evaluation of the
 * recommended prompts.
 */
export async function modelRunner(db: Db, options: ModelOptions) {
  const secrets = await SecretStore.open(
    db,
    keyRingFrom({ encryptionKey: generateKey(), previousKeys: [] }),
  );
  const settings = await ProviderSettings.open(db, secrets);
  const key = options.apiKeyEnv === undefined ? undefined : process.env[options.apiKeyEnv];
  if (options.apiKeyEnv !== undefined && key === undefined)
    throw new Error(`The environment variable ${options.apiKeyEnv} is not set`);
  await settings.add(
    {
      name: 'golden-model',
      type: 'openai-compatible',
      baseUrl: options.baseUrl,
      model: options.model,
      contextWindow: options.window,
      maxOutputTokens: options.maxOutput,
      supportsJsonOutput: true,
      dataLocation: options.external ? 'external' : 'local',
      timeoutMs: 240_000,
      ...(key === undefined ? {} : { credential: key }),
      ...(options.external ? { acknowledgeExternal: true } : {}),
    },
    'cli:eval-golden',
  );
  await settings.setRoles({ reasoning: 'golden-model' }, 'cli:eval-golden');
  const runner = createRoleRunner({
    settings,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
  const room = await runner.room('reasoning', { localOnly: false });
  return { runner, room };
}

/** Replays the cases through the repo reviewer with the model given and reports what it said. */
export async function replayModel(db: Db, options: ModelOptions): Promise<ModelResult[]> {
  const { runner, room } = await modelRunner(db, options);

  const results: ModelResult[] = [];
  for (const c of MODEL_CASES) {
    const started = Date.now();
    const outcome = await reviewRepo(runner, {
      repoId: 'golden',
      criteria: CRITERIA,
      files: [numbered(c.path, addedPatch(c.source))],
      localOnly: false,
      ...(room === undefined ? {} : { room }),
    });
    const base = { id: c.id, title: c.title, planted: c.planted !== undefined };
    const ms = Date.now() - started;
    if (outcome.kind !== 'ran') {
      const tokens = totalsOf(outcome.calls);
      results.push({
        ...base,
        right: false,
        findings: [],
        dropped: [],
        note: outcome.kind === 'failed' ? `failed: ${outcome.code}` : outcome.reason,
        inputTokens: tokens.input,
        outputTokens: tokens.output,
        ms,
      });
      continue;
    }
    const findings = outcome.findings.map(
      (f) => `${f.severity} ${f.category} line ${String(f.provider.line)}: ${f.title}`,
    );
    const planted = c.planted;
    const right =
      planted === undefined
        ? outcome.findings.length === 0
        : outcome.findings.some((f) => Math.abs(f.provider.line - planted.line) <= TOLERANCE);
    const tokens = totalsOf(outcome.calls);
    results.push({
      ...base,
      right,
      findings,
      dropped: outcome.dropped,
      inputTokens: tokens.input,
      outputTokens: tokens.output,
      ms,
    });
  }
  return results;
}

export function modelReport(model: string, results: readonly ModelResult[]): string {
  const lines = [`Model replay: ${model}`, ''];
  for (const r of results) {
    lines.push(
      `${r.right ? 'ok  ' : 'MISS'} ${r.id}  ${r.planted ? 'planted' : 'clean  '}  ${r.title}  (${String(r.inputTokens)} in, ${String(r.outputTokens)} out, ${String(r.ms)} ms)`,
    );
    if (r.note !== undefined) lines.push(`       ${r.note}`);
    for (const f of r.findings) lines.push(`       - ${f}`);
    for (const d of r.dropped) lines.push(`       (not kept: ${d})`);
  }
  const planted = results.filter((r) => r.planted);
  const clean = results.filter((r) => !r.planted);
  lines.push(
    '',
    `Planted problems found: ${String(planted.filter((r) => r.right).length)} of ${String(planted.length)}`,
    `Clean files with no finding: ${String(clean.filter((r) => r.right).length)} of ${String(clean.length)}`,
    'A model answers differently each time: read this, do not gate on it.',
  );
  return lines.join('\n');
}
