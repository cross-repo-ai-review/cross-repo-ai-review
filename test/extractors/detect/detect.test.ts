import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { detectStack } from '../../../src/extractors/detect/detect.js';
import { defineLanguagePack, SDK_VERSION } from '../../../src/extractors/contracts/sdk.js';
import { defaultRegistry } from '../../../src/extractors/core/packs.js';
import {
  KNOWN_EXTRACTOR_NAMES,
  type ExtractorName,
} from '../../../src/extractors/contracts/profile.js';

const FIXTURES = path.resolve('test/fixtures/detect');
const ALL: ReadonlySet<ExtractorName> = new Set(KNOWN_EXTRACTOR_NAMES);
const detect = (fixture: string, availableExtractors = ALL) =>
  detectStack(path.join(FIXTURES, fixture), { availableExtractors });

describe('detectStack golden fixtures', () => {
  it('detects a Vite + React Module Federation host', async () => {
    const { profile, problems } = await detect('mfe-vite-react');
    expect(problems).toEqual([]);
    expect(profile).toEqual({
      packages: [
        {
          path: '.',
          languages: ['javascript'],
          runtimes: ['browser'],
          frameworks: ['react@18.3.1'],
          bundler: 'vite@5.4.21',
          federation: '@module-federation/vite@1.23.3',
          packageManager: 'npm',
          extractors: [
            'js-modules',
            'react',
            'module-federation',
            'browser-shared-state',
            'npm-package',
            'http-client',
            'env-config',
          ],
        },
      ],
      unsupported: [],
    });
  });

  it('finds built-in webpack federation from the config text in a TypeScript repo', async () => {
    const { profile } = await detect('webpack-mf-ts');
    expect(profile.packages[0]).toMatchObject({
      languages: ['typescript'],
      frameworks: ['react@^19.0.0'],
      bundler: 'webpack@^5.97.1',
      federation: 'webpack@^5.97.1',
      packageManager: 'pnpm',
    });
  });

  it('splits a pnpm monorepo into workspace and Python packages', async () => {
    const { profile, problems } = await detect('pnpm-monorepo');
    expect(problems).toEqual([]);
    const byPath = Object.fromEntries(profile.packages.map((p) => [p.path, p]));
    expect(Object.keys(byPath)).toEqual([
      '.',
      'apps/api',
      'apps/web',
      'packages/ui',
      'services/ml',
    ]);
    expect(byPath['apps/web']).toMatchObject({
      frameworks: ['vue@^3.5.0'],
      bundler: 'vite@^6.0.0',
      runtimes: ['browser'],
      packageManager: 'pnpm',
    });
    expect(byPath['apps/web']?.extractors).toContain('vue');
    expect(byPath['apps/api']).toMatchObject({ languages: ['typescript'], runtimes: ['node'] });
    expect(byPath['apps/api']?.frameworks).toEqual([
      '@prisma/client@^6.0.0',
      'express@^5.1.0',
      'kafkajs@^2.2.4',
      'prisma',
    ]);
    expect(byPath['apps/api']?.extractors).toEqual(
      expect.arrayContaining(['http-node', 'events', 'db-schema']),
    );
    expect(byPath['packages/ui']?.extractors).toContain('web-components');
    expect(byPath['services/ml']).toMatchObject({
      languages: ['python'],
      runtimes: ['python'],
      packageManager: 'pip',
    });
    expect(byPath['services/ml']?.extractors).toContain('http-python');
  });

  it('keeps an excluded workspace inside the root package', async () => {
    const { profile } = await detect('pnpm-monorepo');
    expect(profile.packages.map((p) => p.path)).not.toContain('packages/legacy');
  });

  it('reads pyproject and requirements for a Python service', async () => {
    const { profile, problems } = await detect('python-service');
    expect(problems).toEqual([]);
    expect(profile.packages[0]).toEqual({
      path: '.',
      languages: ['python'],
      runtimes: ['python'],
      frameworks: ['alembic', 'fastapi@0.115.0', 'httpx@0.27.0', 'pydantic-settings', 'sqlalchemy'],
      packageManager: 'uv',
      extractors: [
        'http-python',
        'http-client',
        'db-schema',
        'env-config',
        'python-modules',
        'python-package',
      ],
    });
  });

  it('reports languages and frameworks that no extractor covers', async () => {
    const { profile } = await detect('polyglot');
    expect(profile.unsupported).toEqual(['go', 'solid-js']);
  });

  it('runs only available extractors and reports the rest as unsupported', async () => {
    const { profile } = await detect(
      'mfe-vite-react',
      new Set(['js-modules', 'react', 'npm-package']),
    );
    expect(profile.packages[0]?.extractors).toEqual(['js-modules', 'react', 'npm-package']);
    expect(profile.unsupported).toEqual(['@module-federation/vite', 'deployment-config']);
  });

  it('reports every language as unsupported when no extractor is available', async () => {
    const { profile } = await detect('python-service', new Set());
    expect(profile.packages[0]?.extractors).toEqual([]);
    expect(profile.unsupported).toContain('python');
  });
});

