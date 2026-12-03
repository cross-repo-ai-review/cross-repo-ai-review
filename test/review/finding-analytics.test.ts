import { describe, expect, it } from 'vitest';
import { CONTRACT_KINDS } from '../../src/extractors/contracts/contract.js';
import {
  confidenceOf,
  kindOfContractId,
  OUTCOMES,
  stageOf,
  STAGES,
} from '../../src/review/finding-analytics.js';

const use = { repo: 'cart', path: 'src/a.ts', line: 1, verdict: 'breaks-now' as const };

describe('the stage a break would hit', () => {
  it('knows every contract kind, so a new kind cannot be left without a stage', () => {
    for (const kind of CONTRACT_KINDS) {
      const stage = stageOf({ contractId: `host:${kind}:Name` });
      expect(stage, kind).toBeDefined();
      expect(STAGES).toContain(stage);
    }
  });

  it.each([
    ['component', 'consumer-build'],
    ['package', 'consumer-build'],
    ['type', 'consumer-build'],
    ['db-column', 'deploy'],
    ['env-var', 'deploy'],
    ['config-key', 'deploy'],
    ['federation-module', 'runtime'],
    ['http-endpoint', 'runtime'],
    ['event', 'runtime'],
  ])('puts a %s on %s', (kind, stage) => {
    expect(stageOf({ contractId: `host:${kind}:Name` })).toBe(stage);
  });

  it('finds the kind with or without a package, and with a colon escaped in the name', () => {
    expect(kindOfContractId('host:component:Card')).toBe('component');
    expect(kindOfContractId('host:packages/ui:component:Card')).toBe('component');
    expect(kindOfContractId('api:http-endpoint:GET /users/%3Aid')).toBe('http-endpoint');
  });

  it('has no stage for a finding about no contract, or an id it cannot read', () => {
    expect(stageOf({})).toBeUndefined();
    expect(stageOf({ contractId: 'host:./ui#Card' })).toBeUndefined();
  });
});

describe('how sure a finding is', () => {
  it('is high when verified with a use found in code, and possible otherwise', () => {
    expect(confidenceOf({ consumers: [use] }, true)).toBe('high');
    expect(confidenceOf({ consumers: [use] }, false)).toBe('possible');
    expect(confidenceOf({ consumers: [] }, true)).toBe('possible');
  });

  it('never says proven, because no sandboxed type-check exists yet', () => {
    for (const verified of [true, false])
      for (const consumers of [[], [use]])
        expect(confidenceOf({ consumers }, verified)).not.toBe('proven');
  });
});

describe('outcomes', () => {
  it('lists the architecture’s four, with the ones a PR close and a carried finding need', () => {
    expect([...OUTCOMES].sort()).toEqual(
      [
        'open',
        'fixed',
        'overridden',
        'dismissed',
        'merged_unresolved',
        'closed_unmerged',
        'superseded',
      ].sort(),
    );
  });
});
