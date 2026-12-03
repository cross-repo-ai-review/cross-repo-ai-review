import { describe, expect, it } from 'vitest';
import { ManifestReader } from '../../../../../src/extractors/contracts/manifest-reader.js';
import { memoryRepo } from '../../../../../src/extractors/core/memory-repo.js';
import { runExtractors } from '../../../../../src/extractors/core/pipeline.js';
import { PackRegistry } from '../../../../../src/extractors/core/registry.js';
import { detectRepoStack } from '../../../../../src/extractors/detect/detect.js';
import { jsPack } from '../../../../../src/extractors/languages/js/pack.js';
import {
  Lockfiles,
  lockfilesFor,
} from '../../../../../src/extractors/languages/js/lockfiles/index.js';

const npmLock = (versions: Record<string, string>) =>
  JSON.stringify({
    lockfileVersion: 3,
    packages: Object.fromEntries(
      Object.entries(versions).map(([name, version]) => [`node_modules/${name}`, { version }]),
    ),
  });
const pnpmLock = (version: string) =>
  `lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      ms:\n        specifier: ^2.1.0\n        version: ${version}\n`;

function setup(files: Record<string, string>) {
  const repo = memoryRepo(new Map(Object.entries(files)));
  const reader = new ManifestReader(repo);
  return { repo, reader, lockfiles: new Lockfiles(repo.files, reader) };
}

