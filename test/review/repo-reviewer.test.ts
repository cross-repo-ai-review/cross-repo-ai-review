import { describe, expect, it } from 'vitest';
import type { ChangedFile } from '../../src/hosts/types.js';
import {
  MAX_PATCH_CHARS,
  MAX_REPO_FINDINGS,
  MAX_REVIEW_FILES,
  candidateFiles,
  contextOf,
  numbered,
  reviewBudget,
  FIXED_OVERHEAD_CHARS,
  PER_FILE_OVERHEAD_CHARS,
  reviewRepo,
  selectFiles,
  REVIEW_BUDGET_CHARS,
} from '../../src/review/agent/repo-reviewer.js';
import type { RoleOutcome, RoleRunner } from '../../src/review/agent/runner.js';

const patch = ['@@ -1,3 +10,4 @@', ' keep', '-gone', '+added one', '+added two', ' tail'].join(
  '\n',
);

describe('numbering a patch for the model', () => {
  it('numbers added and kept lines in the new file, leaves removed lines without one, and lets only added ones be named', () => {
    const file = numbered('src/a.ts', patch);
    expect(file.shown).toBe(
      [
        '@@ -1,3 +10,4 @@',
        '   10 |  keep',
        '      | -gone',
        '   11 | +added one',
        '   12 | +added two',
        '   13 |  tail',
      ].join('\n'),
    );
    // Only the lines the change added can be named.
    expect([...file.lines]).toEqual([11, 12]);
  });

  it('numbers each hunk from its own start', () => {
    const file = numbered('a', ['@@ -1 +1 @@', '+x', '@@ -50 +60 @@', '+y'].join('\n'));
    expect([...file.lines]).toEqual([1, 60]);
  });

  it('cuts a long diff and names only the lines it showed', () => {
    const body = Array.from({ length: 2_000 }, (_, i) => `+line ${String(i)}`);
    const file = numbered('a', ['@@ -0,0 +1,2000 @@', ...body].join('\n'));
    expect(file.shown.length).toBeLessThanOrEqual(MAX_PATCH_CHARS + 80);
    expect(file.shown).toContain('the rest of this file is not shown');
    expect(file.lines.has(1)).toBe(true);
    expect(file.lines.has(2_000)).toBe(false);
  });

  it('cuts a very long line', () => {
    expect(numbered('a', `@@ -1 +1 @@\n+${'x'.repeat(5_000)}`).shown.length).toBeLessThan(400);
  });
});

describe('choosing the files to read', () => {
  /** A diff of about `size` characters, in lines short enough to be kept whole. */
  const file = (path: string, size: number): ChangedFile => ({
    path,
    patch: [
      '@@ -1 +1 @@',
      ...Array.from({ length: Math.ceil(size / 50) }, () => `+${'x'.repeat(43)}`),
    ].join('\n'),
  });

  const pick = (files: ChangedFile[], first: string[] = []) =>
    selectFiles(candidateFiles(files), first);

  it('leaves out files without a diff, lock files and built assets', () => {
    const candidates = candidateFiles([
      { path: 'big.bin' },
      { path: 'empty.txt', patch: '' },
      file('package-lock.json', 10),
      file('pnpm-lock.yaml', 10),
      file('dist/app.min.js', 10),
      file('logo.PNG', 10),
      file('src/real.ts', 10),
    ]);
    expect(candidates.map((c) => c.path)).toEqual(['src/real.ts']);
  });

  it('lists the candidates smallest first', () => {
    expect(
      candidateFiles([file('b', 500), file('a', 50), file('c', 5_000)]).map((c) => c.path),
    ).toEqual(['a', 'b', 'c']);
  });

  const big = [
    file('c', 7_000),
    file('a', 100),
    file('b', 7_000),
    file('d', 7_000),
    file('e', 7_000),
    file('f', 7_000),
  ];

  it('takes the smaller diffs first and stops at the budget', () => {
    const chosen = pick(big);
    expect(chosen[0]?.path).toBe('a');
    expect(chosen.reduce((n, c) => n + c.shown.length, 0)).toBeLessThanOrEqual(REVIEW_BUDGET_CHARS);
    expect(chosen.length).toBeLessThan(big.length);
  });

  it('reads at most the limit of files', () => {
    const files = Array.from({ length: MAX_REVIEW_FILES + 10 }, (_, i) => file(`f${String(i)}`, 5));
    expect(pick(files)).toHaveLength(MAX_REVIEW_FILES);
  });

  it('tries the planned files first, in the planned order, then the smaller ones', () => {
    const chosen = pick(big, ['f', 'd']).map((c) => c.path);
    expect(chosen.slice(0, 2)).toEqual(['f', 'd']);
    expect(chosen).toContain('a');
    expect(new Set(chosen).size).toBe(chosen.length);
  });

  it('passes over a planned file that no longer fits, and still reads the ones after it', () => {
    const files = [
      file('x1', 12_000),
      file('x2', 12_000),
      file('x3', 12_000),
      file('x4', 12_000),
      file('tiny', 50),
    ];
    const chosen = pick(files, ['x1', 'x2', 'x3', 'x4']).map((c) => c.path);
    expect(chosen).toEqual(['x1', 'x2', 'x3', 'tiny']);
  });

  it('ignores a planned path that is not a candidate', () => {
    expect(pick([file('a', 50)], ['nope', 'a', 'a']).map((c) => c.path)).toEqual(['a']);
  });
});

