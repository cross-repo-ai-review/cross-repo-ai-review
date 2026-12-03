import { describe, expect, it } from 'vitest';
import { assembleRecommendedPrompt } from '../../../src/review/recommended-prompts/assemble.js';
import { loadBlocks } from '../../../src/review/recommended-prompts/library.js';
import { PROMPT_STACKS, addedPatch, plantedLines, type PromptCase } from './cases.js';
import { report, scoreCase, tally, type CaseRun, type Evaluation } from './score.js';

const ALL = PROMPT_STACKS.flatMap((s) => s.cases);
const problem: PromptCase = {
  id: 'p',
  kind: 'problem',
  title: 'a problem',
  path: 'a.ts',
  planted: ['bad()'],
  source: ['one', 'two', 'three', 'four', 'five', 'bad()', 'seven'].join('\n'),
};
const finding = (line: number) => ({ line, severity: 'high', category: 'security', title: 't' });

describe('the fixture pull requests of the prompt evaluation', () => {
  it('give every stack one problem, one safe change and one that tempts a false alarm', () => {
    expect(PROMPT_STACKS.length).toBeGreaterThanOrEqual(5);
    for (const stack of PROMPT_STACKS)
      expect(stack.cases.map((c) => c.kind).sort(), stack.id).toEqual([
        'problem',
        'safe',
        'tempting',
      ]);
  });

  it('have unique ids and a file of their own', () => {
    expect(new Set(ALL.map((c) => c.id)).size).toBe(ALL.length);
    for (const c of ALL) expect(c.source.trim().length, c.id).toBeGreaterThan(0);
  });

  it('plant exactly the lines they say, and only in a problem', () => {
    for (const c of ALL) {
      if (c.kind === 'problem') {
        expect(c.planted?.length, c.id).toBeGreaterThan(0);
        expect(
          plantedLines(c).length,
          `${c.id} plants a text that is not in the file exactly once`,
        ).toBe(c.planted?.length);
      } else expect(c.planted, c.id).toBeUndefined();
    }
  });

  it('do not tell the reviewer the answer', () => {
    for (const c of ALL)
      expect(c.source, c.id).not.toMatch(
        /vulnerab|insecure|unsafe|exploit|injection|bug|todo|fixme/i,
      );
  });

  it("get a prompt from the hub's own blocks, the way the hub builds it", async () => {
    const blocks = await loadBlocks();
    for (const stack of PROMPT_STACKS) {
      const prompt = assembleRecommendedPrompt(stack.stack, blocks);
      expect(prompt, stack.id).toBeDefined();
      expect(prompt?.onlyGeneral, `${stack.id} only got the general blocks`).toBe(false);
      expect(prompt?.text.split('\n')[0], stack.id).toMatch(/recommended-prompt:/);
    }
  });

  it('give a patch with every line added, the way the host gives a new file', () => {
    expect(addedPatch('a\nb')).toBe('@@ -0,0 +1,2 @@\n+a\n+b');
  });
});

describe('scoring one run', () => {
  it('finds a problem when a finding is within two lines of a planted line', () => {
    expect(scoreCase(problem, [finding(8)])).toEqual({ found: true, falseFindings: 0 });
    expect(scoreCase(problem, [finding(4)])).toEqual({ found: true, falseFindings: 0 });
  });

  it('misses a problem named three lines away, and counts that finding as false', () => {
    expect(scoreCase(problem, [finding(9)])).toEqual({ found: false, falseFindings: 1 });
    expect(scoreCase(problem, [])).toEqual({ found: false, falseFindings: 0 });
  });

  it('counts the other findings of a run that found the problem as false', () => {
    expect(scoreCase(problem, [finding(6), finding(1), finding(2)])).toEqual({
      found: true,
      falseFindings: 2,
    });
  });

  it('counts every finding on a safe or tempting change as false', () => {
    for (const kind of ['safe', 'tempting'] as const) {
      const c = { ...problem, kind, planted: undefined };
      expect(scoreCase(c, [finding(6), finding(2)])).toEqual({ falseFindings: 2 });
      expect(scoreCase(c, [])).toEqual({ falseFindings: 0 });
    }
  });
});

const run = (over: Partial<CaseRun>): CaseRun => ({
  stackId: 'react',
  caseId: 'x',
  kind: 'problem',
  title: 'a case',
  ran: true,
  findings: [],
  falseFindings: 0,
  dropped: [],
  inputTokens: 10,
  outputTokens: 5,
  ms: 100,
  ...over,
});

describe('the tally and the report', () => {
  const results = [
    run({ kind: 'problem', found: true, findings: [finding(6), finding(1)], falseFindings: 1 }),
    run({ kind: 'problem', found: false }),
    run({ kind: 'safe' }),
    run({ kind: 'tempting', findings: [finding(3)], falseFindings: 1 }),
    run({ kind: 'safe', ran: false, note: 'failed: X' }),
  ];

  it('counts what ran, what was found and what was falsely flagged, and leaves out a run that did not run', () => {
    expect(tally(results)).toEqual({
      ran: 4,
      notRun: 1,
      problems: 2,
      problemsFound: 1,
      cleanRuns: 2,
      cleanWithFinding: 1,
      falseFindings: 2,
      findingsTotal: 3,
      findingsMax: 2,
    });
  });

  it('reports each stack, every pull request, and says it is not a bar', () => {
    const evaluation: Evaluation = {
      model: 'm',
      date: '2026-11-24',
      runs: 1,
      window: 8000,
      maxFindings: 10,
      prompts: [{ stackId: 'react', marker: '<!-- marker -->', chars: 900, leftOut: ['b'] }],
      results,
    };
    const text = report(evaluation);
    expect(text).toContain('| react | 900 characters | 1 of 2 | 1 of 2 | 2 | 0.8, 2 | 1 |');
    expect(text).toContain('MISSED');
    expect(text).toContain('FALSE ALARM');
    expect(text).toContain('NOT RUN');
    expect(text).toContain('left out to fit: b');
    expect(text).toContain('not as a rate and not as a bar');
  });
});
