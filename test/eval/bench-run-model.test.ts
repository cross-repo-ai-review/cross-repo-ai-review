import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBenchModel } from '../../scripts/bench-model.js';
import { replay } from '../../scripts/bench-run.js';
import { mfeHost, mfeRemote } from '../helpers/scan.js';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();

async function write(dir: string, files: Record<string, string>) {
  for (const [file, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), text);
  }
}

// The host's Button takes `label` and `tone`; the cart renders it with spread props, so a PR that
// removes `tone` leaves the scan unsure (at-risk): the model is asked about that one use.
const hostWith = (props: string) => ({
  ...mfeHost(['Card']),
  'src/ui.jsx': `export function Card({ label }) { return <b>{label}</b>; }\nexport function Button({ ${props} }) { return <button>{label}</button>; }\n`,
});
const cart = {
  ...mfeRemote('cart', ['Card']),
  'src/App.jsx': `import { Button, Card } from 'host/ui';\nexport function App(props) { return <><Card label="x" /><Button {...props} /></>; }\n`,
};

/**
 * A fake OpenAI-compatible server: the judge says `assessment`, the second look says `check`. The
 * repo reviewer reports `repoFinding` when given, and its checker supports every report.
 */
function fakeModel(
  assessment: 'breaks' | 'safe' | 'unsure',
  check: 'supported' | 'refuted',
  repoFinding?: { path: string; line: number },
) {
  const asked: string[] = [];
  const doFetch = ((_url: unknown, init?: { body?: string }) => {
    const body = init?.body ?? '';
    const ids = (re: RegExp) => [...(re.exec(body)?.[1] ?? '').matchAll(/u\d+/g)].map((m) => m[0]);
    let content = '{}';
    if (body.includes('against criteria they wrote')) {
      asked.push('repo-review');
      content = JSON.stringify({
        findings:
          repoFinding === undefined
            ? []
            : [
                {
                  category: 'static',
                  severity: 'high',
                  title: 'Button drops its tone',
                  ...repoFinding,
                  reason: 'The tone prop is no longer read.',
                },
              ],
      });
    } else if (body.includes('You check problems that someone else reported')) {
      asked.push('repo-check');
      content = JSON.stringify({
        checks: [...body.matchAll(/\br(\d+)\b/g)]
          .map((m) => `r${m[1] ?? ''}`)
          .filter((id, i, all) => all.indexOf(id) === i)
          .map((id) => ({ id, check: 'supported', reason: 'The line shows it.' })),
      });
    } else if (/Judge each of these uses: ([^"]*?)\./.test(body)) {
      asked.push('judge');
      content = JSON.stringify({
        assessments: ids(/Judge each of these uses: ([^"]*?)\./).map((id) => ({
          id,
          assessment,
          reason: 'The spread may carry the removed prop.',
        })),
      });
    } else if (/Check each of these claims: ([^"]*?)\./.test(body)) {
      asked.push('check');
      content = JSON.stringify({
        checks: ids(/Check each of these claims: ([^"]*?)\./).map((id) => ({
          id,
          check,
          reason: 'Looked at the code.',
        })),
      });
    }
    return Promise.resolve(
      new Response(
        JSON.stringify({
          model: 'fake',
          choices: [{ message: { content } }],
          usage: { prompt_tokens: 100, completion_tokens: 10 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
  }) as unknown as typeof fetch;
  return { doFetch, asked };
}

describe('the benchmark replay with a model (pnpm bench:run --provider)', () => {
  let work: string;

  beforeAll(async () => {
    work = await mkdtemp(path.join(os.tmpdir(), 'bench-run-model-'));
    for (const [name, files] of Object.entries({ host: hostWith('label, tone'), cart })) {
      const dir = path.join(work, 'repos', name);
      await mkdir(dir, { recursive: true });
      git(dir, 'init', '-q');
      await write(dir, files);
      git(dir, 'add', '-A');
      git(dir, 'commit', '-q', '-m', 'baseline');
    }
    const dir = path.join(work, 'repos', 'host');
    const baseSha = git(dir, 'rev-parse', 'HEAD');
    await write(dir, hostWith('label'));
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'remove tone');
    const headSha = git(dir, 'rev-parse', 'HEAD');
    const patch = execFileSync('git', ['diff', baseSha, headSha], { cwd: dir, encoding: 'utf8' });
    git(dir, 'checkout', '-q', '--detach', baseSha);
    await mkdir(path.join(work, 'prs', 'M-1'), { recursive: true });
    await writeFile(path.join(work, 'prs', 'M-1', 'diff.patch'), patch);
    await writeFile(
      path.join(work, 'prs', 'M-1', 'request.json'),
      JSON.stringify({ id: 'M-1', repo: 'host', baseSha, headSha, commitSubject: 'remove tone' }),
    );
  }, 120_000);

  afterAll(async () => {
    await rm(work, { recursive: true, force: true });
  });

  const run = async (
    assessment: 'breaks' | 'safe' | 'unsure',
    check: 'supported' | 'refuted',
    repoFinding?: { path: string; line: number },
  ) => {
    const { doFetch, asked } = fakeModel(assessment, check, repoFinding);
    const model = createBenchModel({ provider: 'ollama', model: 'fake', fetch: doFetch });
    return { out: await replay(work, undefined, model), asked };
  };

  it('is at-risk on its own, so the model has something to judge', async () => {
    const out = await replay(work);
    expect(out.results[0]?.verdict).toBe('at-risk');
    expect(out.results[0]?.sites).toHaveLength(1);
  });

  it('makes an at-risk use a break when the model says it breaks and the second look agrees', async () => {
    const { out, asked } = await run('breaks', 'supported');
    expect(asked.filter((a) => a === 'judge' || a === 'check')).toEqual(['judge', 'check']);
    expect(out.results[0]?.verdict).toBe('break');
    expect(out.results[0]?.sites).toHaveLength(1);
    expect(out.noteEffects?.['M-1']).toEqual({ toBreak: 1, dropped: 0 });
    // The tokens of every call are counted: 100 + 10 for each of the calls the model answered.
    expect(out.results[0]?.cost.tokens).toBeGreaterThanOrEqual(220);
    expect(out.results[0]?.cost.toolCalls).toBeGreaterThanOrEqual(2);
  });

  it('drops an at-risk use the model says is safe and the second look agrees with', async () => {
    const { out } = await run('safe', 'supported');
    expect(out.results[0]?.verdict).toBe('safe');
    expect(out.results[0]?.sites).toEqual([]);
    expect(out.noteEffects?.['M-1']).toEqual({ toBreak: 0, dropped: 1 });
  });

  it('changes nothing when the second look refutes the note, or the model is unsure', async () => {
    for (const [assessment, check] of [
      ['breaks', 'refuted'],
      ['safe', 'refuted'],
      ['unsure', 'supported'],
    ] as const) {
      const { out } = await run(assessment, check);
      expect(out.results[0]?.verdict).toBe('at-risk');
      expect(out.results[0]?.sites).toHaveLength(1);
      expect(out.noteEffects?.['M-1']).toEqual({ toBreak: 0, dropped: 0 });
    }
  });

  it('runs the repo reviewer with the recommended prompt; a finding on a line the PR changes is no site of the baseline, and the verdict stays', async () => {
    const { out, asked } = await run('unsure', 'supported', { path: 'src/ui.jsx', line: 2 });
    expect(asked).toContain('repo-review');
    const result = out.results[0];
    expect(result?.verdict).toBe('at-risk');
    // Its line is one the PR changes, so it has no place in the pinned baseline: not a site.
    expect(result?.sites).toHaveLength(1);
    expect(out.provenance['M-1']?.repoReview).toBe(0);
    expect(out.repoReviews?.['M-1']?.state).toBe('ran');
    // The prompt is the product's recommended one, named by its blocks, never text of the benchmark.
    expect(out.repoReviews?.['M-1']?.blocks.length).toBeGreaterThan(0);
    // Its calls count in the cost.
    expect(out.calls?.['M-1']?.some((c) => c.role === 'repo-reviewer')).toBe(true);
  });

  it('warns for a PR whose model calls failed, and counts them', async () => {
    const down = (() =>
      Promise.resolve(new Response('down', { status: 500 }))) as unknown as typeof fetch;
    const model = createBenchModel({ provider: 'ollama', model: 'fake', fetch: down });
    const out = await replay(work, undefined, model);
    expect(model.failures().count).toBeGreaterThan(0);
    expect(out.warnings).toEqual([expect.stringMatching(/^M-1: \d+ model calls? failed \(/)]);
    // The scan's result still stands.
    expect(out.results[0]?.verdict).toBe('at-risk');
  });

  it('adds no site when the repo reviewer finds nothing, and never runs without a model', async () => {
    const { out } = await run('unsure', 'supported');
    expect(out.results[0]?.sites).toHaveLength(1);
    expect(out.provenance['M-1']?.repoReview).toBe(0);
    const plain = await replay(work);
    expect(plain.repoReviews).toBeUndefined();
    expect(plain.provenance['M-1']?.repoReview).toBeUndefined();
  });

  it('refuses an outside provider unless the person agreed, and without a key', () => {
    expect(() => createBenchModel({ provider: 'anthropic', model: 'm', credential: 'k' })).toThrow(
      /--allow-external/,
    );
    expect(() =>
      createBenchModel({ provider: 'anthropic', model: 'm', allowExternal: true }),
    ).toThrow(/ANTHROPIC_API_KEY/);
  });
});
