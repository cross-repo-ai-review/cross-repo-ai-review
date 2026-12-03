import { describe, expect, it } from 'vitest';
import {
  diffContracts,
  diffSignature,
  type ContractChange,
  type DiffSide,
  type SignatureChange,
} from '../../src/brain/diff.js';
import type { ReverseIndexConsumer } from '../../src/brain/documents.js';
import { assessImpact } from '../../src/brain/impact.js';
import type { ContractKind } from '../../src/extractors/contracts/contract.js';
import { contractId } from '../../src/extractors/contracts/ids.js';
import { sha256Of } from '../../src/lib/hash.js';
import type { StoredExposedContract } from '../../src/extractors/core/pipeline-types.js';

const summary = (changes: SignatureChange[]) =>
  changes.map((c) => [c.severity, c.part, c.name, c.change, c.field].filter(Boolean).join(' '));

describe('events a component emits', () => {
  const emits = (...list: object[]) => ({ emits: list });

  it('breaks consumers when an event goes away, and leaves an added one safe', () => {
    expect(
      summary(
        diffSignature(
          emits({ name: 'save' }, { name: 'close' }),
          emits({ name: 'close' }, { name: 'open' }),
        ),
      ),
    ).toEqual(['safe emit open added', 'breaking emit save removed']);
  });

  it('calls a changed payload risky, since a listener that reads it may or may not care', () => {
    expect(
      summary(
        diffSignature(
          emits({ name: 'change', payload: 'string' }),
          emits({ name: 'change', payload: 'number' }),
        ),
      ),
    ).toEqual(['risky emit change changed payload']);
  });

  it('treats a payload that was unknown and now is known as a change too', () => {
    expect(
      summary(
        diffSignature(emits({ name: 'change' }), emits({ name: 'change', payload: 'number' })),
      ),
    ).toEqual(['risky emit change changed payload']);
  });

  it('says nothing when the events are the same, in any order', () => {
    expect(
      diffSignature(emits({ name: 'a' }, { name: 'b' }), emits({ name: 'b' }, { name: 'a' })),
    ).toEqual([]);
    expect(diffSignature({}, {})).toEqual([]);
  });

  it('never calls an added event required, whatever it says about itself', () => {
    expect(summary(diffSignature({}, emits({ name: 'save', required: true })))).toEqual([
      'safe emit save added',
    ]);
  });

  it('does not report them again as an unknown difference in the signature', () => {
    const parts = diffSignature(emits({ name: 'a' }), emits({ name: 'b' })).map((c) => c.part);
    expect(parts).not.toContain('signature');
  });

  it('orders what it finds by name', () => {
    expect(
      diffSignature({}, emits({ name: 'c' }, { name: 'a' }, { name: 'b' })).map((c) => c.name),
    ).toEqual(['a', 'b', 'c']);
  });
});