describe('detectStack on untrusted input', () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  async function repo(files: Record<string, string>): Promise<string> {
    dir = await mkdtemp(path.join(tmpdir(), 'crr-detect-'));
    for (const [name, content] of Object.entries(files)) {
      await mkdir(path.join(dir, path.dirname(name)), { recursive: true });
      await writeFile(path.join(dir, name), content);
    }
    return dir;
  }

  it('records a broken manifest as a problem and keeps going', async () => {
    const root = await repo({ 'package.json': '{ "dependencies": ', 'src/index.js': 'export {};' });
    const { profile, problems } = await detectStack(root, { availableExtractors: ALL });
    expect(problems).toEqual([
      { path: 'package.json', message: expect.stringContaining('Could not parse json') as string },
    ]);
    expect(profile.packages[0]?.languages).toEqual(['javascript']);
  });

  it('records a manifest with the wrong shape as a problem', async () => {
    const root = await repo({ 'package.json': '{ "dependencies": ["react"] }' });
    const { problems } = await detectStack(root, { availableExtractors: ALL });
    expect(problems[0]?.message).toMatch(/^Unexpected structure/);
  });

  it('never scans dependencies, build output or symlinked files', async () => {
    const root = await repo({
      'package.json': '{ "dependencies": {} }',
      'node_modules/react/package.json': '{ "dependencies": { "vue": "3.0.0" } }',
      'dist/bundle.js': '',
      'src/app.ts': '',
    });
    const outside = await mkdtemp(path.join(tmpdir(), 'crr-outside-'));
    try {
      await writeFile(path.join(outside, 'main.go'), 'package main');
      await symlink(path.join(outside, 'main.go'), path.join(root, 'linked.go'));
      const { profile } = await detectStack(root, { availableExtractors: ALL });
      expect(profile.packages[0]?.languages).toEqual(['typescript']);
      expect(profile.unsupported).toEqual([]);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
});

describe('detectStack with legacy and new languages', () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  async function repo(files: Record<string, string>): Promise<string> {
    dir = await mkdtemp(path.join(tmpdir(), 'crr-legacy-'));
    for (const [name, content] of Object.entries(files)) {
      await mkdir(path.join(dir, path.dirname(name)), { recursive: true });
      await writeFile(path.join(dir, name), content);
    }
    return dir;
  }

  it('detects AngularJS 1.x and reports it as unsupported', async () => {
    const root = await repo({
      'package.json': '{ "dependencies": { "angular": "1.8.3" } }',
      'src/app.js': "angular.module('app', []);",
    });
    const { profile } = await detectStack(root, { availableExtractors: ALL });
    expect(profile.packages[0]?.frameworks).toEqual(['angularjs@1.8.3']);
    expect(profile.unsupported).toEqual(['angularjs']);
  });

  it.each([
    ['.python-version', { '.python-version': '2.7.18\n' }],
    ['runtime.txt', { 'runtime.txt': 'python-2.7.18' }],
    ['Pipfile', { Pipfile: '[requires]\npython_version = "2.7"\n' }],
    [
      'requires-python',
      { 'pyproject.toml': '[project]\nname = "legacy"\nrequires-python = ">=2.7, <3"\n' },
    ],
  ])('detects Python 2 from %s and reports it as unsupported', async (_signal, files) => {
    const root = await repo({ ...files, 'app/main.py': 'print "hello"' });
    const { profile } = await detectStack(root, { availableExtractors: ALL });
    expect(profile.unsupported).toContain('python2');
    expect(profile.packages[0]?.languages).toEqual(['python']);
  });

  it('does not mistake Python 3 projects for Python 2', async () => {
    const root = await repo({
      '.python-version': '3.12.4',
      'pyproject.toml': '[project]\nname = "modern"\nrequires-python = ">=3.10, <4"\n',
      'app/main.py': 'print("hello")',
    });
    const { profile } = await detectStack(root, { availableExtractors: ALL });
    expect(profile.unsupported).toEqual([]);
  });

  it('adds a language through the registry alone, with no change to the engine', async () => {
    const root = await repo({ 'go.mod': 'module example.com/worker', 'main.go': 'package main' });
    expect((await detectStack(root, { availableExtractors: ALL })).profile.unsupported).toEqual([
      'go',
    ]);

    const goPack = defineLanguagePack({
      id: 'go',
      version: '0.1.0',
      sdkVersion: SDK_VERSION,
      languages: ['go'],
      extensions: ['.go'],
      parsers: [],
      extractors: [],
      detection: {
        languageExtractor: 'go-modules',
        analyse: (pkg) =>
          Promise.resolve(
            pkg.files.includes('go.mod')
              ? { languages: ['go'], detections: [], applicable: ['go-modules'], runtimes: ['go'] }
              : undefined,
          ),
      },
    });
    const registry = defaultRegistry().register(goPack);
    const { profile } = await detectStack(root, {
      availableExtractors: new Set([...ALL, 'go-modules']),
      registry,
    });
    expect(profile.unsupported).toEqual([]);
    expect(profile.packages[0]).toMatchObject({
      languages: ['go'],
      runtimes: ['go'],
      extractors: ['go-modules'],
    });
  });
});
