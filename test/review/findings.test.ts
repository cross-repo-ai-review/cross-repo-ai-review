import { describe, expect, it } from 'vitest';
import type { ImpactReport } from '../../src/brain/impact.js';
import {
  agentFindingSchema,
  checkEvidence,
  evidenceOf,
  fingerprintOf,
  keepEvidenced,
  MAX_FINDINGS,
  readFindings,
  type AgentFinding,
} from '../../src/review/findings.js';

const CONTRACT = 'host:./ui#Card';

const finding = (over: Record<string, unknown> = {}): AgentFinding =>
  agentFindingSchema.parse({
    category: 'cross_repo_breaking',
    severity: 'high',
    title: 'Card is no longer exported, still used by cart',
    contractId: CONTRACT,
    provider: { repo: 'host', path: 'src/ui.jsx', line: 12 },
    consumers: [{ repo: 'cart', path: 'src/App.jsx', line: 3, verdict: 'breaks-now' }],
    reason: 'The export was removed.',
    ...over,
  });

/** The parts of an impact report the evidence is built from. */
const report = {
  changes: [
    {
      contractId: CONTRACT,
      before: { location: { path: 'src/ui.jsx', line: 12 } },
      consumers: [
        { repo: 'cart', usages: [{ path: 'src/App.jsx', line: 3 }] },
        { repo: 'account', usages: [{ path: 'src/Home.jsx', line: 9 }] },
      ],
      transitive: [{ repo: 'catalog', usages: [{ path: 'src/Page.jsx', line: 5 }] }],
    },
  ],
} as unknown as Pick<ImpactReport, 'changes'>;
const evidence = evidenceOf('host', report, new Set(['src/ui.jsx', 'src/util.js']));

describe('finding schema', () => {
  it('accepts the architecture’s example shape and fills the empty lists', () => {
    const f = finding({ consumers: undefined });
    expect(f.consumers).toEqual([]);
    expect(f.fixes).toEqual([]);
  });

  it('rejects keys it does not know, so a prompt cannot widen the schema', () => {
    expect(agentFindingSchema.safeParse({ ...finding(), githubCommentId: 5 }).success).toBe(false);
    expect(
      agentFindingSchema.safeParse({
        ...finding(),
        provider: { repo: 'host', path: 'a', line: 1, extra: true },
      }).success,
    ).toBe(false);
  });

  it('takes a side for the provider line, and only base or head', () => {
    expect(
      finding({ provider: { repo: 'host', path: 'a', line: 1, side: 'base' } }).provider.side,
    ).toBe('base');
    expect(finding().provider.side).toBeUndefined();
    expect(
      agentFindingSchema.safeParse({
        ...finding(),
        provider: { repo: 'host', path: 'a', line: 1, side: 'left' },
      }).success,
    ).toBe(false);
  });

  it('takes the model’s note on a use, only in the form a note has, and not as a verdict', () => {
    const consumers = [
      {
        repo: 'cart',
        path: 'a',
        line: 1,
        verdict: 'at-risk',
        ai: { assessment: 'safe', reason: 'fine' },
      },
    ];
    expect(finding({ consumers }).consumers[0]?.ai).toEqual({ assessment: 'safe', reason: 'fine' });
    const checked = [
      { ...consumers[0], ai: { assessment: 'safe', reason: 'fine', check: 'confirmed' } },
    ];
    expect(finding({ consumers: checked }).consumers[0]?.ai?.check).toBe('confirmed');
    for (const ai of [
      { assessment: 'breaks-now', reason: 'x' },
      { assessment: 'safe', reason: '' },
      { assessment: 'safe', reason: 'x'.repeat(401) },
      { assessment: 'safe', reason: 'x', verdict: 'safe' },
      { assessment: 'safe', reason: 'x', check: 'verified' },
    ])
      expect(
        agentFindingSchema.safeParse({ ...finding(), consumers: [{ ...consumers[0], ai }] })
          .success,
        JSON.stringify(ai),
      ).toBe(false);
  });

  it('rejects a multi-line title, a bad severity or verdict, line 0, and oversized text', () => {
    for (const bad of [
      { title: 'one\ntwo' },
      { severity: 'critical' },
      { consumers: [{ repo: 'cart', path: 'a', line: 3, verdict: 'safe' }] },
      { provider: { repo: 'host', path: 'a', line: 0 } },
      { reason: 'x'.repeat(2_001) },
      { fixes: [{ repo: 'host', kind: 'rewrite', snippet: 's' }] },
    ])
      expect(
        agentFindingSchema.safeParse({ ...finding(), ...bad }).success,
        JSON.stringify(bad),
      ).toBe(false);
  });
});

