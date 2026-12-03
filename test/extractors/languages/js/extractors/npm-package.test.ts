import { describe, expect, it } from 'vitest';
import { memoryRepo } from '../../../../../src/extractors/core/memory-repo.js';
import { runExtractors } from '../../../../../src/extractors/core/pipeline.js';
import { PackRegistry } from '../../../../../src/extractors/core/registry.js';
import { detectRepoStack } from '../../../../../src/extractors/detect/detect.js';
import { jsPack } from '../../../../../src/extractors/languages/js/pack.js';

async function scan(files: Record<string, string>) {
  const repo = memoryRepo(new Map(Object.entries(files)));
  const registry = new PackRegistry().register(jsPack);
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: new Set(['npm-package']),
    registry,
  });
  return runExtractors({ repoId: 'repo', repo, profile, registry });
}

describe('npm-package', () => {
  it('records dependencies of a package without a name, but exposes nothing', async () => {
    const result = await scan({
      'package.json': '{ "dependencies": { "express": "^5.1.0" } }',
      'index.js': '',
    });
    expect(result.exposes).toEqual([]);
    expect(result.consumes.map((c) => c.reference.specifier)).toEqual(['express']);
  });

  it('leaves a manifest that is not JSON to stack detection, which reports it', async () => {
    const repo = memoryRepo(
      new Map([
        ['package.json', '{ "name": "broken", '],
        ['index.js', ''],
      ]),
    );
    const registry = new PackRegistry().register(jsPack);
    const detection = await detectRepoStack(repo, {
      availableExtractors: new Set(['npm-package']),
      registry,
    });
    expect(detection.problems[0]?.message).toMatch(/^Could not parse json/);
    expect(detection.profile.packages[0]?.extractors).toEqual([]);
  });

  it('reports a manifest whose fields have the wrong type, and keeps the scan going', async () => {
    const result = await scan({ 'package.json': '{ "name": "odd", "bin": 5 }', 'index.js': '' });
    expect(result.runs[0]?.status).toBe('ok');
    expect(result.exposes).toEqual([]);
    expect(result.problems).toEqual([
      { path: 'package.json', message: expect.stringMatching(/^Unexpected structure/) as string },
    ]);
  });

  it('scans each workspace package with its own manifest and the root lockfile', async () => {
    const result = await scan({
      'package.json': '{ "name": "monorepo", "private": true, "workspaces": ["packages/*"] }',
      'package-lock.json': JSON.stringify({
        lockfileVersion: 3,
        packages: {
          'node_modules/dayjs': { version: '1.11.13' },
          'packages/ui/node_modules/dayjs': { version: '1.10.0' },
        },
      }),
      'packages/ui/package.json':
        '{\n  "name": "@mono/ui",\n  "version": "0.1.0",\n  "dependencies": {\n    "dayjs": "^1.10.0"\n  }\n}',
      'packages/ui/index.js': '',
    });
    expect(result.exposes.map((e) => [e.contractId, e.location.path])).toEqual([
      ['repo:package:monorepo', 'package.json'],
      ['repo:packages/ui:package:@mono/ui', 'packages/ui/package.json'],
    ]);
    // The package's own nested install wins over the hoisted one.
    expect(result.consumes[0]?.usages[0]).toMatchObject({
      location: { path: 'packages/ui/package.json', line: 5 },
      details: { group: 'dependencies', range: '^1.10.0', resolved: '1.10.0' },
    });
  });
});
