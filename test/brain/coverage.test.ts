import { describe, expect, it } from 'vitest';
import { assessCoverage, type CoverageVersion } from '../../src/brain/coverage.js';
import type { LinkInput } from '../../src/brain/linker.js';
import { mfeHost, mfeRemote, reportsOf, versionOf } from '../helpers/scan.js';

const tracked = (repoId: string, files: Record<string, string>) => versionOf(repoId, files);

/** Coverage over repos' headers (the version documents carry them) and their link reports. */
const assess = (
  versions: readonly (CoverageVersion & LinkInput & { version: number })[],
  provider: string,
  consumers: readonly string[],
) => assessCoverage(versions, provider, consumers, reportsOf(versions));

const lib = () =>
  tracked('lib', {
    'package.json': JSON.stringify({ name: 'lib', private: true }),
    'src/index.js': 'export const x = 1;\n',
  });

describe('assessCoverage', () => {
  it('warns that nothing could be checked when only the provider is tracked', async () => {
    const host = await tracked('host', mfeHost(['Button']));
    const { coverage, warnings } = assess([host], 'host', []);
    expect(coverage).toEqual({ trackedRepos: ['host'], consumerRepos: [], unresolvedRemotes: [] });
    expect(warnings).toEqual([
      {
        code: 'NO_CONSUMERS_TRACKED',
        message:
          'Only host is tracked, so no consumer could be checked. An empty result does not mean the change is safe.',
      },
    ]);
  });

  it('warns when other repos are tracked but none uses the provider', async () => {
    const { warnings } = assess(
      [await tracked('host', mfeHost(['Button'])), await lib()],
      'host',
      [],
    );
    expect(warnings).toEqual([
      {
        code: 'NO_CONSUMERS_TRACKED',
        message:
          'None of the 1 other tracked repo (lib) uses anything from host. Consumers in repos that are not tracked cannot be checked, so an empty result does not mean the change is safe.',
      },
    ]);
  });

  it('does not warn about consumers once a tracked repo uses the provider', async () => {
    const host = await tracked('host', mfeHost(['Button']));
    const cart = await tracked('cart', mfeRemote('cart', ['Button']));
    const { coverage, warnings } = assess([cart, host], 'host', ['cart', 'cart']);
    expect(coverage).toMatchObject({ trackedRepos: ['cart', 'host'], consumerRepos: ['cart'] });
    expect(warnings).toEqual([]);
  });

  it('lists remotes that tracked repos load but no tracked repo provides, once the provider is added', async () => {
    const host = await tracked('host', mfeHost(['Button'], ['cart', 'account']));
    const cart = await tracked('cart', mfeRemote('cart', ['Button'], true));
    const { coverage, warnings } = assess([host, cart], 'host', ['cart']);
    // `cart` is tracked and provides its container; `account` is not.
    expect(coverage.unresolvedRemotes).toEqual([{ container: 'account', declaredBy: ['host'] }]);
    expect(warnings.map((w) => w.code)).toEqual(['UNRESOLVED_REMOTES']);
    expect(warnings[0]?.message).toBe(
      'Tracked repos load 1 remote that no tracked repo provides: account (declared by host). They may be repos that are not tracked yet; anything they use from other repos cannot be checked.',
    );
  });

  it('gives both warnings, separate and in order, and shortens long lists', async () => {
    const remotes = Array.from({ length: 10 }, (_, i) => `r${String(i).padStart(2, '0')}`);
    const host = await tracked('host', mfeHost(['Button'], remotes));
    const { coverage, warnings } = assess([host], 'host', []);
    expect(coverage.unresolvedRemotes.map((r) => r.container)).toEqual(remotes);
    expect(warnings.map((w) => w.code)).toEqual(['NO_CONSUMERS_TRACKED', 'UNRESOLVED_REMOTES']);
    expect(warnings[1]?.message).toContain('r07 (declared by host)');
    expect(warnings[1]?.message).not.toContain('r08');
  });

  it('sums files by class over the tracked repos that recorded them, and omits them otherwise', async () => {
    const host = await tracked('host', mfeHost(['Button']));
    const cart = await tracked('cart', mfeRemote('cart', ['Button'], true));
    const none = assess([host, cart], 'host', ['cart']);
    expect(none.coverage).not.toHaveProperty('fileClasses');

    const some = assess(
      [
        { ...host, fileClasses: { production: 10, test: 4, story: 1, e2e: 0 } },
        { ...cart, fileClasses: { production: 5, test: 0, story: 2, e2e: 3 } },
      ],
      'host',
      ['cart'],
    );
    expect(some.coverage.fileClasses).toEqual({ production: 15, test: 4, story: 3, e2e: 3 });

    // A repo scanned before the counts were recorded adds nothing, and is not a reason to drop them.
    const mixed = assess(
      [{ ...host, fileClasses: { production: 10, test: 4, story: 1, e2e: 0 } }, cart],
      'host',
      ['cart'],
    );
    expect(mixed.coverage.fileClasses).toEqual({ production: 10, test: 4, story: 1, e2e: 0 });
  });

  describe('how much of the code was read', () => {
    it('lists repos with unread files or unsupported parts, sums what was recorded, and warns', async () => {
      const host = await tracked('host', mfeHost(['Button']));
      const cart = await tracked('cart', mfeRemote('cart', ['Button'], true));
      const { coverage, warnings } = assess(
        [
          { ...host, scanCoverage: { files: 20, notFullyRead: 0 }, stack: { unsupported: [] } },
          {
            ...cart,
            scanCoverage: { files: 10, notFullyRead: 3 },
            stack: { unsupported: ['deployment-config', 'elm'] },
          },
        ],
        'host',
        ['cart'],
      );
      expect(coverage.scan).toEqual({
        files: 30,
        notFullyRead: 3,
        partialRepos: [
          { repoId: 'cart', files: 10, notFullyRead: 3, unsupported: ['deployment-config', 'elm'] },
        ],
      });
      expect(warnings).toEqual([
        {
          code: 'PARTIAL_SCAN',
          message:
            '3 files in cart could not be fully read, and cart (deployment-config, elm) has parts of the stack that are not scanned. What those repos use or provide may be missing from this answer.',
        },
      ]);
    });

    it('warns about an unsupported part even when the scan recorded no counts, and is silent when all was read', async () => {
      const host = await tracked('host', mfeHost(['Button']));
      const cart = await tracked('cart', mfeRemote('cart', ['Button'], true));
      const old = assess(
        [host, { ...cart, stack: { unsupported: ['deployment-config'] } }],
        'host',
        ['cart'],
      );
      expect(old.coverage.scan).toEqual({
        files: 0,
        notFullyRead: 0,
        partialRepos: [{ repoId: 'cart', notFullyRead: 0, unsupported: ['deployment-config'] }],
      });
      expect(old.warnings.map((w) => w.code)).toEqual(['PARTIAL_SCAN']);

      const clean = assess(
        [{ ...host, scanCoverage: { files: 5, notFullyRead: 0 } }, cart],
        'host',
        ['cart'],
      );
      expect(clean.coverage.scan).toEqual({ files: 5, notFullyRead: 0, partialRepos: [] });
      expect(clean.warnings).toEqual([]);
      // Nothing recorded and nothing unsupported: no figure at all.
      expect(assess([host, cart], 'host', ['cart']).coverage).not.toHaveProperty('scan');
    });
  });
});
