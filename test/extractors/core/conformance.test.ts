import { describe, expect, it } from 'vitest';
import {
  checkConformance,
  type ConformanceCase,
} from '../../../src/extractors/core/conformance.js';
import type { ExtractorManifest } from '../../../src/extractors/contracts/sdk.js';
import { sha256Of } from '../../../src/lib/hash.js';
import { exportsPerFile, fakeExtractor, fakePack } from './fakes.js';

const CASE: ConformanceCase = {
  name: 'basic',
  dialect: 'v1',
  files: new Map([
    ['src/a.fake', 'alpha'],
    ['src/b.fake', 'beta'],
  ]),
};

const check = (extractor: ExtractorManifest, cases: ConformanceCase[] = [CASE]) =>
  checkConformance({ pack: fakePack([extractor]), extractor, cases, budget: { timeMs: 200 } });

// The kit is only useful if it fails bad extractors, so each check is proven against one.
describe('conformance kit', () => {
  it('passes a well-behaved extractor', async () => {
    expect(await check(fakeExtractor('fake-modules', exportsPerFile))).toEqual([]);
  });

  it('passes when the golden output matches, and fails when it does not', async () => {
    const extractor = fakeExtractor('fake-modules', exportsPerFile);
    const stored = (name: string, file: string) => ({
      kind: 'function',
      name,
      location: { path: file, line: 1 },
      signature: { params: [] },
      confidence: 'high',
      contractId: `conformance:function:${name}`,
      signatureHash: sha256Of({ kind: 'function', name, signature: { params: [] } }),
      packagePath: '.',
      producedBy: 'fake-modules@1.0.0',
    });
    const golden = {
      exposes: [stored('alpha', 'src/a.fake'), stored('beta', 'src/b.fake')],
      consumes: [],
    };
    expect(await check(extractor, [{ ...CASE, expected: golden }])).toEqual([]);

    const wrong = { ...golden, exposes: [stored('alpha', 'src/a.fake')] };
    expect(await check(extractor, [{ ...CASE, expected: wrong }])).toEqual([
      'fake-modules / basic: output differs from the golden expected output',
    ]);
  });

  it('fails an extractor whose output is not deterministic', async () => {
    let calls = 0;
    const flaky = fakeExtractor('fake-flaky', async (input, context) => {
      const output = await exportsPerFile(input, context);
      calls++;
      return { ...output, problems: [{ path: 'src/a.fake', message: `run ${calls}` }] };
    });
    expect(await check(flaky)).toEqual(
      expect.arrayContaining(['fake-flaky / basic: output differs between two identical runs']),
    );
  });

  it('fails an extractor whose output depends on file order', async () => {
    const orderSensitive = fakeExtractor('fake-order', async (input, context) => {
      const output = await exportsPerFile(input, context);
      const firstFile = input.files[0] ?? '';
      return { ...output, problems: [{ path: firstFile, message: 'first file seen' }] };
    });
    expect(await check(orderSensitive)).toContain(
      'fake-order / basic: output depends on file order',
    );
  });

  it('fails an extractor that crashes on malformed input', async () => {
    const fragile = fakeExtractor('fake-fragile', async (input, context) => {
      for (const file of input.files) {
        const read = await context.repo.read(file, 10_000);
        if (read.ok && read.text.length === 0) throw new Error('cannot handle empty files');
      }
      return exportsPerFile(input, context);
    });
    const failures = await check(fragile);
    expect(failures).toContain('fake-fragile / basic: failed on empty src/a.fake');
  });

  it('fails an extractor that runs over its time budget', async () => {
    const slow = fakeExtractor('fake-slow', () => new Promise(() => undefined));
    expect((await check(slow))[0]).toMatch(/^fake-slow \/ basic: status timeout/);
  });

  it('fails an extractor without a fixture for every dialect it supports', async () => {
    const twoDialects = fakeExtractor('fake-modules', exportsPerFile, [
      { framework: 'fake', range: '>=1 <2', dialect: 'v1' },
      { framework: 'fake', range: '>=2', dialect: 'v2' },
    ]);
    expect(await check(twoDialects)).toEqual(['fake-modules: no fixture for dialects v2']);
    expect(await check(twoDialects, [])).toEqual([
      'fake-modules: no fixture cases',
      'fake-modules: no fixture for dialects v1, v2',
    ]);
  });
});