describe('readFindings', () => {
  it('keeps the good findings and reports each bad one, without losing the rest', () => {
    const { findings, rejected } = readFindings([
      finding(),
      { nonsense: true },
      finding({ title: 'Other' }),
    ]);
    expect(findings.map((f) => f.title)).toEqual([finding().title, 'Other']);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toMatch(/^finding 1:/);
  });

  it('rejects an answer that is not a list, and reads only the first MAX_FINDINGS', () => {
    expect(readFindings({ findings: [] })).toEqual({
      findings: [],
      rejected: ['the answer is not a list'],
    });
    const many = readFindings(Array.from({ length: MAX_FINDINGS + 5 }, () => finding()));
    expect(many.findings).toHaveLength(MAX_FINDINGS);
    expect(many.rejected.join()).toContain(`first ${MAX_FINDINGS}`);
  });
});

describe('fingerprint', () => {
  it('stays the same when lines, consumers, reason and severity change between pushes', () => {
    const next = finding({
      severity: 'medium',
      reason: 'Reworded.',
      provider: { repo: 'host', path: 'src/ui.jsx', line: 40 },
      consumers: [{ repo: 'account', path: 'src/Home.jsx', line: 9, verdict: 'at-risk' }],
    });
    expect(fingerprintOf(next)).toBe(fingerprintOf(finding()));
  });

  it('differs by contract, file, category and repo', () => {
    const base = fingerprintOf(finding());
    expect(fingerprintOf(finding({ contractId: 'host:./ui#Button' }))).not.toBe(base);
    expect(
      fingerprintOf(finding({ provider: { repo: 'host', path: 'src/b.jsx', line: 12 } })),
    ).not.toBe(base);
    expect(fingerprintOf(finding({ category: 'security' }))).not.toBe(base);
    expect(
      fingerprintOf(finding({ provider: { repo: 'cart', path: 'src/ui.jsx', line: 12 } })),
    ).not.toBe(base);
  });

  it('identifies an in-repo finding by its title, ignoring case and spacing', () => {
    const a = finding({ category: 'security', contractId: undefined, title: 'Token  logged ' });
    const b = finding({ category: 'security', contractId: undefined, title: 'token logged' });
    expect(fingerprintOf(a)).toBe(fingerprintOf(b));
    expect(
      fingerprintOf(finding({ category: 'security', contractId: undefined, title: 'other' })),
    ).not.toBe(fingerprintOf(a));
  });
});

describe('evidence check', () => {
  it('passes a finding about a changed contract that names real call sites, also transitive ones', () => {
    expect(checkEvidence(finding(), evidence)).toEqual({ ok: true });
    const wrapped = finding({
      consumers: [{ repo: 'catalog', path: 'src/Page.jsx', line: 5, verdict: 'at-risk' }],
    });
    expect(checkEvidence(wrapped, evidence)).toEqual({ ok: true });
  });

  it('does not compare verdicts: the analyser may judge a use differently from the scan', () => {
    const softer = finding({
      consumers: [{ repo: 'cart', path: 'src/App.jsx', line: 3, verdict: 'at-risk' }],
    });
    expect(checkEvidence(softer, evidence).ok).toBe(true);
  });

  it.each([
    [
      'another repo than the PR’s',
      { provider: { repo: 'cart', path: 'src/ui.jsx', line: 12 } },
      /PR's repo/,
    ],
    ['no contract', { contractId: undefined }, /names no contract/],
    ['a contract that did not change', { contractId: 'host:./ui#Other' }, /did not change/],
    [
      'a wrong provider line',
      { provider: { repo: 'host', path: 'src/ui.jsx', line: 13 } },
      /provider location/,
    ],
    [
      'a wrong provider file',
      { provider: { repo: 'host', path: 'src/x.jsx', line: 12 } },
      /provider location/,
    ],
    ['no consumer', { consumers: [] }, /names no consumer/],
    [
      'an invented call site',
      { consumers: [{ repo: 'cart', path: 'src/App.jsx', line: 4, verdict: 'breaks-now' }] },
      /no such use found: cart src\/App.jsx:4/,
    ],
    [
      'a real line in the wrong repo',
      { consumers: [{ repo: 'account', path: 'src/App.jsx', line: 3, verdict: 'breaks-now' }] },
      /no such use/,
    ],
  ])('drops a finding with %s', (_name, over, reason) => {
    const result = checkEvidence(finding(over), evidence);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(reason);
  });

  it('lets an in-repo finding point only into a file the PR changed', () => {
    const inRepo = (path: string) =>
      finding({
        category: 'security',
        contractId: undefined,
        consumers: [],
        provider: { repo: 'host', path, line: 7 },
      });
    expect(checkEvidence(inRepo('src/util.js'), evidence).ok).toBe(true);
    expect(checkEvidence(inRepo('src/untouched.js'), evidence)).toMatchObject({
      ok: false,
      reason: expect.stringContaining('not a file the PR changed') as string,
    });
  });

  it('splits a list into kept findings and dropped ones with their reasons', () => {
    const bad = finding({ contractId: 'host:./ui#Other' });
    const { kept, dropped } = keepEvidenced([finding(), bad], evidence);
    expect(kept).toEqual([finding()]);
    expect(dropped).toEqual([
      { finding: bad, reason: expect.stringContaining('did not change') as string },
    ]);
  });
});
