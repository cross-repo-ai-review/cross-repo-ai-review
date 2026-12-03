import { mkdirSync, writeFileSync } from 'node:fs';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { createMongoClient } from '../src/db/mongo.js';
import { numbered, MAX_REPO_FINDINGS, reviewRepo } from '../src/review/agent/repo-reviewer.js';
import { totalsOf } from '../src/review/agent/calls.js';
import { assembleRecommendedPrompt } from '../src/review/recommended-prompts/assemble.js';
import { loadBlocks } from '../src/review/recommended-prompts/library.js';
import { addedPatch, PROMPT_STACKS } from '../test/eval/prompts/cases.js';
import {
  report,
  scoreCase,
  type CaseRun,
  type Evaluation,
  type PromptInfo,
} from '../test/eval/prompts/score.js';
import { rateFrom, waitMs, type RateState } from '../test/eval/prompts/pacing.js';
import { modelRunner } from '../test/golden/model-replay.js';

// Evaluates the recommended review prompts. For each stack the prompt is
// built as the hub builds it, and the repo reviewer reads three fixture pull requests against it:
// a real problem, a safe change and a change that tempts a false alarm. Prints the report. It
// needs a model and never changes the exit code: a model's answers vary, so this is read by a
// person and is not a gate.
//   pnpm eval:prompts --model qwen2.5-coder:7b
// Options: --base-url (default http://localhost:11434/v1), --window <tokens> (default 32768),
// --max-output <tokens> (1000), --runs <n> (1), --pause <seconds or auto> (0, wait between runs: a
// hosted free tier limits tokens per minute and refuses calls that come faster, `auto` waits only as long as the provider's own count of tokens left asks for), --only <stack id> (one
// stack), --api-key-env <NAME>, --external (the endpoint is not local: the cases are synthetic
// code), --label <text> (added to the saved file's name), --write (also save the report and its
// data under test/eval/prompts/results/).

const arg = (name: string): string | undefined => {
  const at = process.argv.indexOf(name);
  return at === -1 ? undefined : process.argv[at + 1];
};

const model = arg('--model');
if (model === undefined) {
  console.error('Give the model to read with: pnpm eval:prompts --model <name>');
  process.exit(2);
}
const runs = Number(arg('--runs') ?? 1);
const window = Number(arg('--window') ?? 32768);
const apiKeyEnv = arg('--api-key-env');
const only = arg('--only');
// `--pause auto` reads the provider's own count of tokens left and waits only when a run might not fit.
const pauseAuto = arg('--pause') === 'auto';
const pauseMs = pauseAuto ? 0 : Number(arg('--pause') ?? 0) * 1000;
// What one run can take: its input and its answer, with room for the second look.
const RUN_TOKENS = 6000;
let rate: RateState | undefined;

const blocks = await loadBlocks();
const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
const client = createMongoClient(replSet.getUri());
try {
  const { runner, room } = await modelRunner(client.db('eval-prompts'), {
    model,
    baseUrl: arg('--base-url') ?? 'http://localhost:11434/v1',
    window,
    maxOutput: Number(arg('--max-output') ?? 1000),
    ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }),
    external: process.argv.includes('--external'),
    // A refused call is told here (status and the start of the answer, never a header or the key),
    // because the role runner keeps only the error code.
    fetch: async (input, init) => {
      const response = await fetch(input, init);
      rate = rateFrom(response.headers, Date.now()) ?? rate;
      if (!response.ok)
        console.warn(
          `  provider answered ${String(response.status)}: ${(await response.clone().text()).slice(0, 300)}`,
        );
      return response;
    },
  });

  const prompts: PromptInfo[] = [];
  const results: CaseRun[] = [];
  for (const stack of PROMPT_STACKS.filter((x) => only === undefined || x.id === only)) {
    const prompt = assembleRecommendedPrompt(stack.stack, blocks);
    if (prompt === undefined) throw new Error(`No prompt is built for the ${stack.id} stack`);
    prompts.push({
      stackId: stack.id,
      marker: prompt.text.split('\n')[0] ?? '',
      chars: prompt.text.length,
      leftOut: prompt.leftOut,
    });
    for (const c of stack.cases) {
      for (let run = 1; run <= runs; run += 1) {
        console.info(`${stack.id} · ${c.kind} · run ${String(run)} of ${String(runs)}`);
        const wait = pauseAuto ? waitMs(rate, Date.now(), RUN_TOKENS) : pauseMs;
        if (wait > 0 && results.length > 0)
          await new Promise((resolve) => setTimeout(resolve, wait));
        const started = Date.now();
        const outcome = await reviewRepo(runner, {
          repoId: stack.id,
          criteria: prompt.text,
          files: [numbered(c.path, addedPatch(c.source))],
          localOnly: false,
          ...(room === undefined ? {} : { room }),
        });
        const tokens = totalsOf(outcome.calls);
        const base = {
          stackId: stack.id,
          caseId: c.id,
          kind: c.kind,
          title: c.title,
          inputTokens: tokens.input,
          outputTokens: tokens.output,
          ms: Date.now() - started,
        };
        if (outcome.kind !== 'ran') {
          results.push({
            ...base,
            ran: false,
            note: outcome.kind === 'failed' ? `failed: ${outcome.code}` : outcome.reason,
            findings: [],
            falseFindings: 0,
            dropped: [],
          });
          continue;
        }
        const findings = outcome.findings.map((f) => ({
          line: f.provider.line,
          severity: f.severity,
          category: f.category,
          title: f.title,
        }));
        results.push({
          ...base,
          ran: true,
          findings,
          dropped: outcome.dropped,
          ...scoreCase(c, findings),
        });
      }
    }
  }

  const evaluation: Evaluation = {
    model,
    date: new Date().toISOString().slice(0, 10),
    runs,
    window,
    maxFindings: MAX_REPO_FINDINGS,
    prompts,
    results,
  };
  const text = report(evaluation);
  console.info('\n' + text);
  if (process.argv.includes('--write')) {
    const dir = 'test/eval/prompts/results';
    mkdirSync(dir, { recursive: true });
    const label = arg('--label');
    const name = `${evaluation.date}-${model.replace(/[^a-zA-Z0-9.-]+/g, '_')}${label === undefined ? '' : `-${label.replace(/[^a-zA-Z0-9.-]+/g, '_')}`}`;
    writeFileSync(`${dir}/${name}.md`, text + '\n');
    writeFileSync(`${dir}/${name}.json`, JSON.stringify(evaluation, null, 2) + '\n');
    console.info(`\nWritten to ${dir}/${name}.md and .json`);
  }
} finally {
  await client.close();
  await replSet.stop();
}
