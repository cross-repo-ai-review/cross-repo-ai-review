import { describe, expect, it } from 'vitest';
import { gateOf } from '../../src/repo-config/gate.js';
import type { RepoConfigDoc } from '../../src/repo-config/store.js';
import type { GateSettings } from '../../src/review/gate.js';

const platform: GateSettings = {
  mode: 'advisory',
  failOn: ['breaks_now', 'inrepo_high'],
  atRisk: 'warn',
  staleBrain: 'use_last_good',
  timeoutMinutes: 15,
  onTimeout: 'open',
  overrideLabel: 'cross-repo-ack',
};
const file = (
  values: Record<string, unknown>,
  state: 'valid' | 'invalid' = 'valid',
): RepoConfigDoc => ({
  file: { state, commitSha: 'a'.repeat(40), readAt: new Date(), errors: [], warnings: [], values },
});
const override = (values: Record<string, unknown>): NonNullable<RepoConfigDoc['override']> => ({
  values,
  updatedAt: new Date(),
  updatedBy: 'user:a',
});

describe('the gate a review of a repo runs under', () => {
  it('is the platform’s when the repo says nothing', () => {
    expect(gateOf({}, platform)).toEqual(platform);
  });

  it('takes the repo file over the platform and the admin’s override over the file, key by key', () => {
    const doc: RepoConfigDoc = {
      ...file({ 'gate.mode': 'blocking', 'gate.atRisk': 'fail', 'gate.failOn': ['at_risk'] }),
      override: override({ 'gate.mode': 'advisory', 'gate.overrideLabel': 'ack' }),
    };
    expect(gateOf(doc, platform)).toEqual({
      mode: 'advisory',
      failOn: ['at_risk'],
      atRisk: 'fail',
      staleBrain: 'use_last_good',
      timeoutMinutes: 15,
      onTimeout: 'open',
      overrideLabel: 'ack',
    });
  });

  it('reads the wait for a verdict and what happens then like the other settings, as numbers and words', () => {
    const doc: RepoConfigDoc = {
      ...file({ 'gate.timeoutMinutes': 45, 'gate.onTimeout': 'closed' }),
      override: override({ 'gate.timeoutMinutes': 5 }),
    };
    expect(gateOf(doc, platform)).toMatchObject({ timeoutMinutes: 5, onTimeout: 'closed' });
    expect(gateOf({}, { ...platform, timeoutMinutes: 60 }).timeoutMinutes).toBe(60);
  });

  it('falls back when a stored wait is not a number in range', () => {
    const doc: RepoConfigDoc = {
      override: override({ 'gate.timeoutMinutes': 'soon', 'gate.onTimeout': 'shut' }),
    };
    expect(gateOf(doc, platform)).toMatchObject({ timeoutMinutes: 15, onTimeout: 'open' });
    expect(
      gateOf({ override: override({ 'gate.timeoutMinutes': 999 }) }, platform).timeoutMinutes,
    ).toBe(15);
  });

  it('does not use a repo file that has errors', () => {
    expect(gateOf(file({ 'gate.mode': 'blocking' }, 'invalid'), platform).mode).toBe('advisory');
  });

  it('falls back to the next layer for a stored value that is not valid, and leaves out an unknown failOn value', () => {
    const doc: RepoConfigDoc = {
      ...file({ 'gate.mode': 'blocking' }),
      override: override({ 'gate.mode': 'strict', 'gate.failOn': ['breaks_now', 'made_up'] }),
    };
    const gate = gateOf(doc, platform);
    expect(gate.mode).toBe('blocking');
    // The whole list is refused by the registry, so the file's, then the platform's, applies.
    expect(gate.failOn).toEqual(['breaks_now', 'inrepo_high']);
  });

  it('follows a change of the platform’s value at once, for a setting the repo does not set', () => {
    const doc: RepoConfigDoc = file({ 'gate.mode': 'blocking' });
    expect(gateOf(doc, { ...platform, atRisk: 'fail' }).atRisk).toBe('fail');
  });
});