describe('which lockfile a package uses', () => {
  it('uses the nearest one going up from the package to the repo root', async () => {
    const { lockfiles } = setup({
      'package-lock.json': npmLock({ ms: '2.0.0' }),
      'apps/package-lock.json': npmLock({ ms: '2.1.0' }),
      'apps/web/package-lock.json': npmLock({ ms: '2.1.3' }),
    });
    expect((await lockfiles.resolverFor('apps/web'))?.versionOf('ms', '^2')).toBe('2.1.3');
    expect((await lockfiles.resolverFor('apps/mobile'))?.versionOf('ms', '^2')).toBe('2.1.0');
    expect((await lockfiles.resolverFor('tools'))?.versionOf('ms', '^2')).toBe('2.0.0');
    expect((await lockfiles.resolverFor('.'))?.versionOf('ms', '^2')).toBe('2.0.0');
  });

  it('finds the root lockfile for a package several levels down, and reads its path in node_modules', async () => {
    const { lockfiles } = setup({
      'package-lock.json': JSON.stringify({
        packages: {
          'node_modules/ms': { version: '2.1.3' },
          'a/b/c/node_modules/ms': { version: '2.0.0' },
        },
      }),
    });
    expect((await lockfiles.resolverFor('a/b/c'))?.versionOf('ms', '2.0.0')).toBe('2.0.0');
    expect((await lockfiles.resolverFor('a/b/d'))?.versionOf('ms', '^2')).toBe('2.1.3');
  });

  it('knows a package by its directory relative to a lockfile that is not at the root', async () => {
    const { lockfiles } = setup({
      'js/pnpm-lock.yaml': `lockfileVersion: '9.0'\nimporters:\n  packages/web:\n    dependencies:\n      ms:\n        specifier: ^2.1.0\n        version: 2.1.3\n`,
    });
    expect((await lockfiles.resolverFor('js/packages/web'))?.versionOf('ms', '^2.1.0')).toBe(
      '2.1.3',
    );
    expect(
      (await lockfiles.resolverFor('js/packages/other'))?.versionOf('ms', '^2.1.0'),
    ).toBeUndefined();
  });

  it('has nothing to say when there is no lockfile', async () => {
    const { lockfiles, reader } = setup({ 'package.json': '{}' });
    expect(await lockfiles.resolverFor('.')).toBeUndefined();
    expect(await lockfiles.resolverFor('a/b')).toBeUndefined();
    expect(reader.problems).toEqual([]);
  });

  describe('when a directory holds more than one', () => {
    const both = {
      'package-lock.json': npmLock({ ms: '2.0.0' }),
      'pnpm-lock.yaml': pnpmLock('2.1.3'),
    };

    it('follows the manifest’s packageManager field', async () => {
      const { lockfiles } = setup(both);
      expect((await lockfiles.resolverFor('.', 'npm@10.0.0'))?.kind).toBe('npm');
      expect((await lockfiles.resolverFor('.', 'pnpm@9.1.0'))?.kind).toBe('pnpm');
    });

    it('takes pnpm, then Yarn, then Bun, then npm when the manifest does not say', async () => {
      const order = [
        ['pnpm-lock.yaml', pnpmLock('2.1.3'), 'pnpm'],
        ['yarn.lock', '# yarn lockfile v1\n\nms@^2.1.0:\n  version "2.1.3"\n', 'yarn-classic'],
        ['bun.lock', '{"packages": {"ms": ["ms@2.1.3"]}}', 'bun'],
        ['package-lock.json', npmLock({ ms: '2.1.3' }), 'npm'],
      ] as const;
      for (let i = 0; i < order.length; i += 1) {
        const present = Object.fromEntries(order.slice(i).map(([file, text]) => [file, text]));
        const { lockfiles } = setup(present);
        expect((await lockfiles.resolverFor('.'))?.kind, order[i]?.[2]).toBe(order[i]?.[2]);
      }
    });

    it('ignores a packageManager that has no lockfile here', async () => {
      const { lockfiles } = setup({ 'package-lock.json': npmLock({ ms: '2.0.0' }) });
      expect((await lockfiles.resolverFor('.', 'yarn@4.5.3'))?.kind).toBe('npm');
    });

    it('tells Yarn 1 from Yarn 2 and later by what is in the file', async () => {
      const classic = setup({
        'yarn.lock': '# yarn lockfile v1\n\nms@^2.1.0:\n  version "2.1.3"\n',
      });
      const berry = setup({
        'yarn.lock': '__metadata:\n  version: 8\n\n"ms@npm:^2.1.0":\n  version: 2.1.3\n',
      });
      expect((await classic.lockfiles.resolverFor('.'))?.kind).toBe('yarn-classic');
      expect((await berry.lockfiles.resolverFor('.'))?.kind).toBe('yarn-berry');
      expect((await berry.lockfiles.resolverFor('.'))?.versionOf('ms', '^2.1.0')).toBe('2.1.3');
    });
  });

  describe('a lockfile that cannot be used', () => {
    it('reports Bun’s binary lockfile once, with what to do, and gives no versions', async () => {
      const { lockfiles, reader } = setup({ 'bun.lockb': '\u0000binary' });
      expect(await lockfiles.resolverFor('.')).toBeUndefined();
      expect(await lockfiles.resolverFor('packages/a')).toBeUndefined();
      expect(reader.problems).toHaveLength(1);
      expect(reader.problems[0]).toMatchObject({ path: 'bun.lockb' });
      expect(reader.problems[0]?.message).toContain('--save-text-lockfile');
    });

    it('does not borrow an older lockfile above a package that has only the binary one', async () => {
      const { lockfiles, reader } = setup({
        'package-lock.json': npmLock({ ms: '2.0.0' }),
        'apps/web/bun.lockb': '\u0000binary',
      });
      expect(await lockfiles.resolverFor('apps/web')).toBeUndefined();
      expect(reader.problems.map((p) => p.path)).toEqual(['apps/web/bun.lockb']);
      expect((await lockfiles.resolverFor('apps/other'))?.versionOf('ms', '^2')).toBe('2.0.0');
    });

    it('prefers a readable lockfile in the same directory to the binary one, without complaint', async () => {
      const { lockfiles, reader } = setup({
        'bun.lockb': '\u0000binary',
        'package-lock.json': npmLock({ ms: '2.1.3' }),
      });
      expect((await lockfiles.resolverFor('.'))?.versionOf('ms', '^2')).toBe('2.1.3');
      expect(reader.problems).toEqual([]);
    });

    it.each([
      ['package-lock.json', 'not json'],
      ['package-lock.json', '{"packages": 5}'],
    ])('reports %s that does not parse, once, and gives no versions', async (file, text) => {
      const { lockfiles, reader } = setup({ [file]: text });
      expect(await lockfiles.resolverFor('.')).toBeUndefined();
      expect(await lockfiles.resolverFor('a')).toBeUndefined();
      expect(reader.problems).toHaveLength(1);
      expect(reader.problems[0]?.path).toBe(file);
      expect(reader.problems[0]?.message).toMatch(/^Could not parse lockfile/);
    });

    it('reports a lockfile over the size limit, and does not fall back to an older one above it', async () => {
      const { lockfiles, reader } = setup({
        'package-lock.json': npmLock({ ms: '1.0.0' }),
        'apps/pnpm-lock.yaml': `${pnpmLock('2.1.3')}# ${'x'.repeat(21 * 1024 * 1024)}\n`,
      });
      expect(await lockfiles.resolverFor('apps/web')).toBeUndefined();
      expect(reader.problems).toEqual([
        { path: 'apps/pnpm-lock.yaml', message: 'File is too large to read' },
      ]);
    });

    it('reads a lockfile well over the manifest size limit', async () => {
      const padding = `# ${'x'.repeat(5 * 1024 * 1024)}\n`;
      const { lockfiles, reader } = setup({ 'pnpm-lock.yaml': pnpmLock('2.1.3') + padding });
      expect((await lockfiles.resolverFor('.'))?.versionOf('ms', '^2.1.0')).toBe('2.1.3');
      expect(reader.problems).toEqual([]);
    });
  });

  it('reads and parses each lockfile once, however many packages ask and in what order', async () => {
    const { repo, lockfiles } = setup({ 'pnpm-lock.yaml': pnpmLock('2.1.3') });
    let reads = 0;
    const read = repo.read.bind(repo);
    repo.read = (file, maxBytes) => {
      if (file === 'pnpm-lock.yaml') reads += 1;
      return read(file, maxBytes);
    };
    await Promise.all(['.', 'a', 'b', 'a/b', '.'].map((dir) => lockfiles.resolverFor(dir)));
    await lockfiles.resolverFor('c');
    expect(reads).toBe(1);
  });
});

