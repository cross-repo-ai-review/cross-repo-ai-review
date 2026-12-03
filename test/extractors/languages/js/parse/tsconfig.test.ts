import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ManifestReader } from '../../../../../src/extractors/contracts/manifest-reader.js';
import { createRepoFiles } from '../../../../../src/extractors/core/repo-files.js';
import { loadTsconfigAliases } from '../../../../../src/extractors/languages/js/parse/tsconfig.js';

describe('loadTsconfigAliases', () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  async function load(files: Record<string, string>) {
    dir = await mkdtemp(path.join(tmpdir(), 'crr-tsconfig-'));
    for (const [name, content] of Object.entries(files)) {
      await mkdir(path.join(dir, path.dirname(name)), { recursive: true });
      await writeFile(path.join(dir, name), content);
    }
    const reader = new ManifestReader(createRepoFiles(dir, Object.keys(files)));
    const aliases = await loadTsconfigAliases(new Set(Object.keys(files)), reader);
    return { aliases, problems: reader.problems };
  }

  it('resolves inherited paths against the config that declared them', async () => {
    const { aliases, problems } = await load({
      'tsconfig.base.json': '{ "compilerOptions": { "paths": { "@acme/*": ["libs/*/src"] } } }',
      // Comments and trailing commas are valid in tsconfig files.
      'apps/web/tsconfig.json':
        '{ /* web */ "extends": "../../tsconfig.base", "compilerOptions": { "strict": true, }, }',
    });
    expect(problems).toEqual([]);
    expect(aliases.get('apps/web')).toEqual([{ pattern: '@acme/*', targets: ['libs/*/src'] }]);
  });

  it('resolves paths against baseUrl and adds a baseUrl lookup for bare imports', async () => {
    const { aliases } = await load({
      'tsconfig.json': '{ "compilerOptions": { "baseUrl": "./src", "paths": { "@/*": ["./*"] } } }',
    });
    expect(aliases.get('.')).toEqual([
      { pattern: '@/*', targets: ['src/*'] },
      { pattern: '*', targets: ['src/*'] },
    ]);
  });

  it('lets a child override its parent and ignores package base configs', async () => {
    const { aliases } = await load({
      'base.json': '{ "compilerOptions": { "paths": { "@old/*": ["old/*"] } } }',
      'tsconfig.json':
        '{ "extends": ["@tsconfig/node24/tsconfig.json", "./base.json"], "compilerOptions": { "paths": { "@/*": ["src/*"] } } }',
    });
    expect(aliases.get('.')).toEqual([{ pattern: '@/*', targets: ['src/*'] }]);
  });

  it('prefers tsconfig.json over jsconfig.json in the same directory', async () => {
    const { aliases } = await load({
      'jsconfig.json': '{ "compilerOptions": { "paths": { "@js/*": ["js/*"] } } }',
      'tsconfig.json': '{ "compilerOptions": { "paths": { "@ts/*": ["ts/*"] } } }',
    });
    expect(aliases.get('.')).toEqual([{ pattern: '@ts/*', targets: ['ts/*'] }]);
  });

  it('drops targets outside the repo and survives extends cycles', async () => {
    const { aliases } = await load({
      'a.json': '{ "extends": "./tsconfig.json" }',
      'tsconfig.json':
        '{ "extends": "./a.json", "compilerOptions": { "paths": { "x": ["../../outside/x"] } } }',
    });
    expect(aliases.get('.')).toEqual([{ pattern: 'x', targets: [] }]);
  });

  it('records an unreadable config as a problem', async () => {
    const { aliases, problems } = await load({
      'tsconfig.json': '{ "compilerOptions": { "paths": 5 } }',
    });
    expect(aliases.get('.')).toEqual([]);
    expect(problems).toEqual([
      { path: 'tsconfig.json', message: 'Could not read compiler options' },
    ]);
  });
});
