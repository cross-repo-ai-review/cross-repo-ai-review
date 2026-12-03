import { describe, expect, it } from 'vitest';
import { VERDICTS, type Verdict } from '../../src/brain/impact.js';
import { FAIL_ON_VALUES } from '../../src/config/gate-values.js';
import type { AgentFinding } from '../../src/review/findings.js';
import {
  decideGate,
  FAIL_ON_VERDICT,
  NEVER_FAILS,
  type GateSettings,
} from '../../src/review/gate.js';

const gate = (over: Partial<GateSettings> = {}): GateSettings => ({
  mode: 'blocking',
  failOn: ['breaks_now', 'inrepo_high'],
  atRisk: 'warn',
  staleBrain: 'use_last_good',
  timeoutMinutes: 15,
  onTimeout: 'open',
  overrideLabel: 'cross-repo-ack',
  ...over,
});
const finding = (over: Partial<AgentFinding>): AgentFinding => ({
  category: 'static',
  severity: 'high',
  title: 'A finding',
  provider: { repo: 'host', path: 'src/a.ts', line: 1 },
  consumers: [],
  reason: 'Because.',
  fixes: [],
  ...over,
});
const decide = (verdict: Verdict, g = gate(), findings: AgentFinding[] = []) =>
  decideGate({ verdict, findings, gate: g });

describe('the gate decision', () => {
  describe('by the verdict of the scan', () => {
    it.each([
      ['breaks-now', {}, 'failure', ['breaks_now']],
      ['breaks-on-upgrade', {}, 'neutral', []],
      ['at-risk', {}, 'neutral', []],
      ['breaks-tests', {}, 'neutral', []],
      ['safe', {}, 'success', []],
      ['breaks-on-upgrade', { failOn: ['breaks_on_upgrade'] }, 'failure', ['breaks_on_upgrade']],
      ['at-risk', { failOn: ['at_risk'] }, 'failure', ['at_risk']],
      ['at-risk', { atRisk: 'fail' }, 'failure', ['at_risk']],
      ['at-risk', { atRisk: 'warn' }, 'neutral', []],
      ['breaks-now', { failOn: [] }, 'neutral', []],
    ] as const)('%s with %j ends %s', (verdict, over, conclusion, failing) => {
      const d = decide(verdict, gate(over));
      expect(d.conclusion).toBe(conclusion);
      expect(d.failing).toEqual(failing);
      expect(d.wouldBlock).toBe(failing.length > 0);
    });

    it('can never fail on a use in a test or a story, whatever is listed', () => {
      const all = gate({ failOn: [...FAIL_ON_VALUES], atRisk: 'fail' });
      expect(decide('breaks-tests', all)).toMatchObject({ failing: [], wouldBlock: false });
      expect(decide('safe', all)).toMatchObject({ failing: [], conclusion: 'success' });
    });
  });

  describe('by mode', () => {
    it('says what a blocking repo would do, in an advisory repo too, but never fails the check there', () => {
      const d = decide('breaks-now', gate({ mode: 'advisory' }));
      expect(d.wouldBlock).toBe(true);
      expect(d.failing).toEqual(['breaks_now']);
      expect(d.conclusion).toBe('neutral');
    });

    it('ends a clean advisory review as success and a hit one as neutral, as the check does now', () => {
      expect(decide('safe', gate({ mode: 'advisory' })).conclusion).toBe('success');
      expect(decide('at-risk', gate({ mode: 'advisory' })).conclusion).toBe('neutral');
    });
  });

  describe('by a finding about the repo’s own code', () => {
    const confirmed = finding({ check: 'confirmed' });

    it('fails on a high severity one that the second check confirmed', () => {
      expect(decide('safe', gate(), [confirmed])).toMatchObject({
        conclusion: 'failure',
        failing: ['inrepo_high'],
      });
    });

    it.each([
      ['unconfirmed', finding({ check: 'unconfirmed' })],
      ['never checked', finding({})],
      ['medium severity', finding({ check: 'confirmed', severity: 'medium' })],
      ['a cross-repo finding', finding({ check: 'confirmed', category: 'cross_repo_breaking' })],
      ['a conflict of two PRs', finding({ check: 'confirmed', category: 'pr_conflict' })],
    ])('does not fail on %s: that is advice, or not about the repo', (_name, f) => {
      expect(decide('safe', gate(), [f])).toMatchObject({ failing: [], wouldBlock: false });
    });

    it('does not fail on it when inrepo_high is not listed', () => {
      expect(decide('safe', gate({ failOn: ['breaks_now'] }), [confirmed]).wouldBlock).toBe(false);
    });

    it('reports every reason together', () => {
      expect(decide('breaks-now', gate(), [confirmed]).failing).toEqual([
        'breaks_now',
        'inrepo_high',
      ]);
    });
  });

  it('has a failOn value for every verdict that can fail a check, and names the ones that cannot', () => {
    const named = new Set<Verdict>(Object.values(FAIL_ON_VERDICT));
    for (const verdict of VERDICTS)
      expect(named.has(verdict) || NEVER_FAILS.includes(verdict), verdict).toBe(true);
    for (const value of FAIL_ON_VALUES)
      expect(value === 'inrepo_high' || value in FAIL_ON_VERDICT, value).toBe(true);
  });
});
