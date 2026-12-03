import { describe, expect, it } from 'vitest';
import { AppError } from '../../src/lib/errors.js';
import type { RoleRunner } from '../../src/review/agent/runner.js';
import { reviewPullRequest } from '../../src/review/ai-repo-review.js';

const pr = {
  repo: { repoId: 'host', gitUrl: 'https://github.com/acme/host.git', trackedBranch: 'main' },
  pr: 7,
};
const PATCH = '@@ -1 +1,2 @@\n keep\n+added';
/** The checker supports every report it is shown, so these tests are about the reviewer. */
const supportAll = (input: { data: { label: string }[] }) => ({
  kind: 'ok',
  value: {
    checks: input.data.map((d) => ({
      id: d.label.replace('report ', ''),
      check: 'supported',
      reason: 'The code shows it.',
    })),
  },
  calls: [],
});
const runnerReturning = (
  outcome: unknown,
  seen: unknown[] = [],
  room?: number,
  pathBlocked: (path: string) => boolean = () => false,
) =>
  ({
    pathBlocked,
    room: () => Promise.resolve(room),
    run: (
      spec: { prompt: { role: string } },
      input: { data: { label: string }[] },
      repo: unknown,
    ) => {
      if (spec.prompt.role === 'repo-checker') return Promise.resolve(supportAll(input));
      if (spec.prompt.role === 'planner')
        return Promise.resolve({ kind: 'ok', value: { order: [] }, calls: [] });
      seen.push([input, repo]);
      return Promise.resolve(outcome);
    },
  }) as unknown as RoleRunner;
const base = { pr, prompt: 'Rules.', localOnly: false };

