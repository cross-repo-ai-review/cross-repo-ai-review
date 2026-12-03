import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { checkConformance } from '../../../src/extractors/core/conformance.js';
import { memoryRepo } from '../../../src/extractors/core/memory-repo.js';
import { runExtractors } from '../../../src/extractors/core/pipeline.js';
import { PackRegistry } from '../../../src/extractors/core/registry.js';
import { detectRepoStack } from '../../../src/extractors/detect/detect.js';
import { loadCases } from '../../conformance/fixtures.js';
import { featureFlags, flagsPack } from './flags-pack.js';

// The worked example of docs/guides/authoring-an-extractor.md. It is real code that is run, so the
// guide cannot drift from what works: the last test fails when the guide stops showing this file.

const scan = async (files: Record<string, string>) => {
  const registry = new PackRegistry().register(flagsPack);
  const repo = memoryRepo(new Map(Object.entries(files)));
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: new Set(['feature-flags']),
    registry,
  });
  return runExtractors({ repoId: 'shop', repo, profile, registry });
};

describe('the authoring guide’s example extractor', () => {
  it('passes the conformance kit on its fixtures', async () => {
    const cases = await loadCases('flags', 'feature-flags');
    expect(cases.length).toBeGreaterThan(0);
    expect(await checkConformance({ pack: flagsPack, extractor: featureFlags, cases })).toEqual([]);
  });

  it('finds the flags of a repo and says where they are written', async () => {
    const result = await scan({
      'config/flags.json': '{\n  "flags": {\n    "dark-mode": { "type": "boolean" }\n  }\n}\n',
    });
    expect(result.exposes).toMatchObject([
      {
        kind: 'config-key',
        name: 'flag:dark-mode',
        location: { path: 'config/flags.json', line: 3 },
        signature: { type: 'boolean' },
        confidence: 'high',
      },
    ]);
    expect(result.runs.map((r) => `${r.extractor}:${r.status}`)).toEqual(['feature-flags:ok']);
  });

  it('records a flags file it cannot read as a problem, and carries on', async () => {
    const result = await scan({
      'flags.json': '{ "flags": { "x": { "type": "color" } } }',
      'a/flags.json': '{ not json',
      'b/flags.json': '{ "flags": { "ok": { "type": "number", "default": 3 } } }',
    });
    expect(result.exposes.map((e) => e.name)).toEqual(['flag:ok']);
    expect(result.problems.map((p) => p.path).sort()).toEqual(['a/flags.json', 'flags.json']);
    expect(result.runs[0]?.status).toBe('ok');
  });

  it('is shown in full in the guide', async () => {
    const guide = await readFile('docs/guides/authoring-an-extractor.md', 'utf8');
    const code = (await readFile('test/extractors/authoring/flags-pack.ts', 'utf8')).trim();
    expect(guide).toContain(code);
  });
});
