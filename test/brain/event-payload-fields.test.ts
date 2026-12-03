import { describe, expect, it } from 'vitest';
import { diffSignature, type ContractChange, type SignatureChange } from '../../src/brain/diff.js';
import type { ReverseIndexConsumer } from '../../src/brain/documents.js';
import { assessImpact } from '../../src/brain/impact.js';

const payload = (...fields: string[]) => ({ family: 'kafka', payload: { fields } });
const summary = (changes: SignatureChange[]) =>
  changes.map((c) => [c.severity, c.part, c.name, c.change].join(' '));

describe('the payload fields of an event', () => {
  it('breaks on a field that went away and leaves an added one safe', () => {
    expect(
      summary(diffSignature(payload('id', 'total', 'note'), payload('id', 'total', 'currency'))),
    ).toEqual(['safe payload-field currency added', 'breaking payload-field note removed']);
  });

  it('does not guess when one side does not name its fields', () => {
    expect(summary(diffSignature({ family: 'kafka' }, payload('id')))).toEqual([
      'risky signature payload added',
    ]);
  });

  describe('a subscriber', () => {
    const change: ContractChange = {
      contractId: 'orders:event:kafka:orders.created',
      kind: 'event',
      name: 'kafka:orders.created',
      change: 'changed',
      severity: 'breaking',
      changes: diffSignature(payload('customerId', 'lines[].sku', 'note'), payload('note')),
    };
    const use = (
      repo: string,
      details: Record<string, unknown> | undefined,
    ): ReverseIndexConsumer => ({
      kind: 'event',
      reference: { specifier: 'kafka', name: 'orders.created' },
      usages: [
        {
          location: { path: 'src/consumer.ts', line: 3 },
          ...(details === undefined ? {} : { details: details as never }),
        },
      ],
      confidence: 'high',
      evidence: 'event-subscription',
      packagePath: '.',
      producedBy: 'events@1.0.0',
      repo,
      version: 1,
    });
    const verdicts = (uses: ReverseIndexConsumer[]) =>
      assessImpact([change], () => uses).changes.flatMap((c) =>
        c.consumers.flatMap((k) =>
          k.usages.map((u) => `${k.repo}:${u.line} ${u.verdict} ${u.reasons.join(' | ')}`),
        ),
      );

    it('breaks where it reads a removed field, is flagged when its reads are unknown, and is spared when it reads others', () => {
      expect(
        verdicts([
          use('billing', { readsFields: { customerId: [10], 'lines[].sku': [12, 13] } }),
          use('audit', { readsFields: { note: [4] } }),
          use('legacy', undefined),
        ]),
      ).toEqual([
        'billing:10 breaks-now reads customerId from kafka:orders.created, which no longer carries it',
        'billing:12 breaks-now reads lines[].sku from kafka:orders.created, which no longer carries it',
        'billing:13 breaks-now reads lines[].sku from kafka:orders.created, which no longer carries it',
        'legacy:3 at-risk subscribes to kafka:orders.created, which no longer carries customerId; the scan cannot see what it reads | subscribes to kafka:orders.created, which no longer carries lines[].sku; the scan cannot see what it reads',
      ]);
    });
  });
});
