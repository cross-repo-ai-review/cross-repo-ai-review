import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clearToolchains } from '../../../../../src/extractors/contracts/toolchain.js';
import { memoryRepo } from '../../../../../src/extractors/core/memory-repo.js';
import { runExtractors } from '../../../../../src/extractors/core/pipeline.js';
import { PackRegistry } from '../../../../../src/extractors/core/registry.js';
import { detectRepoStack } from '../../../../../src/extractors/detect/detect.js';
import { pythonPack } from '../../../../../src/extractors/languages/python/pack.js';
import { installToolchains } from '../../../../../src/extractors/toolchains/index.js';
import { findPython } from '../../../../helpers/python.js';

const python = findPython();

async function scan(files: Record<string, string>) {
  const repo = memoryRepo(new Map(Object.entries({ 'requirements.txt': 'flask\n', ...files })));
  const registry = new PackRegistry().register(pythonPack);
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: new Set(['env-config']),
    registry,
  });
  return runExtractors({ repoId: 'repo', repo, profile, registry });
}

describe.skipIf(python === undefined)('env-config (Python reads)', () => {
  let toolchains: ReturnType<typeof installToolchains>;
  beforeAll(() => {
    toolchains = installToolchains({ python: { python: python?.bin ?? 'python3' } });
  });
  afterAll(async () => {
    await toolchains.close();
    clearToolchains();
  });

  it('reads subscripts as required and get / getenv as optional, also through imports', async () => {
    const result = await scan({
      'a.py': `import os as o
from os import environ as env, getenv
a = o.environ["A"]
b = o.environ.get("B")
c = getenv("C", "x")
d = env["D"]`,
    });
    expect(result.consumes.map((c) => [c.reference.name, c.usages[0]?.details])).toEqual([
      ['A', { required: true }],
      ['B', { required: false }],
      ['C', { required: false }],
      ['D', { required: true }],
    ]);
  });

  it('skips writes, dynamic names and other objects', async () => {
    const result = await scan({
      'a.py': `import os
os.environ["A"] = "1"
os.getenv(name)
config.get("B")
settings.environ["C"]`,
    });
    expect(result.consumes).toEqual([]);
  });
});