describe('the context of a line', () => {
  const file = numbered(
    'a',
    [
      '@@ -1,30 +1,31 @@',
      ...Array.from({ length: 30 }, (_, i) => (i === 14 ? '+new' : ` l${String(i)}`)),
    ].join('\n'),
  );
  it('is the numbered lines around it, eight each side', () => {
    const rows = contextOf(file, 15).split('\n');
    expect(rows).toHaveLength(17);
    expect(rows[8]).toBe('   15 | +new');
  });
  it('is the start of the diff when the line is not in it', () => {
    expect(contextOf(file, 999).split('\n')[0]).toBe('@@ -1,30 +1,31 @@');
  });
});

describe('the budget of a review', () => {
  it('is the usual limit when no window is known', () => {
    expect(reviewBudget(undefined, 500)).toBe(REVIEW_BUDGET_CHARS);
  });
  it('is the window less the instructions and the criteria, when that is less', () => {
    expect(reviewBudget(14_800, 600)).toBe(14_800 - FIXED_OVERHEAD_CHARS - 600);
  });
  it('is never more than the usual limit, and never below zero', () => {
    expect(reviewBudget(1_000_000, 600)).toBe(REVIEW_BUDGET_CHARS);
    expect(reviewBudget(2_000, 600)).toBe(0);
  });
  it('counts the fence of each file, so the files chosen fit the window', () => {
    const one = (n: number) => numbered(`f${String(n)}`, `@@ -1 +1 @@\n+${'x'.repeat(80)}`);
    const candidates = [one(1), one(2), one(3), one(4)];
    const size = (candidates[0]?.shown.length ?? 0) + PER_FILE_OVERHEAD_CHARS;
    expect(selectFiles(candidates, [], size * 2 + 1)).toHaveLength(2);
    expect(selectFiles(candidates, [], size - 1)).toHaveLength(0);
  });
});

