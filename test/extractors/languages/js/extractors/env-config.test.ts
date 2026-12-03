import { describe, expect, it } from 'vitest';
import { memoryRepo } from '../../../../../src/extractors/core/memory-repo.js';
import { runExtractors } from '../../../../../src/extractors/core/pipeline.js';
import { PackRegistry } from '../../../../../src/extractors/core/registry.js';
import { detectRepoStack } from '../../../../../src/extractors/detect/detect.js';
import { jsPack } from '../../../../../src/extractors/languages/js/pack.js';

async function scan(files: Record<string, string>) {
  const repo = memoryRepo(
    new Map(Object.entries({ 'package.json': '{ "name": "web" }', ...files })),
  );
  const registry = new PackRegistry().register(jsPack);
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: new Set(['env-config']),
    registry,
  });
  return runExtractors({ repoId: 'repo', repo, profile, registry });
}
const reads = (r: Awaited<ReturnType<typeof scan>>) =>
  r.consumes.map((c) => [c.reference.name, c.usages.map((u) => u.details)] as const);

describe('env-config (JS reads)', () => {
  it('reads process.env, import.meta.env and destructuring, with fallbacks', async () => {
    const result = await scan({
      'a.ts': `const a = process.env.A;
const b = process.env['B'] ?? 'x';
const c = import.meta.env.C;
const { D, E = 'e' } = process.env;`,
    });
    expect(reads(result)).toEqual([
      ['A', [{ required: true }]],
      ['B', [{ required: false }]],
      ['C', [{ required: true }]],
      ['D', [{ required: true }]],
      ['E', [{ required: false }]],
    ]);
  });

  it('skips writes, other objects and computed names', async () => {
    const result = await scan({
      'a.js': `process.env.A = '1'; process.env.B ||= '2'; config.env.C; process.env[name]; env.D;`,
    });
    expect(result.consumes).toEqual([]);
  });

  it('merges repeated reads of one variable into one list of uses', async () => {
    const result = await scan({ 'a.js': 'process.env.A;\nprocess.env.A;\n' });
    expect(result.consumes).toHaveLength(1);
    expect(result.consumes[0]?.usages.map((u) => u.location.line)).toEqual([1, 2]);
  });
});