describe('slots a component offers', () => {
  const slots = (...list: object[]) => ({ slots: list });

  it('breaks consumers when a slot goes away, and leaves an added optional one safe', () => {
    expect(
      summary(
        diffSignature(
          slots({ name: 'default' }, { name: 'header' }),
          slots({ name: 'default' }, { name: 'footer' }),
        ),
      ),
    ).toEqual(['safe slot footer added', 'breaking slot header removed']);
  });

  it('breaks consumers when a new slot is required, or an optional one becomes required', () => {
    expect(summary(diffSignature(slots(), slots({ name: 'row', required: true })))).toEqual([
      'breaking slot row added',
    ]);
    expect(
      summary(diffSignature(slots({ name: 'row' }), slots({ name: 'row', required: true }))),
    ).toEqual(['breaking slot row now-required']);
    expect(
      summary(diffSignature(slots({ name: 'row', required: true }), slots({ name: 'row' }))),
    ).toEqual(['safe slot row now-optional']);
  });

  describe('the props a slot hands to the template that fills it', () => {
    const row = (...props: object[]) => slots({ name: 'row', props });

    it('breaks consumers that read one that goes away', () => {
      expect(
        summary(diffSignature(row({ name: 'item' }, { name: 'index' }), row({ name: 'item' }))),
      ).toEqual(['breaking slot-prop row#index removed']);
    });

    it('leaves a new one safe', () => {
      expect(
        summary(diffSignature(row({ name: 'item' }), row({ name: 'item' }, { name: 'index' }))),
      ).toEqual(['safe slot-prop row#index added']);
    });

    it('calls a changed type risky, and a type that was unknown and is now known safe', () => {
      expect(
        summary(diffSignature(row({ name: 'item', type: 'A' }), row({ name: 'item', type: 'B' }))),
      ).toEqual(['risky slot-prop row#item changed type']);
      expect(
        summary(diffSignature(row({ name: 'item' }), row({ name: 'item', type: 'B' }))),
      ).toEqual(['safe slot-prop row#item changed type']);
    });

    it('reports only the slot, not each of its props, when the slot itself goes away or arrives', () => {
      expect(summary(diffSignature(row({ name: 'item' }), slots()))).toEqual([
        'breaking slot row removed',
      ]);
      expect(summary(diffSignature(slots(), row({ name: 'item' })))).toEqual([
        'safe slot row added',
      ]);
    });

    it('keeps a slot name that holds dots whole', () => {
      const dotted = (...props: object[]) => slots({ name: 'item.name', props });
      expect(
        summary(
          diffSignature(dotted({ name: 'value' }), dotted({ name: 'value' }, { name: 'row' })),
        ),
      ).toEqual(['safe slot-prop item.name#row added']);
    });

    it('lists the props of several slots in the order of the slots\u2019 names', () => {
      const both = (...parts: object[]) => slots(...parts);
      const before = both(
        { name: 'row', props: [{ name: 'a' }] },
        { name: 'header', props: [{ name: 'b' }] },
        { name: 'footer', props: [{ name: 'c' }] },
      );
      const after = both(
        { name: 'row', props: [] },
        { name: 'header', props: [] },
        { name: 'footer', props: [] },
      );
      expect(summary(diffSignature(before, after))).toEqual([
        'breaking slot-prop footer#c removed',
        'breaking slot-prop header#b removed',
        'breaking slot-prop row#a removed',
      ]);
    });

    it('says nothing when the scope is the same', () => {
      expect(
        diffSignature(row({ name: 'a' }, { name: 'b' }), row({ name: 'b' }, { name: 'a' })),
      ).toEqual([]);
    });
  });
});

describe('members a parent reaches through a ref', () => {
  it('breaks consumers when one goes away, and leaves an added one safe', () => {
    expect(
      summary(diffSignature({ exposed: ['focus', 'reset'] }, { exposed: ['reset', 'validate'] })),
    ).toEqual(['breaking exposed focus removed', 'safe exposed validate added']);
  });
});

describe('a signature with every part', () => {
  it('grades each part by its own rules in one pass', () => {
    const before = {
      props: [{ name: 'label', required: true }],
      emits: [{ name: 'save' }],
      slots: [{ name: 'default' }],
      exposed: ['focus'],
    };
    const after = {
      props: [
        { name: 'label', required: true },
        { name: 'tone', required: false },
      ],
      emits: [],
      slots: [{ name: 'default' }, { name: 'footer' }],
      exposed: ['focus'],
    };
    expect(summary(diffSignature(before, after))).toEqual([
      'safe prop tone added',
      'breaking emit save removed',
      'safe slot footer added',
    ]);
  });
});

