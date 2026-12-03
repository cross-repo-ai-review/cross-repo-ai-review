import { readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { TEST_GROUPS } from '../groups.js';

/** Folders under test/ that hold test files, found by looking at the disk. */
function testFolders(): { folders: string[]; looseFiles: string[] } {
  const entries = readdirSync('test', { withFileTypes: true });
  const folders = entries
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .filter((name) =>
      readdirSync(`test/${name}`, { recursive: true }).some((f) => String(f).endsWith('.test.ts')),
    );
  const looseFiles = entries
    .filter((e) => e.isFile() && e.name.endsWith('.test.ts'))
    .map((e) => e.name);
  return { folders, looseFiles };
}

describe('test groups', () => {
  it('put every folder with tests in exactly one group, so CI runs all of them', () => {
    const { folders, looseFiles } = testFolders();
    const claimed = Object.values(TEST_GROUPS).flat();

    // A test directly in test/ would match no group.
    expect(looseFiles).toEqual([]);
    expect(folders.filter((f) => !claimed.includes(f))).toEqual([]);
    expect(claimed.filter((f, i) => claimed.indexOf(f) !== i)).toEqual([]);
  });

  it('list only folders that exist, so a rename does not leave a dead entry', () => {
    const { folders } = testFolders();
    expect(
      Object.values(TEST_GROUPS)
        .flat()
        .filter((f) => !folders.includes(f)),
    ).toEqual([]);
  });
});