describe('sharing between detection and the extractors', () => {
  it('gives the same lockfiles to everyone reading one repo, and separate ones to another repo', () => {
    const a = setup({ 'package-lock.json': npmLock({}) });
    const b = setup({ 'package-lock.json': npmLock({}) });
    const other = new ManifestReader(a.repo);
    expect(lockfilesFor(a.reader, a.repo.files)).toBe(lockfilesFor(other, a.repo.files));
    expect(lockfilesFor(a.reader, a.repo.files)).not.toBe(lockfilesFor(b.reader, b.repo.files));
  });

  it('parses a lockfile once for a whole scan: detection, then each extractor', async () => {
    const files = new Map([
      ['package.json', '{ "name": "app", "dependencies": { "ms": "^2.1.0" } }'],
      ['pnpm-lock.yaml', pnpmLock('2.1.3')],
      ['index.js', ''],
    ]);
    const repo = memoryRepo(files);
    let reads = 0;
    const read = repo.read.bind(repo);
    repo.read = (file, maxBytes) => {
      if (file === 'pnpm-lock.yaml') reads += 1;
      return read(file, maxBytes);
    };
    const registry = new PackRegistry().register(jsPack);
    const { profile } = await detectRepoStack(repo, {
      availableExtractors: new Set(['npm-package']),
      registry,
    });
    const result = await runExtractors({ repoId: 'repo', repo, profile, registry });
    const ms = result.consumes.find((c) => c.reference.specifier === 'ms');
    expect((ms?.usages[0]?.details as { resolved?: string } | undefined)?.resolved).toBe('2.1.3');
    expect(reads).toBe(1);
  });
});

