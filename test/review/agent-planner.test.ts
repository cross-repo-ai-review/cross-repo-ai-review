import { describe, expect, it } from 'vitest';
import {
  MAX_PLANNED_FILES,
  MAX_PLANNED_LISTING,
  planReview,
  type PlanFile,
} from '../../src/review/agent/planner.js';
import type { RoleRunner } from '../../src/review/agent/runner.js';

const call = {
  role: 'planner',
  prompt: 'planner@1',
  provider: 'p',
  model: 'm',
  inputTokens: 1,
  outputTokens: 1,
  durationMs: 1,
};
const files: PlanFile[] = [
  { path: 'src/a.ts', size: 100, holdsContract: false },
  { path: 'src/b.ts', size: 200, holdsContract: true },
  { path: 'src/c.ts', size: 300, holdsContract: false },
];
const plan = async (
  outcome: unknown,
  list: PlanFile[] = files,
  localOnly = false,
  room?: number,
  criteria = 'Rules.',
) => {
  const seen: unknown[][] = [];
  const runner = {
    run: (spec: unknown, input: unknown, repo: unknown) => {
      seen.push([spec, input, repo]);
      return Promise.resolve(outcome);
    },
  } as unknown as RoleRunner;
  const out = await planReview(runner, {
    criteria,
    files: list,
    localOnly,
    ...(room !== undefined && { room }),
  });
  return { out, seen };
};
const ok = (...order: string[]) => ({ kind: 'ok', value: { order }, calls: [call] });

describe('the planner', () => {
  it('maps the ids it is given back to paths, in its order, and records the call', async () => {
    const { out } = await plan(ok('f3', 'f1'));
    expect(out).toEqual({ order: ['src/c.ts', 'src/a.ts'], calls: [call] });
  });

  it('shows names, sizes and which files declare a contract, never code, with the criteria as instructions', async () => {
    const { seen } = await plan(ok(), files, true);
    const [spec, input, repo] = seen[0] as [
      { prompt: { id: string }; providerRole: string },
      { criteria: string; task: string; data: { label: string; text: string }[] },
      unknown,
    ];
    expect(spec.prompt.id).toBe('planner@1');
    expect(spec.providerRole).toBe('reasoning');
    expect(input.criteria).toBe('Rules.');
    expect(input.data).toEqual([
      {
        label: 'changed files',
        text: [
          'f1 | src/a.ts | 100 characters of diff',
          'f2 | src/b.ts | 200 characters of diff | declares something other repositories use',
          'f3 | src/c.ts | 300 characters of diff',
        ].join('\n'),
      },
    ]);
    expect(repo).toEqual({ localOnly: true });
  });

  it.each([
    ['an id that was not listed', ['f9', 'f1'], ['src/a.ts']],
    ['an id with another shape', ['src/c.ts', 'F1', 'f0', 'f01', '', 'f1x'], []],
    ['an id with spaces around it', [' f2 '], ['src/b.ts']],
    ['an id given twice', ['f2', 'f2', 'f1'], ['src/b.ts', 'src/a.ts']],
  ])('ignores %s', async (_name, order, expected) => {
    expect((await plan(ok(...order))).out.order).toEqual(expected);
  });

  it('puts at most the limit of files first', async () => {
    const many = Array.from({ length: 60 }, (_, i) => ({
      path: `f${String(i)}`,
      size: 1,
      holdsContract: false,
    }));
    const ids = many.map((_, i) => `f${String(i + 1)}`);
    expect((await plan(ok(...ids), many)).out.order).toHaveLength(MAX_PLANNED_FILES);
  });

  it('lists at most the limit of files, and cannot name one past it', async () => {
    const many = Array.from({ length: MAX_PLANNED_LISTING + 5 }, (_, i) => ({
      path: `p${String(i)}`,
      size: 1,
      holdsContract: false,
    }));
    const { out, seen } = await plan(ok(`f${String(MAX_PLANNED_LISTING + 1)}`), many);
    expect(out.order).toEqual([]);
    const text = (seen[0]?.[1] as { data: { text: string }[] }).data[0]?.text ?? '';
    expect(text.split('\n')).toHaveLength(MAX_PLANNED_LISTING);
  });

  it.each([
    [{ kind: 'no-model', reason: 'role-not-mapped', calls: [] }, []],
    [{ kind: 'failed', code: 'AGENT_ANSWER_INVALID', calls: [call] }, [call]],
  ])('is an empty plan when the model is refused or fails', async (outcome, calls) => {
    expect((await plan(outcome)).out).toEqual({ order: [], calls });
  });

  describe('the window', () => {
    const many = Array.from({ length: 50 }, (_, i) => ({
      path: `src/file${String(i).padStart(2, '0')}.ts`,
      size: 1,
      holdsContract: false,
    }));
    const listed = (seen: unknown[][]) =>
      ((seen[0]?.[1] as { data: { text: string }[] }).data[0]?.text ?? '').split('\n').length;

    it('cuts the listing to what the window takes after the instructions and the criteria', async () => {
      // 3,000 for the instructions, 6 for the criteria, and 93 per file listed (80 and the path).
      const { seen } = await plan(ok(), many, false, 3_006 + 10 * 93);
      expect(listed(seen)).toBe(10);
    });

    it('counts the length of the criteria, which are sent too', async () => {
      const room = 3_006 + 10 * 93;
      expect(listed((await plan(ok(), many, false, room, 'Rules.')).seen)).toBe(10);
      // 100 more characters of criteria leave room for two files fewer.
      expect(listed((await plan(ok(), many, false, room, 'R'.repeat(106))).seen)).toBe(8);
    });

    it('lists them all when the window is large, or unknown', async () => {
      expect(listed((await plan(ok(), many, false, 1_000_000)).seen)).toBe(50);
      expect(listed((await plan(ok(), many)).seen)).toBe(50);
    });

    it('does not ask when not even one file fits', async () => {
      const { out, seen } = await plan(ok('f1'), many, false, 3_000);
      expect(out).toEqual({ order: [], calls: [] });
      expect(seen).toEqual([]);
    });

    it('can name only the files it was shown', async () => {
      const { out } = await plan(ok('f50', 'f2'), many, false, 3_006 + 10 * 93);
      expect(out.order).toEqual(['src/file01.ts']);
    });
  });
});
