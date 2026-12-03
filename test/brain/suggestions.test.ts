import { describe, expect, it } from 'vitest';
import type { BrainVersionDoc } from '../../src/brain/documents.js';
import {
  normalizedName,
  suggestRemotes,
  type RegisteredRepo,
} from '../../src/brain/suggestions.js';
import { mfeHost, mfeRemote, reportsOf, versionOf } from '../helpers/scan.js';

/** The suggestions as the hub builds them: from the link reports and the repos' consumes. */
function suggest(versions: readonly BrainVersionDoc[], registered: readonly RegisteredRepo[]) {
  return suggestRemotes(
    versions.map((v) => ({ repoId: v.repoId, consumes: v.consumes })),
    reportsOf(versions),
    new Set(versions.map((v) => v.repoId)),
    registered,
  );
}

// The host declares the remotes `cart` and `account` and loads them from localhost entries.
const host = () => versionOf('host', mfeHost(['Button'], ['cart', 'account']));

describe('suggestions', () => {
  it('lists each remote nobody provides, where it is declared and where it is deployed', async () => {
    const suggestions = suggest([await host()], []);
    expect(suggestions.map((s) => s.container)).toEqual(['account', 'cart']);
    const cart = suggestions.find((s) => s.container === 'cart');
    expect(cart?.entryUrls).toEqual(['http://localhost/cart.js']);
    expect(cart?.declaredBy).toEqual([
      { repoId: 'host', path: 'vite.config.js', line: expect.any(Number) as number },
    ]);
    expect(cart?.candidates).toEqual([]);
  });

  it('stops suggesting a remote once a tracked repo provides it', async () => {
    const cart = await versionOf('cart', mfeRemote('cart', ['Button'], true));
    const suggestions = suggest([await host(), cart], []);
    expect(suggestions.map((s) => s.container)).toEqual(['account']);
  });

  it('suggests nothing when no remote is missing, or none is declared', async () => {
    const lone = await versionOf('lib', {
      'package.json': JSON.stringify({ name: 'lib', private: true }),
      'src/index.js': 'export const x = 1;\n',
    });
    expect(suggest([lone], [])).toEqual([]);
    expect(suggest([], [])).toEqual([]);
  });

  it('offers registered repos by name, saying why each is not providing the remote yet', async () => {
    const other = await versionOf('cart', mfeRemote('cart-mfe', ['Button'], true));
    const suggestions = suggest(
      [await host(), other],
      [
        // Same name once case and separators are ignored, but switched off.
        { repoId: 'Acc-ount', enabled: false, scanned: false },
        { repoId: 'account', enabled: true, scanned: false },
        // Registered and scanned, but it exposes a container called `cart-mfe`, not `cart`.
        { repoId: 'cart', enabled: true, scanned: true },
        // A different name is never guessed.
        { repoId: 'accounts', enabled: true, scanned: false },
      ],
    );
    expect(suggestions.find((s) => s.container === 'account')?.candidates).toEqual([
      { repoId: 'Acc-ount', reason: 'disabled' },
      { repoId: 'account', reason: 'not-scanned' },
    ]);
    expect(suggestions.find((s) => s.container === 'cart')?.candidates).toEqual([
      { repoId: 'cart', reason: 'different-container' },
    ]);
  });

  it('gives the same answer whatever order the repos come in', async () => {
    const a = await host();
    const b = await versionOf('web', mfeHost(['Card'], ['account', 'search']));
    expect(suggest([a, b], [])).toEqual(suggest([b, a], []));
    const merged = suggest([a, b], []).find((s) => s.container === 'account');
    expect(merged?.declaredBy.map((d) => d.repoId)).toEqual(['host', 'web']);
  });

  it('ignores case and the separators - _ . when comparing names, and nothing else', () => {
    expect(normalizedName('My-App_v1.2')).toBe('myappv12');
    expect(normalizedName('Cart')).toBe(normalizedName('cart'));
    expect(normalizedName('cart2')).not.toBe(normalizedName('cart'));
  });
});
