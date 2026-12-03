import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defineLanguagePack } from '../../src/extractors/contracts/sdk.js';
import { checkConformance } from '../../src/extractors/core/conformance.js';
import { defaultRegistry } from '../../src/extractors/core/packs.js';
import { installToolchains } from '../../src/extractors/toolchains/index.js';
import { clearToolchains } from '../../src/extractors/contracts/toolchain.js';
import { findPython } from '../helpers/python.js';
import { loadCases } from './fixtures.js';

// The Python pack's parser runs in a sidecar the host installs; its extractors are checked when a Python exists.
const python = findPython();
const NEEDS_PYTHON = new Set(['python']);
let toolchains: ReturnType<typeof installToolchains> | undefined;
beforeAll(() => {
  if (python !== undefined) toolchains = installToolchains({ python: { python: python.bin } });
});
afterAll(async () => {
  await toolchains?.close();
  clearToolchains();
});

// Every built-in pack and extractor must pass the conformance kit before it ships
// (architecture: Conformance and production standards).
describe.each(
  defaultRegistry()
    .packs()
    .map((p) => [p.id, p] as const),
)('pack %s', (_id, pack) => {
  it('is a valid SDK pack', () => {
    expect(() => defineLanguagePack(pack)).not.toThrow();
  });

  const skip = NEEDS_PYTHON.has(pack.id) && python === undefined;
  it.skipIf(skip).each(pack.extractors.map((e) => [e.name, e] as const))(
    'extractor %s passes the conformance kit',
    async (_name, extractor) => {
      const cases = await loadCases(pack.id, extractor.name);
      expect(await checkConformance({ pack, extractor, cases })).toEqual([]);
    },
  );
});
