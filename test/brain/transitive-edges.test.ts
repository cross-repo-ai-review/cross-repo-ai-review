import { describe, expect, it } from 'vitest';
import type { BrainVersionDoc } from '../../src/brain/documents.js';
import { repoClassifier } from '../../src/brain/file-classes.js';
import { buildReverseIndex } from '../../src/brain/reverse-index.js';
import { defaultRegistry } from '../../src/extractors/core/packs.js';
import { mfeHost, mfeRemote, versionOf } from '../helpers/scan.js';

// The edges of the transitive index: a consumer's uses wrap the contracts its own repo exposes
// from the same file.
const registry = defaultRegistry();
const classify = (_repo: string, path: string) => registry.classify(path);
const NOW = new Date('2026-11-04T10:00:00Z');

/** The consumer items of the bucket for `Button` used by `cart`. */
function cartItems(host: BrainVersionDoc, cart: BrainVersionDoc) {
  const build = buildReverseIndex([host, cart], NOW, classify);
  return build.docs
    .filter((d) => d.contractId === 'host:component:./ui#Button' && d.consumerRepo === 'cart')
    .flatMap((d) => d.consumers);
}

describe('transitive index edges', () => {
  it('records the contracts a repo exposes from the file where it uses something', async () => {
    const host = await versionOf('host', mfeHost(['Button']));
    const cart = await versionOf('cart', mfeRemote('cart', ['Button'], true));
    const exposedApp = cart.exposes.filter((e) => e.location.path === 'src/App.jsx');
    expect(exposedApp.length).toBeGreaterThan(0);

    const items = cartItems(host, cart);
    expect(items.length).toBeGreaterThan(0);
    for (const item of items)
      expect(item.wraps).toEqual(exposedApp.map((e) => e.contractId).sort());
  });

  it('records nothing when the use is in a different file from the exposed contract', async () => {
    const host = await versionOf('host', mfeHost(['Button']));
    const files = mfeRemote('cart', ['Button'], true);
    // The use moves to a file the federation config does not expose.
    const { 'src/App.jsx': used, ...rest } = files;
    const cart = await versionOf('cart', {
      ...rest,
      'src/App.jsx': 'export function App() { return null; }\n',
      'src/Other.jsx': used ?? '',
    });
    const items = cartItems(host, cart);
    expect(items.length).toBeGreaterThan(0);
    for (const item of items) expect(item).not.toHaveProperty('wraps');
  });

  it('never lets a file that does not ship wrap anything', async () => {
    const host = await versionOf('host', mfeHost(['Button']));
    const files = mfeRemote('cart', ['Button'], true);
    // The only use is in a story that sits in the exposed file's place: tests wrap nothing.
    const { 'src/App.jsx': used, ...rest } = files;
    const cart = await versionOf('cart', {
      ...rest,
      'vite.config.js': (rest['vite.config.js'] ?? '').replace(
        'src/App.jsx',
        'src/App.stories.jsx',
      ),
      'src/App.stories.jsx': used ?? '',
    });
    expect(cart.exposes.some((e) => e.location.path === 'src/App.stories.jsx')).toBe(true);
    const items = cartItems(host, cart);
    expect(items.length).toBeGreaterThan(0);
    for (const item of items) expect(item).not.toHaveProperty('wraps');
  });

  it('does not let a file in the repo end-to-end directory wrap anything', async () => {
    const host = await versionOf('host', mfeHost(['Button']));
    const files = mfeRemote('cart', ['Button'], true);
    // The exposed file moves into `integration/`, which cart's config names for its browser tests.
    const { 'src/App.jsx': used, ...rest } = files;
    const moved = await versionOf('cart', {
      ...rest,
      'vite.config.js': (rest['vite.config.js'] ?? '').replace(
        'src/App.jsx',
        'integration/App.jsx',
      ),
      'integration/App.jsx': used ?? '',
    });
    expect(moved.exposes.some((e) => e.location.path === 'integration/App.jsx')).toBe(true);
    const items = (configured: string[]) => {
      const classify = repoClassifier([{ repoId: 'cart', e2eDirs: configured }, host]);
      return buildReverseIndex([host, moved], NOW, classify)
        .docs.filter(
          (d) => d.contractId === 'host:component:./ui#Button' && d.consumerRepo === 'cart',
        )
        .flatMap((d) => d.consumers);
    };
    expect(items([]).every((i) => i.wraps !== undefined)).toBe(true);
    for (const item of items(['integration'])) expect(item).not.toHaveProperty('wraps');
  });

  it('changes only the buckets that gain an edge, and is deterministic', async () => {
    const host = await versionOf('host', mfeHost(['Button']));
    const cart = await versionOf('cart', mfeRemote('cart', ['Button'], true));
    const first = buildReverseIndex([host, cart], NOW, classify);
    const again = buildReverseIndex([cart, host], NOW, classify);
    expect(again.docs.map((d) => d.entryHash)).toEqual(first.docs.map((d) => d.entryHash));
    // No file of this repo is a test, so treating every file as shipping gives the same index.
    const plain = buildReverseIndex([host, cart], NOW, () => 'production');
    expect(plain.docs.map((d) => d.entryHash)).toEqual(first.docs.map((d) => d.entryHash));
  });
});
