import { describe, expect, it } from 'vitest';
import type { FileClass } from '../../../src/extractors/contracts/file-class.js';
import { memoryRepo } from '../../../src/extractors/core/memory-repo.js';
import { buildNameIndex, isIndexed } from '../../../src/extractors/core/names.js';

const classify = (path: string): FileClass =>
  /\.test\.|\/tests?\//.test(path) ? 'test' : 'production';
const build = (files: Record<string, string>, options = {}) =>
  buildNameIndex(memoryRepo(new Map(Object.entries(files))), classify, options);

describe('the name index of a repo version', () => {
  it('records where each name is written, in path and line order', async () => {
    const index = await build({
      'src/b.ts': 'export const customerId = 1;\n',
      'src/a.ts': 'import { customerId } from "./b";\n\nuse(customerId);\n',
    });
    expect(index.cut).toBe(false);
    expect(index.names.get('customerId')).toEqual({
      places: [
        { path: 'src/a.ts', line: 1 },
        { path: 'src/a.ts', line: 3 },
        { path: 'src/b.ts', line: 1 },
      ],
      more: false,
    });
  });

  it('skips tests, built and vendored folders, lockfiles, docs, minified and binary files', async () => {
    const index = await build({
      'src/app.test.ts': 'customerId',
      'dist/app.js': 'customerId',
      'node_modules/x/index.js': 'customerId',
      'pnpm-lock.yaml': 'customerId',
      'README.md': 'customerId',
      'public/app.min.js': 'customerId',
      'src/blob.ts': 'customerId\u0000',
      'src/keep.yaml': 'customerId: 1',
    });
    expect(index.names.get('customerId')?.places).toEqual([{ path: 'src/keep.yaml', line: 1 }]);
    expect(isIndexed('src/app.ts', 'story')).toBe(false);
  });

  it('keeps the first places of a name and says there were more, and stops at the version cap', async () => {
    const many = Array.from({ length: 5 }, () => 'customerId').join('\n');
    const perName = await build({ 'src/a.ts': many }, { maxPerName: 3 });
    expect(perName.names.get('customerId')).toMatchObject({ more: true });
    expect(perName.names.get('customerId')?.places).toHaveLength(3);
    const cut = await build(
      { 'src/a.ts': 'alphaName\nbetaName\ngammaName\n' },
      { maxPerVersion: 2 },
    );
    expect(cut.cut).toBe(true);
    expect([...cut.names.values()].flatMap((e) => e.places)).toHaveLength(2);
  });
});
