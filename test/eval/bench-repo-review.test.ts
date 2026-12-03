import { describe, expect, it } from 'vitest';
import { splitPatch } from '../../scripts/bench-repo-review.js';

describe('the diff of a benchmark PR, as a host lists its files', () => {
  it('gives each file its hunks from the first @@, by the head path, and the old path of a deleted file', () => {
    const patch = [
      'diff --git a/src/a.ts b/src/a.ts',
      'index 1..2 100644',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,2 +1,2 @@',
      ' keep',
      '-old',
      '+new',
      'diff --git a/src/gone.ts b/src/gone.ts',
      'deleted file mode 100644',
      '--- a/src/gone.ts',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-bye',
      'diff --git a/logo.png b/logo.png',
      'Binary files a/logo.png and b/logo.png differ',
      '',
    ].join('\n');
    expect(splitPatch(patch)).toEqual([
      { path: 'src/a.ts', patch: '@@ -1,2 +1,2 @@\n keep\n-old\n+new' },
      { path: 'src/gone.ts', patch: '@@ -1 +0,0 @@\n-bye' },
      { path: 'logo.png' },
    ]);
  });

  it('is empty for an empty diff', () => {
    expect(splitPatch('')).toEqual([]);
  });
});