describe('detected framework versions', () => {
  const manifest = '{ "name": "app", "dependencies": { "react": "^18.0.0" } }';
  const locks: [string, string, string][] = [
    [
      'pnpm-lock.yaml',
      `lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      react:\n        specifier: ^18.0.0\n        version: 18.3.1(react-dom@18.3.1(react@18.3.1))\n`,
      'pnpm',
    ],
    ['yarn.lock', '# yarn lockfile v1\n\nreact@^18.0.0:\n  version "18.3.1"\n', 'yarn classic'],
    [
      'yarn.lock',
      '__metadata:\n  version: 8\n\n"react@npm:^18.0.0":\n  version: 18.3.1\n',
      'yarn berry',
    ],
    ['bun.lock', '{"packages": {"react": ["react@18.3.1", "", {}, "sha512-x"],},}', 'bun'],
    ['package-lock.json', npmLock({ react: '18.3.1' }), 'npm'],
  ];

  it.each(locks)('reads the version React was installed at from %s (%s)', async (file, text) => {
    const repo = memoryRepo(
      new Map([
        ['package.json', manifest],
        [file, text],
        ['index.js', ''],
      ]),
    );
    const { profile } = await detectRepoStack(repo, {
      availableExtractors: new Set(['npm-package', 'react']),
      registry: new PackRegistry().register(jsPack),
    });
    expect(profile.packages[0]?.frameworks).toContain('react@18.3.1');
  });

  it('falls back to the range the manifest asks for when there is no lockfile', async () => {
    const repo = memoryRepo(
      new Map([
        ['package.json', manifest],
        ['index.js', ''],
      ]),
    );
    const { profile } = await detectRepoStack(repo, {
      availableExtractors: new Set(['npm-package', 'react']),
      registry: new PackRegistry().register(jsPack),
    });
    expect(profile.packages[0]?.frameworks).toContain('react@^18.0.0');
  });

  it('falls back to the range when the lockfile is stale: written for a different range', async () => {
    const repo = memoryRepo(
      new Map([
        ['package.json', manifest],
        [
          'pnpm-lock.yaml',
          `lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      react:\n        specifier: ^17.0.0\n        version: 17.0.2\n`,
        ],
        ['index.js', ''],
      ]),
    );
    const { profile } = await detectRepoStack(repo, {
      availableExtractors: new Set(['npm-package', 'react']),
      registry: new PackRegistry().register(jsPack),
    });
    expect(profile.packages[0]?.frameworks).toContain('react@^18.0.0');
  });
});

describe('a manifest that names its package manager', () => {
  const files = (packageManager: string | undefined) =>
    new Map([
      [
        'package.json',
        JSON.stringify({
          name: 'app',
          ...(packageManager === undefined ? {} : { packageManager }),
          dependencies: { react: '^18.0.0', ms: '^2.1.0' },
        }),
      ],
      [
        'package-lock.json',
        JSON.stringify({
          packages: {
            'node_modules/react': { version: '18.2.0' },
            'node_modules/ms': { version: '2.0.5' },
          },
        }),
      ],
      [
        'pnpm-lock.yaml',
        `lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      react:\n        specifier: ^18.0.0\n        version: 18.3.1\n      ms:\n        specifier: ^2.1.0\n        version: 2.1.3\n`,
      ],
      ['index.js', ''],
    ]);

  async function scanWith(packageManager: string | undefined) {
    const repo = memoryRepo(files(packageManager));
    const registry = new PackRegistry().register(jsPack);
    const { profile } = await detectRepoStack(repo, {
      availableExtractors: new Set(['npm-package', 'react']),
      registry,
    });
    const result = await runExtractors({ repoId: 'repo', repo, profile, registry });
    const ms = result.consumes.find((c) => c.reference.specifier === 'ms');
    return {
      react: profile.packages[0]?.frameworks.find((f) => f.startsWith('react@')),
      ms: (ms?.usages[0]?.details as { resolved?: string } | undefined)?.resolved,
    };
  }

  it('is read from the lockfile that manager writes, by detection and by the extractor', async () => {
    expect(await scanWith('npm@10.9.0')).toEqual({ react: 'react@18.2.0', ms: '2.0.5' });
    expect(await scanWith('pnpm@9.1.0')).toEqual({ react: 'react@18.3.1', ms: '2.1.3' });
  });

  it('otherwise takes pnpm\u2019s, as the order goes', async () => {
    expect(await scanWith(undefined)).toEqual({ react: 'react@18.3.1', ms: '2.1.3' });
  });
});
