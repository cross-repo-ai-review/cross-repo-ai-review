import { describe, expect, it } from 'vitest';
import { contractId } from '../../../src/extractors/contracts/ids.js';
import { canonicalJson, sha256Of } from '../../../src/lib/hash.js';
import { memoryRepo } from '../../../src/extractors/core/memory-repo.js';
import { runExtractors } from '../../../src/extractors/core/pipeline.js';
import { PackRegistry } from '../../../src/extractors/core/registry.js';
import { detectRepoStack } from '../../../src/extractors/detect/detect.js';
import type { ExtractorManifest } from '../../../src/extractors/contracts/sdk.js';
import { exportsPerFile, fakeExtractor, fakePack } from './fakes.js';

const FILES = new Map([
  ['src/b.fake', 'beta'],
  ['src/a.fake', 'alpha'],
  ['README.md', '# not claimed by the fake pack'],
]);

async function run(
  extractors: ExtractorManifest[],
  options: {
    budget?: Parameters<typeof runExtractors>[0]['budget'];
    createSession?: () => Promise<unknown>;
  } = {},
) {
  const registry = new PackRegistry().register(fakePack(extractors, options.createSession));
  const repo = memoryRepo(FILES);
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: new Set(extractors.map((e) => e.name)),
    registry,
  });
  return runExtractors({
    repoId: 'Shop-Web',
    repo,
    profile,
    registry,
    ...(options.budget === undefined ? {} : { budget: options.budget }),
  });
}