describe('the repo reviewer', () => {
  const files = [numbered('src/a.ts', patch), numbered('src/b.ts', '@@ -1 +1 @@\n+only')];
  const call = {
    role: 'repo-reviewer',
    prompt: 'repo-reviewer@2',
    provider: 'p',
    model: 'm',
    inputTokens: 1,
    outputTokens: 1,
    durationMs: 1,
  };
  const checkCall = { ...call, role: 'repo-checker', prompt: 'repo-checker@1' };
  const item = (over: Record<string, unknown> = {}) => ({
    category: 'security',
    severity: 'high',
    title: 'Token logged',
    path: 'src/a.ts',
    line: 11,
    reason: 'The token is written to the log.',
    ...over,
  });
  type Reviewed = RoleOutcome<{ findings: unknown[] }>;
  type Checked = RoleOutcome<{ checks: { id: string; check: string; reason: string }[] }>;
  /** Answers the reviewer with `outcome`; the checker supports every report unless `checker` says otherwise. */
  const runnerOf = (
    outcome: Reviewed,
    checker: (ids: string[]) => Checked = (ids) => ({
      kind: 'ok',
      value: {
        checks: ids.map((id) => ({ id, check: 'supported', reason: 'The code shows it.' })),
      },
      calls: [checkCall],
    }),
  ) => {
    const seen: unknown[][] = [];
    const checkerSaw: { task: string; data: { label: string; text: string }[]; repo: unknown }[] =
      [];
    const runner = {
      run: (
        spec: { prompt: { role: string } },
        input: { task: string; data: { label: string; text: string }[] },
        repo: unknown,
      ) => {
        if (spec.prompt.role === 'repo-checker') {
          checkerSaw.push({ ...input, repo });
          return Promise.resolve(checker(input.data.map((d) => d.label.replace('report ', ''))));
        }
        seen.push([spec, input, repo]);
        return Promise.resolve(outcome);
      },
    } as unknown as RoleRunner;
    return { runner, seen, checkerSaw };
  };
  const ok = (...findings: unknown[]): Reviewed => ({
    kind: 'ok',
    value: { findings },
    calls: [call],
  });
  const review = (
    outcome: Reviewed,
    checker?: (ids: string[]) => Checked,
    extra: { localOnly?: boolean; room?: number } = {},
  ) =>
    reviewRepo(runnerOf(outcome, checker).runner, {
      repoId: 'host',
      criteria: 'Be strict.',
      files,
      localOnly: extra.localOnly ?? false,
      ...(extra.room !== undefined && { room: extra.room }),
    });

  it('turns a finding on a shown line into a finding of the PR repo, advisory and without consumers', async () => {
    const out = await review(ok(item()));
    expect(out).toMatchObject({
      kind: 'ran',
      calls: [call, checkCall],
      dropped: [],
      checks: { confirmed: 1, unconfirmed: 0, withdrawn: 0 },
    });
    expect(out.kind === 'ran' && out.findings).toEqual([
      {
        category: 'security',
        severity: 'high',
        title: 'Token logged',
        provider: { repo: 'host', path: 'src/a.ts', line: 11, side: 'head' },
        consumers: [],
        reason: 'The token is written to the log.',
        fixes: [],
        check: 'confirmed',
      },
    ]);
  });

  it('gives the criteria as instructions and the files as separate, labelled data', async () => {
    const { runner, seen } = runnerOf(ok());
    await reviewRepo(runner, { repoId: 'host', criteria: 'Be strict.', files, localOnly: true });
    const [spec, input, repo] = seen[0] as [
      { prompt: { id: string } },
      { criteria: string; task: string; data: { label: string; text: string }[] },
      unknown,
    ];
    expect(spec.prompt.id).toBe('repo-reviewer@2');
    expect(input.criteria).toBe('Be strict.');
    expect(input.data.map((d) => d.label)).toEqual(['changed file 1', 'changed file 2']);
    expect(input.data[0]?.text.startsWith('path: src/a.ts\n')).toBe(true);
    expect(input.task).not.toContain('Be strict.');
    expect(repo).toEqual({ localOnly: true });
  });

  it.each([
    ['a file that was not shown', item({ path: 'src/secret.ts' })],
    ['a line that was not shown', item({ line: 99 })],
    ['a removed line (no number)', item({ line: 2 })],
    ['an unchanged line, which has a number', item({ line: 10 })],
    ['a cross-repo category', item({ category: 'cross_repo_breaking' })],
    ['an unknown category', item({ category: 'style' })],
    ['an unknown severity', item({ severity: 'critical' })],
    ['a key the schema does not know', item({ fix: 'rm -rf' })],
    ['a title with a line break', item({ title: 'a\nb' })],
    ['an empty reason', item({ reason: '' })],
    ['a line that is a string', item({ line: '11' })],
    ['not an object', 'finding'],
  ])('drops a finding with %s, keeping the good one', async (_name, bad) => {
    const out = await review(ok(bad, item({ title: 'Good one' })));
    expect(out.kind === 'ran' && out.findings.map((f) => f.title)).toEqual(['Good one']);
    expect(out.kind === 'ran' && out.dropped).toHaveLength(1);
  });

  it('keeps the worst of the same finding given twice, then the worst first, at most ten', async () => {
    const many = Array.from({ length: 14 }, (_, i) =>
      item({ title: `Problem ${String(i)}`, severity: i < 3 ? 'high' : i < 8 ? 'medium' : 'low' }),
    );
    const out = await review(
      ok(
        item({ title: 'Dup', severity: 'low' }),
        item({ title: 'dup', severity: 'high' }),
        ...many,
      ),
    );
    if (out.kind !== 'ran') throw new Error('did not run');
    expect(out.findings).toHaveLength(MAX_REPO_FINDINGS);
    expect(out.findings.filter((f) => f.title.toLowerCase() === 'dup')).toEqual([
      expect.objectContaining({ severity: 'high' }),
    ]);
    expect(out.findings.map((f) => f.severity)).toEqual(
      [...out.findings.map((f) => f.severity)].sort(
        (a, b) => ['high', 'medium', 'low'].indexOf(a) - ['high', 'medium', 'low'].indexOf(b),
      ),
    );
    expect(out.dropped).toContain(`only the first ${String(MAX_REPO_FINDINGS)} are kept`);
  });

  it('passes on a refusal and a failure, with the calls made', async () => {
    expect(await review({ kind: 'no-model', reason: 'blocked-by-policy', calls: [] })).toEqual({
      kind: 'no-model',
      reason: 'blocked-by-policy',
      calls: [],
    });
    expect(await review({ kind: 'failed', code: 'PROVIDER_FAILED', calls: [call] })).toEqual({
      kind: 'failed',
      code: 'PROVIDER_FAILED',
      calls: [call],
    });
  });

  describe('the second look', () => {
    const two = [item({ title: 'First' }), item({ title: 'Second', line: 12, severity: 'medium' })];
    const answer =
      (...checks: string[]) =>
      (ids: string[]): Checked => ({
        kind: 'ok',
        value: {
          checks: ids.map((id, i) => ({ id, check: checks[i] ?? 'unclear', reason: 'why' })),
        },
        calls: [checkCall],
      });

    it('removes a finding the code contradicts, and says so', async () => {
      const out = await review(ok(...two), answer('refuted', 'supported'));
      if (out.kind !== 'ran') throw new Error('did not run');
      expect(out.findings.map((f) => f.title)).toEqual(['Second']);
      expect(out.checks).toEqual({ confirmed: 1, unconfirmed: 0, withdrawn: 1 });
      expect(out.dropped).toContain('finding First: withdrawn after a second look');
    });

    it('keeps one it could not settle, but not as high: the severity is capped at medium', async () => {
      const out = await review(ok(...two), answer('unclear', 'unclear'));
      if (out.kind !== 'ran') throw new Error('did not run');
      expect(out.findings.map((f) => [f.title, f.severity, f.check])).toEqual([
        ['First', 'medium', 'unconfirmed'],
        ['Second', 'medium', 'unconfirmed'],
      ]);
      expect(out.checks.unconfirmed).toBe(2);
    });

    it('does not raise a low severity when it caps', async () => {
      const out = await review(ok(item({ severity: 'low' })), answer('unclear'));
      expect(out.kind === 'ran' && out.findings[0]?.severity).toBe('low');
    });

    it('keeps the model’s severity for one the code supports', async () => {
      const out = await review(ok(...two), answer('supported', 'supported'));
      expect(out.kind === 'ran' && out.findings.map((f) => f.severity)).toEqual(['high', 'medium']);
    });

    it('treats a checker that is refused or fails as unconfirmed, never as a pass', async () => {
      for (const unavailable of [
        { kind: 'no-model', reason: 'blocked-by-policy', calls: [] } as Checked,
        { kind: 'failed', code: 'AGENT_ANSWER_INVALID', calls: [checkCall] } as Checked,
      ]) {
        const out = await review(ok(item()), () => unavailable);
        if (out.kind !== 'ran') throw new Error('did not run');
        expect(out.findings[0]).toMatchObject({ severity: 'medium', check: 'unconfirmed' });
        expect(out.calls).toHaveLength(1 + unavailable.calls.length);
      }
    });

    it('treats a report the checker leaves out as unconfirmed, and ignores answers for ids it was not sent', async () => {
      const out = await review(ok(...two), () => ({
        kind: 'ok',
        value: {
          checks: [
            { id: 'r9', check: 'refuted', reason: 'x' },
            { id: 'r1', check: 'supported', reason: 'x' },
          ],
        },
        calls: [checkCall],
      }));
      if (out.kind !== 'ran') throw new Error('did not run');
      expect(out.findings.map((f) => f.check)).toEqual(['confirmed', 'unconfirmed']);
    });

    it('answers for the first id it gives when it gives one twice', async () => {
      const out = await review(ok(item()), () => ({
        kind: 'ok',
        value: {
          checks: [
            { id: 'r1', check: 'refuted', reason: 'x' },
            { id: 'r1', check: 'supported', reason: 'y' },
          ],
        },
        calls: [checkCall],
      }));
      expect(out.kind === 'ran' && out.findings).toEqual([]);
    });

    it('sees the code around the line and the claim, as the PR repo, in its own call', async () => {
      const { runner, checkerSaw } = runnerOf(ok(item()));
      await reviewRepo(runner, { repoId: 'host', criteria: 'Be strict.', files, localOnly: true });
      expect(checkerSaw).toHaveLength(1);
      expect(checkerSaw[0]?.repo).toEqual({ localOnly: true });
      expect(checkerSaw[0]?.data).toHaveLength(1);
      const text = checkerSaw[0]?.data[0]?.text ?? '';
      expect(text).toContain('File src/a.ts, line 11.');
      expect(text).toContain('Title: Token logged');
      expect(text).toContain('   11 | +added one');
      expect(text).toContain('   10 |  keep');
    });

    it('is not asked when there is nothing to check', async () => {
      const { runner, checkerSaw } = runnerOf(ok());
      await reviewRepo(runner, { repoId: 'host', criteria: 'x', files, localOnly: false });
      expect(checkerSaw).toEqual([]);
    });

    it('checks only as many reports as the window takes, the rest unconfirmed', async () => {
      const out = await review(ok(...two), undefined, { room: 3_500 });
      if (out.kind !== 'ran') throw new Error('did not run');
      expect(out.findings.map((f) => f.check)).toEqual(['confirmed', 'unconfirmed']);
    });
  });
});
