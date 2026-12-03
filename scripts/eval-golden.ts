import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { createMongoClient } from '../src/db/mongo.js';
import { CASES } from '../test/golden/cases.js';
import { rates, report, runGolden } from '../test/golden/engine.js';
import { MAX_FALSE_BLOCK_RATE, MIN_CATCH_RATE } from '../test/golden/thresholds.js';
import { modelReport, replayModel } from '../test/golden/model-replay.js';
import { removeTrees } from '../test/helpers/fixture-dir.js';

// Runs the golden set (offline, synthetic PRs; the same cases `pnpm test` runs) and prints every
// PR with what the review said, then the catch, false-block and false-alarm rates. Exits 1 when
// the catch rate or the false-block rate is past its threshold.
//   pnpm eval:golden
//   pnpm eval:golden --model llama3.2:latest   # also replays 4 review cases through a real model
// The replay uses an OpenAI-compatible endpoint (Ollama by default). Options: --base-url (default
// http://localhost:11434/v1), --window <tokens> (8000), --max-output <tokens> (1000),
// --api-key-env <NAME> (the variable that holds the key), --external (the endpoint is not local;
// the cases are synthetic code). The replay never changes the exit code.

const arg = (name: string): string | undefined => {
  const at = process.argv.indexOf(name);
  return at === -1 ? undefined : process.argv[at + 1];
};

const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
const client = createMongoClient(replSet.getUri());
try {
  const results = await runGolden(client.db('golden'), CASES);
  const gaps = new Map(
    CASES.flatMap((c) => (c.knownGap === undefined ? [] : [[c.id, c.knownGap] as const])),
  );
  console.info(report(results, new Map(CASES.map((c) => [c.id, c.title])), gaps));
  const r = rates([...results.values()].flat());
  const failing = [...results.entries()].some(
    ([id, scored]) => !gaps.has(id) && scored.some((s) => !s.matches),
  );
  const model = arg('--model');
  if (model !== undefined) {
    const apiKeyEnv = arg('--api-key-env');
    console.info(
      '\n' +
        modelReport(
          model,
          await replayModel(client.db('golden-model'), {
            model,
            baseUrl: arg('--base-url') ?? 'http://localhost:11434/v1',
            window: Number(arg('--window') ?? 8000),
            maxOutput: Number(arg('--max-output') ?? 1000),
            ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }),
            external: process.argv.includes('--external'),
          }),
        ),
    );
  }
  if (r.catchRate < MIN_CATCH_RATE || r.falseBlockRate > MAX_FALSE_BLOCK_RATE || failing)
    process.exitCode = 1;
} finally {
  await removeTrees();
  await client.close();
  await replSet.stop();
}