describe('runExtractors', () => {
  describe('end-to-end directories from a pack', () => {
    const scanWith = async (e2eDirs: (() => Promise<readonly string[]>) | undefined) => {
      const pack = { ...fakePack([fakeExtractor('fake-modules', exportsPerFile)]), e2eDirs };
      const registry = new PackRegistry().register(pack);
      const repo = memoryRepo(
        new Map([
          ['src/a.fake', 'alpha'],
          ['browser/b.fake', 'beta'],
          ['browser/deep/c.fake', 'gamma'],
        ]),
      );
      const { profile } = await detectRepoStack(repo, {
        availableExtractors: new Set(['fake-modules']),
        registry,
      });
      return runExtractors({ repoId: 'Shop-Web', repo, profile, registry });
    };

    it('records the directories and counts the files under them as end-to-end', async () => {
      const result = await scanWith(() => Promise.resolve(['browser']));
      expect(result.e2eDirs).toEqual(['browser']);
      expect(result.fileClasses).toEqual({ production: 1, test: 0, story: 0, e2e: 2 });
    });

    it('has none when the pack reads none, and when it does not read any', async () => {
      expect((await scanWith(() => Promise.resolve([]))).e2eDirs).toEqual([]);
      const without = await scanWith(undefined);
      expect(without.e2eDirs).toEqual([]);
      expect(without.fileClasses.e2e).toBe(0);
    });

    it('records a problem and goes on when the pack cannot read them', async () => {
      const result = await scanWith(() => Promise.reject(new Error('config exploded')));
      expect(result.e2eDirs).toEqual([]);
      expect(result.problems).toEqual([
        {
          path: '.',
          message:
            'pack fake@1.0.0 could not read its end-to-end test directories: config exploded',
        },
      ]);
      // The scan itself was not lost.
      expect(result.exposes).toHaveLength(3);
    });
  });

  describe('scan coverage', () => {
    // src/a.fake and src/b.fake are handed to extractors; README.md is not claimed by the pack.
    const withProblems = (paths: string[]) =>
      fakeExtractor('fake-modules', async (input, context) => ({
        ...(await exportsPerFile(input, context)),
        problems: paths.map((path) => ({ path, message: 'unknown syntax' })),
      }));

    it('counts the files handed over, not the rest of the repo, and none as unread when all is well', async () => {
      const result = await run([fakeExtractor('fake-modules', exportsPerFile)]);
      expect(result.scanCoverage).toEqual({ files: 2, notFullyRead: 0 });
    });

    it('counts a file with a recorded problem as not fully read, once, and ignores a package-level problem', async () => {
      const result = await run([
        withProblems(['src/a.fake', 'src/a.fake', '.']),
        // A second extractor reading the same files must not count them twice.
        fakeExtractor('fake-other', () => ({ exposes: [], consumes: [], problems: [] })),
      ]);
      expect(result.scanCoverage).toEqual({ files: 2, notFullyRead: 1 });
    });

    it('counts the files an extractor was never given when it goes over its file budget', async () => {
      const result = await run([fakeExtractor('fake-modules', exportsPerFile)], {
        budget: { maxFiles: 1 },
      });
      expect(result.scanCoverage).toEqual({ files: 2, notFullyRead: 1 });
    });

    it('counts every file of a run that failed, timed out or returned invalid output', async () => {
      const boom = fakeExtractor('fake-boom', () => {
        throw new Error('parser exploded');
      });
      expect((await run([boom])).scanCoverage).toEqual({ files: 2, notFullyRead: 2 });

      const slow = fakeExtractor('fake-slow', () => new Promise(() => undefined));
      expect((await run([slow], { budget: { timeMs: 20 } })).scanCoverage).toEqual({
        files: 2,
        notFullyRead: 2,
      });

      const invalid = fakeExtractor('fake-invalid', () => ({ nope: true }) as never);
      expect((await run([invalid])).scanCoverage).toEqual({ files: 2, notFullyRead: 2 });
    });

    it('counts the files whose contracts were cut by the output budget', async () => {
      const result = await run([fakeExtractor('fake-modules', exportsPerFile)], {
        budget: { maxContracts: 1 },
      });
      // Contracts are sorted by file, so the one kept is src/a.fake's and src/b.fake's was cut.
      expect(result.scanCoverage).toEqual({ files: 2, notFullyRead: 1 });
    });

    it('does not let a healthy extractor hide the files another one lost', async () => {
      const result = await run([
        fakeExtractor('fake-boom', () => {
          throw new Error('parser exploded');
        }),
        fakeExtractor('fake-modules', exportsPerFile),
      ]);
      expect(result.scanCoverage).toEqual({ files: 2, notFullyRead: 2 });
    });
  });

  it('counts the repo files by class with the rules of the registered packs', async () => {
    const result = await run([fakeExtractor('fake-modules', exportsPerFile)]);
    // The fake pack declares no rules, so every file is production code.
    expect(result.fileClasses).toEqual({ production: 3, test: 0, story: 0, e2e: 0 });
  });

  it('stores contracts with stable ids, signature hashes and their producer, in a fixed order', async () => {
    const result = await run([fakeExtractor('fake-modules', exportsPerFile)]);
    expect(result.problems).toEqual([]);
    expect(result.schemaVersion).toBe(1);
    expect(result.exposes.map((c) => [c.contractId, c.location.path, c.producedBy])).toEqual([
      ['shop-web:function:alpha', 'src/a.fake', 'fake-modules@1.0.0'],
      ['shop-web:function:beta', 'src/b.fake', 'fake-modules@1.0.0'],
    ]);
    expect(result.exposes[0]?.signatureHash).toBe(
      sha256Of({ kind: 'function', name: 'alpha', signature: { params: [] } }),
    );
    expect(result.extractorVersions).toEqual({ 'fake-modules': '1.0.0' });
    expect(result.parserVersions).toEqual({ 'fake-parser': '2.0.0' });
    expect(result.runs).toEqual([
      expect.objectContaining({
        extractor: 'fake-modules',
        status: 'ok',
        files: 2, // README.md is not a `.fake` file, so the extractor never sees it
        exposes: 2,
        confidence: { high: 2, possible: 0 },
      }),
    ]);
  });

  it('contains an extractor that throws, synchronously or not, and still runs the others', async () => {
    const result = await run([
      fakeExtractor('fake-boom', () => {
        throw new Error('parser exploded');
      }),
      {
        ...fakeExtractor('fake-sync', exportsPerFile),
        extract: () => {
          throw new Error('sync failure');
        },
      },
      fakeExtractor('fake-modules', exportsPerFile),
    ]);
    expect(result.runs.map((r) => [r.extractor, r.status])).toEqual([
      ['fake-boom', 'failed'],
      ['fake-sync', 'failed'],
      ['fake-modules', 'ok'],
    ]);
    expect(result.problems.map((p) => p.message)).toEqual([
      'fake-boom@1.0.0 failed: parser exploded',
      'fake-sync@1.0.0 failed: sync failure',
    ]);
    expect(result.exposes).toHaveLength(2);
  });

  it('stops an extractor at its time budget, signals it, and discards its results', async () => {
    let aborted = false;
    const result = await run(
      [
        fakeExtractor(
          'fake-slow',
          (_input, { signal }) =>
            new Promise((resolve) => {
              signal.addEventListener('abort', () => {
                aborted = true;
                resolve({ exposes: [], consumes: [], problems: [] });
              });
            }),
        ),
      ],
      { budget: { timeMs: 30 } },
    );
    expect(result.runs[0]?.status).toBe('timeout');
    expect(aborted).toBe(true);
    expect(result.problems[0]?.message).toMatch(/stopped after its 30 ms budget/);
  });

  it('rejects output that breaks the contract schema or points outside the repo', async () => {
    const result = await run([
      fakeExtractor(
        'fake-shape',
        () => ({ exposes: [{ kind: 'widget' }], consumes: [], problems: [] }) as never,
      ),
      fakeExtractor('fake-escape', () => ({
        exposes: [
          {
            kind: 'function',
            name: 'x',
            location: { path: '../../etc/passwd', line: 1 },
            confidence: 'high',
          },
        ],
        consumes: [],
        problems: [],
      })),
    ]);
    expect(result.runs.map((r) => r.status)).toEqual(['failed', 'failed']);
    expect(result.problems[0]?.message).toMatch(/does not match contract schema v1/);
    expect(result.problems[1]?.message).toMatch(
      /location \.\.\/\.\.\/etc\/passwd is not a file in this repo/,
    );
    expect(result.exposes).toEqual([]);
  });

  it('keeps flagged partial results when an extractor goes over its file or output budget', async () => {
    const result = await run([fakeExtractor('fake-modules', exportsPerFile)], {
      budget: { maxFiles: 1, maxContracts: 1 },
    });
    expect(result.runs[0]).toMatchObject({ status: 'partial', files: 1, exposes: 1 });
    expect(result.problems.map((p) => p.message)).toEqual([
      'fake-modules@1.0.0 read only the first 1 of 2 files',
    ]);
  });

  it('truncates output above the contract budget', async () => {
    const many = fakeExtractor('fake-many', () => ({
      exposes: Array.from({ length: 5 }, (_, i) => ({
        kind: 'function' as const,
        name: `f${i}`,
        location: { path: 'src/a.fake', line: i + 1 },
        confidence: 'possible' as const,
      })),
      consumes: [],
      problems: [],
    }));
    const result = await run([many], { budget: { maxContracts: 3 } });
    expect(result.runs[0]).toMatchObject({
      status: 'partial',
      exposes: 3,
      confidence: { high: 0, possible: 3 },
    });
    expect(result.problems[0]?.message).toBe(
      'fake-many@1.0.0 produced 5 contracts; kept the first 3',
    );
  });

  it('records a pack that cannot start once and skips its extractors', async () => {
    const result = await run(
      [fakeExtractor('fake-modules', exportsPerFile), fakeExtractor('fake-other', exportsPerFile)],
      { createSession: () => Promise.reject(new Error('no compiler')) },
    );
    expect(result.runs).toEqual([]);
    expect(result.problems).toEqual([
      { path: '.', message: 'pack fake@1.0.0 could not start: no compiler' },
    ]);
  });

  it('runs only extractors that the profile lists and that detect themselves', async () => {
    const skipped = { ...fakeExtractor('fake-skip', exportsPerFile), detect: () => false };
    const crashing = {
      ...fakeExtractor('fake-detect-crash', exportsPerFile),
      detect: () => {
        throw new Error('bad detect');
      },
    };
    const result = await run([skipped, crashing, fakeExtractor('fake-modules', exportsPerFile)]);
    expect(result.runs.map((r) => r.extractor)).toEqual(['fake-modules']);
    expect(result.problems).toEqual([
      { path: '.', message: 'fake-detect-crash@1.0.0 detect failed: bad detect' },
    ]);
  });
});

describe('contract ids and hashes', () => {
  it('builds lower-case, package-qualified ids and escapes colons in names', () => {
    expect(
      contractId({ repoId: 'MFE-3', packagePath: '.', kind: 'component', name: 'DataTable' }),
    ).toBe('mfe-3:component:DataTable');
    expect(
      contractId({
        repoId: 'api',
        packagePath: 'apps/api',
        kind: 'http-endpoint',
        name: 'GET /users/:id',
      }),
    ).toBe('api:apps/api:http-endpoint:GET /users/%3Aid');
  });

  it('hashes values independently of key order', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3, { f: 4, e: 5 }] } })).toBe(
      '{"a":{"c":[3,{"e":5,"f":4}],"d":2},"b":1}',
    );
    expect(sha256Of({ x: 1, y: 2 })).toBe(sha256Of({ y: 2, x: 1 }));
  });
});
