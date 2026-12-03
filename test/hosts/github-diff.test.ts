import { describe, expect, it } from 'vitest';
import { commentableLines } from '../../src/hosts/github/diff.js';

const sorted = (set: Set<number>) => [...set].sort((a, b) => a - b);

describe('commentable lines of a patch', () => {
  const patch = [
    '@@ -10,4 +10,5 @@ function x() {',
    ' context a',
    '-removed b',
    '+added b1',
    '+added b2',
    ' context c',
    ' context d',
    '@@ -40 +41,2 @@',
    ' kept',
    '+new tail',
    '\\ No newline at end of file',
  ].join('\n');

  it('numbers the new file by added and unchanged lines, the old file by removed and unchanged', () => {
    const { head, base } = commentableLines(patch);
    expect(sorted(head)).toEqual([10, 11, 12, 13, 14, 41, 42]);
    expect(sorted(base)).toEqual([10, 11, 12, 13, 40]);
  });

  it('leaves out lines that are not in any hunk', () => {
    const { head, base } = commentableLines(patch);
    expect(head.has(15)).toBe(false);
    expect(head.has(30)).toBe(false);
    expect(base.has(14)).toBe(false);
  });

  it('finds the first line the PR changed: a removed line of the old file, or an added line of the new', () => {
    expect(commentableLines(patch).firstChange).toEqual({ side: 'base', line: 11 });
    expect(commentableLines('@@ -5,2 +5,3 @@\n kept\n+new\n kept2').firstChange).toEqual({
      side: 'head',
      line: 6,
    });
  });

  it('has no first change when the patch has no changed line', () => {
    expect(commentableLines(undefined).firstChange).toBeUndefined();
    expect(commentableLines('@@ -1,2 +1,2 @@\n a\n b').firstChange).toBeUndefined();
  });

  it('has no lines for a file GitHub gave no patch for, or for text before the first hunk', () => {
    expect(commentableLines(undefined)).toEqual({ head: new Set(), base: new Set() });
    expect(commentableLines('--- a/x\n+++ b/x\n')).toEqual({ head: new Set(), base: new Set() });
  });

  it('does not count the blank string at the end of a patch as a line', () => {
    const { head } = commentableLines('@@ -1 +1 @@\n+only\n');
    expect(sorted(head)).toEqual([1]);
  });
});