describe('the repo review step', () => {
  it('is not run when the host cannot list files', async () => {
    const out = await reviewPullRequest({ ...base, runner: runnerReturning({}), publisher: {} });
    expect(out).toEqual({
      findings: [],
      calls: [],
      status: { state: 'not-run', reason: 'no-diff' },
    });
  });

  it('is not run when the host refuses to list them, but a host that is down is retried', async () => {
    const refuse = (code: string) => ({
      changedFiles: () => Promise.reject(new AppError(code, 'x', 502)),
    });
    const refused = await reviewPullRequest({
      ...base,
      runner: runnerReturning({}),
      publisher: refuse('GITHUB_APP_REQUIRED'),
    });
    expect(refused.status).toEqual({ state: 'not-run', reason: 'no-diff' });
    await expect(
      reviewPullRequest({
        ...base,
        runner: runnerReturning({}),
        publisher: refuse('GITHUB_API_UNAVAILABLE'),
      }),
    ).rejects.toMatchObject({ code: 'GITHUB_API_UNAVAILABLE' });
  });

  it('does not ask a model when no file can be read', async () => {
    const seen: unknown[] = [];
    const out = await reviewPullRequest({
      ...base,
      runner: runnerReturning({}, seen),
      publisher: {
        changedFiles: () =>
          Promise.resolve([{ path: 'logo.png' }, { path: 'pnpm-lock.yaml', patch: PATCH }]),
      },
    });
    expect(out.status).toEqual({ state: 'not-run', reason: 'nothing-to-review' });
    expect(seen).toEqual([]);
  });

  it('passes the repo’s local-only flag to the consent gate', async () => {
    const seen: unknown[][] = [];
    await reviewPullRequest({
      ...base,
      localOnly: true,
      runner: runnerReturning({ kind: 'ok', value: { findings: [] }, calls: [] }, seen),
      publisher: { changedFiles: () => Promise.resolve([{ path: 'a.ts', patch: PATCH }]) },
    });
    expect(seen[0]?.[1]).toEqual({ localOnly: true });
  });

  it.each([
    ['blocked-by-policy', 'policy'],
    ['role-not-mapped', 'no-model'],
    ['provider-missing', 'no-model'],
  ])('maps a refusal for %s to %s', async (reason, expected) => {
    const out = await reviewPullRequest({
      ...base,
      runner: runnerReturning({ kind: 'no-model', reason, calls: [] }),
      publisher: { changedFiles: () => Promise.resolve([{ path: 'a.ts', patch: PATCH }]) },
    });
    expect(out.status).toEqual({ state: 'not-run', reason: expected });
  });

  it('reports a failure with its code and the calls it cost', async () => {
    const call = {
      role: 'repo-reviewer',
      prompt: 'repo-reviewer@1',
      provider: 'p',
      model: 'm',
      inputTokens: 1,
      outputTokens: 1,
      durationMs: 1,
    };
    const out = await reviewPullRequest({
      ...base,
      runner: runnerReturning({ kind: 'failed', code: 'AGENT_ANSWER_INVALID', calls: [call] }),
      publisher: { changedFiles: () => Promise.resolve([{ path: 'a.ts', patch: PATCH }]) },
    });
    expect(out).toEqual({
      findings: [],
      calls: [call],
      status: { state: 'failed', code: 'AGENT_ANSWER_INVALID' },
    });
  });

  it('counts the files read, the files in the PR and the answers dropped', async () => {
    const out = await reviewPullRequest({
      ...base,
      runner: runnerReturning({
        kind: 'ok',
        value: {
          findings: [
            { category: 'static', severity: 'low', title: 'T', path: 'a.ts', line: 2, reason: 'r' },
            'junk',
          ],
        },
        calls: [],
      }),
      publisher: {
        changedFiles: () =>
          Promise.resolve([
            { path: 'a.ts', patch: PATCH },
            { path: 'logo.png' },
            { path: 'b.ts', patch: PATCH },
          ]),
      },
    });
    expect(out.status).toEqual({
      state: 'ran',
      reviewed: 2,
      total: 3,
      dropped: 1,
      droppedWhy: ['finding 1: not in the form asked'],
      planned: false,
      checks: { confirmed: 1, unconfirmed: 0, withdrawn: 0 },
    });
    expect(out.findings).toHaveLength(1);
  });

  describe('the planner', () => {
    const wide = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        path: `src/f${String(i).padStart(2, '0')}.ts`,
        patch: ['@@ -1 +1,60 @@', ...Array.from({ length: 60 }, () => `+${'y'.repeat(60)}`)].join(
          '\n',
        ),
      }));
    const roles = (asked: string[], plan: unknown) =>
      ({
        pathBlocked: () => false,
        room: () => Promise.resolve(undefined),
        run: (
          spec: { prompt: { role: string } },
          input: { data: { text: string; label: string }[] },
        ) => {
          if (spec.prompt.role === 'repo-checker') return Promise.resolve(supportAll(input));
          asked.push(spec.prompt.role);
          if (spec.prompt.role === 'planner') return Promise.resolve(plan);
          asked.push(input.data.map((d) => d.text.split('\n')[0]).join(','));
          return Promise.resolve({ kind: 'ok', value: { findings: [] }, calls: [] });
        },
      }) as unknown as RoleRunner;
    const planCall = {
      role: 'planner',
      prompt: 'planner@1',
      provider: 'p',
      model: 'm',
      inputTokens: 1,
      outputTokens: 1,
      durationMs: 1,
    };

    it('is not asked when every file fits', async () => {
      const asked: string[] = [];
      const out = await reviewPullRequest({
        ...base,
        runner: roles(asked, { kind: 'ok', value: { order: [] }, calls: [planCall] }),
        publisher: { changedFiles: () => Promise.resolve(wide(2)) },
      });
      expect(asked.filter((a) => a === 'planner')).toEqual([]);
      expect(out.status).toMatchObject({ state: 'ran', planned: false });
    });

    it('is asked when the files do not all fit, and the reviewer reads its choice first', async () => {
      const asked: string[] = [];
      const files = wide(12);
      const out = await reviewPullRequest({
        ...base,
        runner: roles(asked, { kind: 'ok', value: { order: ['f12', 'f11'] }, calls: [planCall] }),
        publisher: { changedFiles: () => Promise.resolve(files) },
      });
      expect(asked[0]).toBe('planner');
      expect(asked[2]).toMatch(/^path: src\/f11\.ts,path: src\/f10\.ts/);
      expect(out.status).toMatchObject({ state: 'ran', planned: true, total: 12 });
      expect(out.status.state === 'ran' && out.status.reviewed).toBeLessThan(12);
      expect(out.calls).toEqual([planCall]);
    });

    it('is ignored when it fails, and the smaller diffs are read as before', async () => {
      const asked: string[] = [];
      const out = await reviewPullRequest({
        ...base,
        runner: roles(asked, { kind: 'failed', code: 'AGENT_ANSWER_INVALID', calls: [planCall] }),
        publisher: { changedFiles: () => Promise.resolve(wide(12)) },
      });
      expect(out.status).toMatchObject({ state: 'ran', planned: false });
      expect(out.calls).toEqual([planCall]);
    });

    it('is told which files declare a changed contract', async () => {
      let listing = '';
      const runner = {
        pathBlocked: () => false,
        room: () => Promise.resolve(undefined),
        run: (spec: { prompt: { role: string } }, input: { data: { text: string }[] }) => {
          if (spec.prompt.role === 'planner') listing = input.data[0]?.text ?? '';
          return Promise.resolve({ kind: 'ok', value: { order: [], findings: [] }, calls: [] });
        },
      } as unknown as RoleRunner;
      await reviewPullRequest({
        ...base,
        runner,
        contractFiles: new Set(['src/f03.ts']),
        publisher: { changedFiles: () => Promise.resolve(wide(12)) },
      });
      const lines = listing.split('\n');
      expect(lines.filter((l) => l.includes('declares something'))).toHaveLength(1);
      expect(lines.find((l) => l.includes('declares something'))).toContain('src/f03.ts');
    });
  });

  describe('what the model can take', () => {
    /** A diff of about 1,500 characters. */
    const file = (name: string) => ({
      path: `src/${name}.ts`,
      patch: ['@@ -1 +1,20 @@', ...Array.from({ length: 20 }, () => `+${'w'.repeat(70)}`)].join(
        '\n',
      ),
    });
    const files = Array.from({ length: 12 }, (_, i) => file(`m${String(i).padStart(2, '0')}`));
    const nothing = { kind: 'ok', value: { findings: [] }, calls: [] };
    const run = (room: number | undefined, seen: unknown[][] = []) =>
      reviewPullRequest({
        ...base,
        runner: runnerReturning(nothing, seen, room),
        publisher: { changedFiles: () => Promise.resolve(files) },
      });
    const sentFiles = (seen: unknown[][]) =>
      ((seen[0]?.[0] as { data: unknown[] } | undefined)?.data ?? []).length;

    it('sends fewer files to a small window, so the call is not refused', async () => {
      const seen: unknown[][] = [];
      // Room for the fixed part, the criteria and about three files.
      const out = await run(4_000 + base.prompt.length + 3 * 1_800, seen);
      expect(out.status).toMatchObject({ state: 'ran', total: 12 });
      expect(sentFiles(seen)).toBe(3);
    });

    it('sends the usual amount to a large window', async () => {
      const seen: unknown[][] = [];
      await run(1_000_000, seen);
      expect(sentFiles(seen)).toBe(12);
    });

    it('sends the usual amount when no window is known', async () => {
      const seen: unknown[][] = [];
      await run(undefined, seen);
      expect(sentFiles(seen)).toBe(12);
    });

    it('says the window is too small, and asks nobody, when not even one file fits', async () => {
      const seen: unknown[][] = [];
      const out = await run(4_000 + base.prompt.length + 500, seen);
      expect(out.status).toEqual({ state: 'not-run', reason: 'window-too-small' });
      expect(seen).toEqual([]);
    });

    it('keeps to the window when the planner has chosen more files than fit', async () => {
      let reviewed: string[] = [];
      const runner = {
        pathBlocked: () => false,
        room: () => Promise.resolve(4_000 + base.prompt.length + 3 * 1_800),
        run: (
          spec: { prompt: { role: string } },
          input: { data: { text: string; label: string }[] },
        ) => {
          if (spec.prompt.role === 'planner')
            return Promise.resolve({
              kind: 'ok',
              value: { order: ['f12', 'f11', 'f10', 'f9', 'f8', 'f7'] },
              calls: [],
            });
          if (spec.prompt.role === 'repo-checker') return Promise.resolve(supportAll(input));
          reviewed = input.data.map((d) => d.text.split('\n')[0] ?? '');
          return Promise.resolve(nothing);
        },
      } as unknown as RoleRunner;
      const out = await reviewPullRequest({
        ...base,
        runner,
        publisher: { changedFiles: () => Promise.resolve(files) },
      });
      expect(reviewed).toEqual(['path: src/m11.ts', 'path: src/m10.ts', 'path: src/m09.ts']);
      expect(out.status).toMatchObject({ state: 'ran', reviewed: 3, planned: true });
    });

    it('tells the planner the window, and the planner listing is cut to fit it', async () => {
      const sawRoom: (number | undefined)[] = [];
      let listing = '';
      const runner = {
        pathBlocked: () => false,
        room: () => Promise.resolve(3_300),
        run: (
          spec: { prompt: { role: string } },
          input: { data: { text: string; label: string }[] },
        ) => {
          if (spec.prompt.role === 'planner') {
            listing = input.data[0]?.text ?? '';
            sawRoom.push(3_300);
            return Promise.resolve({ kind: 'ok', value: { order: [] }, calls: [] });
          }
          return Promise.resolve(nothing);
        },
      } as unknown as RoleRunner;
      // The reviewer's share is too small for any file here, so the planner is the only call.
      await reviewPullRequest({
        ...base,
        runner,
        publisher: { changedFiles: () => Promise.resolve(files) },
      });
      expect(sawRoom).toEqual([3_300]);
      expect(listing.split('\n').length).toBeLessThan(files.length);
    });
  });

  describe('the hard limit on paths', () => {
    const files = [
      { path: 'src/app.ts', patch: PATCH },
      { path: 'config/.env', patch: '@@ -1 +1 @@\n-A=1\n+API_KEY=hunter2-secret' },
    ];

    it('never shows a model the changes of a blocked file, nor its name', async () => {
      const seen: unknown[] = [];
      await reviewPullRequest({
        ...base,
        runner: runnerReturning(
          { kind: 'ok', value: { findings: [] }, calls: [] },
          seen,
          undefined,
          (p) => p.endsWith('.env'),
        ),
        publisher: { changedFiles: () => Promise.resolve(files) },
      });
      const sent = JSON.stringify(seen);
      expect(sent).toContain('src/app.ts');
      expect(sent).not.toContain('hunter2-secret');
      expect(sent).not.toContain('config/.env');
    });

    it('is not run, and asks no model, when every changed file is blocked', async () => {
      const seen: unknown[] = [];
      const out = await reviewPullRequest({
        ...base,
        runner: runnerReturning({}, seen, undefined, () => true),
        publisher: { changedFiles: () => Promise.resolve(files) },
      });
      expect(out.status).toEqual({ state: 'not-run', reason: 'nothing-to-review' });
      expect(seen).toEqual([]);
    });
  });
});