describe('what a consumer is told when events, slots or exposed members change', () => {
  function change(
    kind: ContractKind,
    changes: SignatureChange[],
    type: ContractChange['change'] = 'changed',
  ): ContractChange {
    return {
      contractId: 'ui:component:Table',
      kind,
      name: 'Table',
      change: type,
      severity: changes.some((c) => c.severity === 'breaking') ? 'breaking' : 'risky',
      changes,
    };
  }
  const emit = (
    name: string,
    c: SignatureChange['change'],
    severity: SignatureChange['severity'],
    field?: string,
  ): SignatureChange => ({
    part: 'emit',
    name,
    change: c,
    severity,
    ...(field === undefined ? {} : { field }),
  });
  const slot = (
    name: string,
    c: SignatureChange['change'],
    severity: SignatureChange['severity'],
  ): SignatureChange => ({
    part: 'slot',
    name,
    change: c,
    severity,
  });
  const slotProp = (
    name: string,
    c: SignatureChange['change'],
    severity: SignatureChange['severity'],
    field?: string,
  ): SignatureChange => ({
    part: 'slot-prop',
    name,
    change: c,
    severity,
    ...(field === undefined ? {} : { field }),
  });
  const exposed = (name: string): SignatureChange => ({
    part: 'exposed',
    name,
    change: 'removed',
    severity: 'breaking',
  });

  function use(
    line: number,
    details: Record<string, unknown> | undefined,
    extra: Partial<ReverseIndexConsumer> = {},
  ): ReverseIndexConsumer {
    return {
      kind: 'component',
      reference: { specifier: 'ui', name: 'Table' },
      usages: [
        {
          location: { path: 'src/Page.vue', line },
          ...(details === undefined ? {} : { details: details as never }),
        },
      ],
      confidence: 'high',
      evidence: 'template-usage',
      packagePath: '.',
      producedBy: 'vue@1.2.0',
      repo: 'shop',
      version: 1,
      ...extra,
    };
  }
  const lines = (report: ReturnType<typeof assessImpact>) =>
    report.changes.flatMap((c) =>
      c.consumers.flatMap((k) =>
        k.usages.map((u) => `${k.repo}:${u.line} ${u.verdict} ${u.reasons.join(' | ')}`),
      ),
    );
  const assess = (changes: SignatureChange[], uses: ReverseIndexConsumer[]) =>
    lines(assessImpact([change('component', changes)], () => uses));

  describe('an event no longer emitted', () => {
    const removed = [emit('row-click', 'removed', 'breaking')];

    it('breaks the uses that listen to it, flags those that spread listeners, and spares the rest', () => {
      expect(
        assess(removed, [
          use(1, { props: [], events: ['row-click', 'sort'] }),
          use(2, { props: [], events: ['sort'] }),
          use(3, { props: [], events: [], spreadsEvents: true }),
          use(4, { props: [], events: [] }),
        ]),
      ).toEqual([
        'shop:1 breaks-now listens to row-click, which is no longer emitted',
        'shop:3 at-risk spreads listeners, which may include row-click, no longer emitted',
      ]);
    });

    it('leaves alone a use that does not report its listeners, such as a React one', () => {
      expect(assess(removed, [use(1, { props: ['onRowClick'] }), use(2, undefined)])).toEqual([]);
    });

    it('judges a package consumer pinned below the new version only on upgrade', () => {
      expect(
        assess(removed, [use(1, { props: [], events: ['row-click'] }, { inRange: false })]),
      ).toEqual(['shop:1 breaks-on-upgrade listens to row-click, which is no longer emitted']);
    });
  });

  it('flags a listener whose payload changed, and nobody who does not listen', () => {
    expect(
      assess(
        [emit('change', 'changed', 'risky', 'payload')],
        [use(1, { props: [], events: ['change'] }), use(2, { props: [], events: ['input'] })],
      ),
    ).toEqual(['shop:1 at-risk listens to change, whose payload changed']);
  });

  describe('a slot removed or newly required', () => {
    it('breaks the uses that fill a removed slot, and flags computed slot names', () => {
      expect(
        assess(
          [slot('header', 'removed', 'breaking')],
          [
            use(1, { props: [], slots: ['default', 'header'] }),
            use(2, { props: [], slots: ['default'] }),
            use(3, { props: [], slots: [], dynamicSlots: true }),
          ],
        ),
      ).toEqual([
        'shop:1 breaks-now fills slot header, which was removed',
        'shop:3 at-risk fills slots by a computed name, which may be header, removed',
      ]);
    });

    it('breaks the uses that do not fill a now-required slot, and spares those that do', () => {
      for (const c of [slot('row', 'added', 'breaking'), slot('row', 'now-required', 'breaking')])
        expect(
          assess(
            [c],
            [
              use(1, { props: [], slots: ['row'] }),
              use(2, { props: [], slots: ['default'] }),
              use(3, { props: [], slots: [], dynamicSlots: true }),
            ],
          ),
        ).toEqual([
          'shop:2 breaks-now does not fill slot row, which is now required',
          'shop:3 at-risk fills slots by a computed name; the now-required slot row may be missing',
        ]);
    });

    it('leaves alone a use that does not report its slots', () => {
      expect(
        assess([slot('row', 'added', 'breaking')], [use(1, { props: [] }), use(2, undefined)]),
      ).toEqual([]);
    });
  });

  describe('a prop of a slot’s scope', () => {
    const removed = [slotProp('row#index', 'removed', 'breaking')];

    it('breaks the uses that read it, and spares those that do not', () => {
      expect(
        assess(removed, [
          use(1, { props: [], slotProps: { row: ['item', 'index'] } }),
          use(2, { props: [], slotProps: { row: ['item'] } }),
          use(3, { props: [], slotProps: { other: ['index'] } }),
          use(4, { props: [] }),
        ]),
      ).toEqual(['shop:1 breaks-now reads index from slot row, which no longer provides it']);
    });

    it('finds the slot even when its name holds dots or a hash', () => {
      expect(
        assess(
          [slotProp('item.name#value', 'removed', 'breaking')],
          [use(1, { props: [], slotProps: { 'item.name': ['value'] } })],
        ),
      ).toEqual(['shop:1 breaks-now reads value from slot item.name, which no longer provides it']);
    });

    it('splits at the last hash, so a slot name may hold one', () => {
      expect(
        assess(
          [slotProp('tab#1#title', 'removed', 'breaking')],
          [
            use(1, { props: [], slotProps: { 'tab#1': ['title'] } }),
            use(2, { props: [], slotProps: { tab: ['1#title'] } }),
          ],
        ),
      ).toEqual(['shop:1 breaks-now reads title from slot tab#1, which no longer provides it']);
    });

    it('flags a use that reads one whose type changed', () => {
      expect(
        assess(
          [slotProp('row#item', 'changed', 'risky', 'type')],
          [
            use(1, { props: [], slotProps: { row: ['item'] } }),
            use(2, { props: [], slotProps: { row: [] } }),
          ],
        ),
      ).toEqual(['shop:1 at-risk reads item from slot row, whose type changed']);
    });
  });

  it('breaks the uses that call a member the component no longer exposes', () => {
    expect(
      assess(
        [exposed('focus')],
        [
          use(1, { props: [], exposedUsed: ['focus', 'reset'] }),
          use(2, { props: [], exposedUsed: ['reset'] }),
          use(3, { props: [] }),
        ],
      ),
    ).toEqual([
      'shop:1 breaks-now calls focus through a ref, which the component no longer exposes',
    ]);
  });

  it('gives a use hit by several changes all the reasons, worst verdict first in the count', () => {
    const report = assessImpact(
      [
        change('component', [
          emit('row-click', 'removed', 'breaking'),
          slot('header', 'removed', 'breaking'),
          emit('change', 'changed', 'risky', 'payload'),
        ]),
      ],
      () => [use(1, { props: [], events: ['row-click', 'change'], slots: ['header'] })],
    );
    expect(lines(report)).toEqual([
      'shop:1 breaks-now fills slot header, which was removed | listens to change, whose payload changed | listens to row-click, which is no longer emitted',
    ]);
    expect(report.counts).toEqual({
      'breaks-now': 1,
      'breaks-on-upgrade': 0,
      'at-risk': 0,
      'breaks-tests': 0,
    });
  });

  it('does not look for consumers of a change that is safe', () => {
    const report = assessImpact(
      [{ ...change('component', [emit('open', 'added', 'safe')]), severity: 'safe' }],
      () => {
        throw new Error('safe changes need no consumers');
      },
    );
    expect(report.verdict).toBe('safe');
  });
});

