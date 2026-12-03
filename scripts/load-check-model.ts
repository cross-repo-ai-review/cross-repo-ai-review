import { performance } from 'node:perf_hooks';
import { analyseImpact, type UseToJudge } from '../src/review/agent/impact-analyser.js';
import { BENCH_PROVIDERS, createBenchModel, type BenchProvider } from './bench-model.js';

// The model's throughput: how many impact-analyser calls a model
// answers a minute, how long each takes, how many tokens go in and out, and how many answers the
// review cannot use (not the schema), at one call at a time and with several at once, the way a
// worker with several review slots asks. Each call is a review's call: the product's role runner and
// prompt, five uses of a changed component with 30 lines of code around each (made up here, not from
// any repo). Nothing is stored.
//   pnpm load-check:model [--provider ollama] [--model qwen2.5-coder:14b] [--calls 6]
//     [--concurrency 1,2,4] [--calls-per-review 3] [--json]
// Ollama answers several requests at once only when started with OLLAMA_NUM_PARALLEL above 1.

const value = (name: string) => {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? undefined : process.argv[at + 1];
};
const int = (name: string, fallback: number) => {
  const v = Number(value(name));
  return Number.isInteger(v) && v > 0 ? v : fallback;
};
const provider = (value('provider') ?? 'ollama') as BenchProvider;
if (!BENCH_PROVIDERS.includes(provider))
  throw new Error(`--provider is one of ${BENCH_PROVIDERS.join(', ')}`);
const model = value('model') ?? 'qwen2.5-coder:14b';
const CALLS = int('calls', 6);
const PER_REVIEW = int('calls-per-review', 3);
const LEVELS = (value('concurrency') ?? '1,2,4')
  .split(',')
  .map(Number)
  .filter((n) => Number.isInteger(n) && n > 0);
const JSON_OUT = process.argv.includes('--json');

/** A component page that uses `<Button>` at line 15, with the line numbers a review sends. */
function snippet(n: number): string {
  const lines = [
    "import { useState } from 'react';",
    "import { Button, Card } from '@acme/ui';",
    "import { formatPrice } from '../lib/money';",
    '',
    `export function CheckoutStep${String(n)}({ order, onNext }) {`,
    '  const [busy, setBusy] = useState(false);',
    '  const total = formatPrice(order.total, order.currency);',
    '  async function submit() {',
    '    setBusy(true);',
    '    try { await onNext(order.id); } finally { setBusy(false); }',
    '  }',
    '  return (',
    '    <Card title="Payment">',
    `      <p>Total: {total}</p>`,
    `      <Button size="${n % 2 === 0 ? 'lg' : 'md'}" variant="primary" loading={busy} onClick={submit}>`,
    '        Pay now',
    '      </Button>',
    '      {order.discount > 0 && <p className="note">Discount applied</p>}',
    '      <ul>',
    '        {order.lines.map((line) => (',
    '          <li key={line.sku}>{line.name} x {line.quantity}</li>',
    '        ))}',
    '      </ul>',
    '    </Card>',
    '  );',
    '}',
    '',
    `export default CheckoutStep${String(n)};`,
    '',
    '// end of file',
  ];
  return lines
    .map((l, i) => `${i + 1 === 15 ? '>' : ' '}${String(i + 1).padStart(3)} ${l}`)
    .join('\n');
}

const uses: UseToJudge[] = Array.from({ length: 5 }, (_, i) => ({
  id: `u${String(i + 1)}`,
  repo: `shop-${String(i)}`,
  path: `src/checkout/step-${String(i)}.jsx`,
  line: 15,
  reasons: ['passes prop size, whose type changed', 'spreads no props'],
  snippet: snippet(i),
  consumerLocalOnly: false,
}));
const change =
  "Component Button of @acme/ui changed. prop size: type changed from 'sm' | 'md' | 'lg' to 'sm' | 'md'. prop loading: removed.";

interface CallResult {
  ms: number;
  ok: boolean;
  input: number;
  output: number;
}

async function level(concurrency: number) {
  const { runner } = createBenchModel({ provider, model, allowExternal: false });
  const results: CallResult[] = [];
  let next = 0;
  const started = performance.now();
  const lane = async () => {
    while (next < CALLS) {
      next += 1;
      const t = performance.now();
      const out = await analyseImpact(runner, { change, providerLocalOnly: false, uses });
      results.push({
        ms: performance.now() - t,
        ok: out.judged.size === uses.length,
        input: out.calls.reduce((s, c) => s + c.inputTokens, 0),
        output: out.calls.reduce((s, c) => s + c.outputTokens, 0),
      });
    }
  };
  await Promise.all(Array.from({ length: concurrency }, lane));
  const wall = performance.now() - started;
  const sorted = results.map((r) => r.ms).sort((a, b) => a - b);
  const pct = (p: number) =>
    Math.round(sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? 0);
  const out = results.reduce((s, r) => s + r.output, 0);
  const callsPerMinute = (results.length / wall) * 60_000;
  return {
    concurrency,
    calls: results.length,
    usable: results.filter((r) => r.ok).length,
    p50Ms: pct(0.5),
    p95Ms: pct(0.95),
    inputTokensPerCall: Math.round(results.reduce((s, r) => s + r.input, 0) / results.length),
    outputTokensPerCall: Math.round(out / results.length),
    outputTokensPerSecond: Math.round((out / wall) * 1000 * 10) / 10,
    callsPerMinute: Math.round(callsPerMinute * 10) / 10,
    reviewsPerHour: Math.round(((callsPerMinute * 60) / PER_REVIEW) * 10) / 10,
  };
}

const header =
  'at once | usable | p50 | p95 | tokens in/out per call | out tokens/s | calls/min | reviews/h';
const line = (r: Awaited<ReturnType<typeof level>>) =>
  `${String(r.concurrency).padStart(7)} | ${String(r.usable)}/${String(r.calls)} | ${(r.p50Ms / 1000).toFixed(1)} s | ${(r.p95Ms / 1000).toFixed(1)} s | ${String(r.inputTokensPerCall)}/${String(r.outputTokensPerCall)} | ${String(r.outputTokensPerSecond)} | ${String(r.callsPerMinute)} | ${String(r.reviewsPerHour)}`;
if (!JSON_OUT)
  console.log(`${provider} ${model}, ${String(PER_REVIEW)} model calls a review\n${header}`);
// Each level is printed when it ends, so a long run that is stopped keeps what it measured.
for (const c of LEVELS) {
  const row = await level(c);
  console.log(
    JSON_OUT ? JSON.stringify({ provider, model, callsPerReview: PER_REVIEW, ...row }) : line(row),
  );
}
