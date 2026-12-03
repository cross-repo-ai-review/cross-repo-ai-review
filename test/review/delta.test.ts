import { describe, expect, it } from 'vitest';
import { MAX_DELTA_ITEMS, MAX_PARTS, prDelta } from '../../src/review/delta.js';
import { mfeHost, mfeRemote, scanFiles } from '../helpers/scan.js';

const changes = [
  {
    contractId: 'host:./ui#Card',
    name: 'Card',
    kind: 'component',
    change: 'removed',
    severity: 'breaking',
    changes: [{ part: 'export', name: 'Card', change: 'removed', severity: 'breaking' }],
  },
] as const;

describe('what a PR does to the contracts around it', () => {
  async function scene() {
    const host = await scanFiles('host', mfeHost(['Button', 'Card']));
    const baseCart = await scanFiles('cart', mfeRemote('cart', ['Button'], true));
    const providers = [{ repoId: 'host', exposes: host.result.exposes }];
    const delta = async (
      headFiles: Record<string, string>,
      over: { providers?: typeof providers; changes?: typeof changes } = {},
    ) => {
      const head = await scanFiles('cart', headFiles);
      return prDelta({
        repoId: 'cart',
        changes: over.changes ?? [],
        baseConsumes: baseCart.result.consumes,
        headConsumes: head.result.consumes,
        headExposes: head.result.exposes,
        providers: () => Promise.resolve(over.providers ?? providers),
      });
    };
    return { delta };
  }

  it('lists a use the PR adds, linked to the repo and contract that provide it', async () => {
    const { delta } = await scene();
    const out = await delta(mfeRemote('cart', ['Button', 'Card'], true));

    expect(out.addedUses).toHaveLength(1);
    expect(out.addedUses[0]).toMatchObject({
      providerRepo: 'host',
      link: 'linked',
      name: 'Card',
      path: 'src/App.jsx',
    });
    expect(out.addedUses[0]?.target).toContain('Card');
    expect(out.addedUses[0]?.line).toBeGreaterThanOrEqual(1);
    expect(out.changed).toEqual([]);
    expect(out.truncated).toBeUndefined();
  });

  it('lists nothing when the PR adds no reference, and does not ask for the providers', async () => {
    const { delta } = await scene();
    let asked = false;
    const head = await scanFiles('cart', mfeRemote('cart', ['Button'], true));
    const base = await scanFiles('cart', mfeRemote('cart', ['Button'], true));
    const out = await prDelta({
      repoId: 'cart',
      changes: [],
      baseConsumes: base.result.consumes,
      headConsumes: head.result.consumes,
      headExposes: head.result.exposes,
      providers: () => {
        asked = true;
        return Promise.resolve([]);
      },
    });
    expect(out).toEqual({ changed: [], addedUses: [] });
    expect(asked).toBe(false);
    expect(await delta(mfeRemote('cart', ['Button'], true))).toEqual({
      changed: [],
      addedUses: [],
    });
  });

  it('does not count a use of something the repo already used elsewhere', async () => {
    const { delta } = await scene();
    const files = mfeRemote('cart', ['Button'], true);
    const out = await delta({
      ...files,
      'src/Other.jsx': `import { Button } from 'host/ui';\nexport const O = () => <Button label="y" />;\n`,
    });
    expect(out.addedUses).toEqual([]);
  });

  it('keeps a use of something the provider no longer exposes, as missing, with no contract', async () => {
    const { delta } = await scene();
    const out = await delta(mfeRemote('cart', ['Button', 'Gone'], true));
    expect(out.addedUses).toHaveLength(1);
    expect(out.addedUses[0]).toMatchObject({ providerRepo: 'host', link: 'missing', name: 'Gone' });
  });

  it('leaves out a use that no tracked repo provides', async () => {
    const { delta } = await scene();
    const out = await delta(mfeRemote('cart', ['Button', 'Card'], true), { providers: [] });
    expect(out.addedUses).toEqual([]);
  });

  it('lists a reference once, where the PR first uses it', async () => {
    const { delta } = await scene();
    const files = mfeRemote('cart', ['Button', 'Card'], true);
    const out = await delta({
      ...files,
      'src/Other.jsx': `import { Card } from 'host/ui';\nexport const O = () => <Card label="y" />;\n`,
    });
    const cards = out.addedUses.filter((u) => u.name === 'Card');
    expect(cards).toHaveLength(1);
    expect(cards[0]?.path).toBe('src/App.jsx');
  });

  it('copies the contracts the PR changes, with what inside each changed', async () => {
    const { delta } = await scene();
    const out = await delta(mfeRemote('cart', ['Button'], true), { changes });
    expect(out.changed).toEqual([
      {
        contractId: 'host:./ui#Card',
        name: 'Card',
        kind: 'component',
        change: 'removed',
        severity: 'breaking',
        parts: [{ part: 'export', name: 'Card', change: 'removed', severity: 'breaking' }],
      },
    ]);
  });

  it('keeps at most the limit of parts of one contract, and the field a part changed', async () => {
    const { delta } = await scene();
    const many = Array.from({ length: MAX_PARTS + 3 }, (_, i) => ({
      part: 'prop',
      name: `p${String(i)}`,
      change: 'changed' as const,
      field: 'type',
      severity: 'risky' as const,
    }));
    const out = await delta(mfeRemote('cart', ['Button'], true), {
      changes: [{ ...changes[0], change: 'changed', changes: many }] as never,
    });
    expect(out.changed[0]?.parts).toHaveLength(MAX_PARTS);
    expect(out.changed[0]?.parts[0]).toEqual({
      part: 'prop',
      name: 'p0',
      change: 'changed',
      field: 'type',
      severity: 'risky',
    });
  });

  it('keeps at most the limit of each kind and says so', async () => {
    const { delta } = await scene();
    const many = Array.from({ length: MAX_DELTA_ITEMS + 5 }, (_, i) => ({
      ...changes[0],
      contractId: `host:./ui#C${String(i)}`,
    }));
    const out = await delta(mfeRemote('cart', ['Button'], true), { changes: many as never });
    expect(out.changed).toHaveLength(MAX_DELTA_ITEMS);
    expect(out.truncated).toBe(true);
  });

  it('keeps at most the limit of added uses and says so', async () => {
    const names = Array.from(
      { length: MAX_DELTA_ITEMS + 5 },
      (_, i) => `C${String(i).padStart(3, '0')}`,
    );
    const host = await scanFiles('host', mfeHost(names));
    const base = await scanFiles('cart', mfeRemote('cart', [], true));
    const head = await scanFiles('cart', mfeRemote('cart', names, true));
    const out = await prDelta({
      repoId: 'cart',
      changes: [],
      baseConsumes: base.result.consumes,
      headConsumes: head.result.consumes,
      headExposes: head.result.exposes,
      providers: () => Promise.resolve([{ repoId: 'host', exposes: host.result.exposes }]),
    });
    expect(out.addedUses).toHaveLength(MAX_DELTA_ITEMS);
    expect(out.truncated).toBe(true);
    // The ones kept are the first in a fixed order, not whichever came first.
    expect(out.addedUses[0]?.name).toBe('C000');
  });

  it('does not depend on the order the scan listed the references in', async () => {
    const host = await scanFiles('host', mfeHost(['Button', 'Card', 'Badge']));
    const base = await scanFiles('cart', mfeRemote('cart', [], true));
    const head = await scanFiles(
      'cart',
      mfeRemote('cart', ['Card', 'Badge', 'Button', 'Gone'], true),
    );
    const run = (consumes: typeof head.result.consumes) =>
      prDelta({
        repoId: 'cart',
        changes: [],
        baseConsumes: base.result.consumes,
        headConsumes: consumes,
        headExposes: head.result.exposes,
        providers: () => Promise.resolve([{ repoId: 'host', exposes: host.result.exposes }]),
      });
    const forward = await run(head.result.consumes);
    expect(await run([...head.result.consumes].reverse())).toEqual(forward);
    // Where it is first used: the lowest line, not the one the scan happened to list first.
    expect(forward.addedUses.find((u) => u.name === 'Button')).toMatchObject({
      path: 'src/App.jsx',
      line: 1,
    });
    // Missing ones (no contract) come first, then by contract id; the module itself last.
    expect(forward.addedUses.map((u) => u.name)).toEqual([
      'Gone',
      'Badge',
      'Button',
      'Card',
      './ui',
    ]);
  });

  it('gives the same answer however the consumed references are ordered', async () => {
    const { delta } = await scene();
    const a = await delta(mfeRemote('cart', ['Button', 'Card', 'Gone'], true));
    const b = await delta(mfeRemote('cart', ['Gone', 'Card', 'Button'], true));
    expect(b).toEqual(a);
  });
});