describe('from two scans of a component to its impact', () => {
  const component = (signature: StoredExposedContract['signature']): StoredExposedContract => ({
    contractId: contractId({ repoId: 'ui', packagePath: '.', kind: 'component', name: 'Table' }),
    kind: 'component',
    name: 'Table',
    location: { path: 'src/Table.vue', line: 1 },
    signature,
    confidence: 'high',
    signatureHash: sha256Of(signature),
    packagePath: '.',
    producedBy: 'vue@1.2.0',
  });
  const side = (...exposes: StoredExposedContract[]): DiffSide => ({
    exposes,
    extractorVersions: { vue: '1.0.0' },
    parserVersions: { vue: '3.5.0' },
  });

  it('turns a dropped event into a broken listener in another repo', () => {
    const before = component({
      props: [{ name: 'rows', required: true }],
      emits: [{ name: 'row-click' }, { name: 'sort' }],
      slots: [{ name: 'default' }],
    });
    const after = component({
      props: [{ name: 'rows', required: true }],
      emits: [{ name: 'sort' }],
      slots: [{ name: 'default' }],
    });
    const diff = diffContracts(side(before), side(after));
    if (!('changes' in diff)) throw new Error('the scans should be comparable');
    expect(diff.changes.map((c) => [c.severity, c.change])).toEqual([['breaking', 'changed']]);
    const report = assessImpact(diff.changes, () => [
      {
        kind: 'component',
        reference: { specifier: 'ui', name: 'Table' },
        usages: [
          {
            location: { path: 'src/Orders.vue', line: 12 },
            details: { props: ['rows'], events: ['row-click'], slots: ['default'] },
          },
        ],
        confidence: 'high',
        evidence: 'template-usage',
        packagePath: '.',
        producedBy: 'vue@1.2.0',
        repo: 'shop',
        version: 1,
      },
    ]);
    expect(report.verdict).toBe('breaks-now');
    expect(lines(report)).toEqual([
      'shop:12 breaks-now listens to row-click, which is no longer emitted',
    ]);

    function lines(r: ReturnType<typeof assessImpact>) {
      return r.changes.flatMap((c) =>
        c.consumers.flatMap((k) =>
          k.usages.map((u) => `${k.repo}:${u.line} ${u.verdict} ${u.reasons.join(' | ')}`),
        ),
      );
    }
  });
});
