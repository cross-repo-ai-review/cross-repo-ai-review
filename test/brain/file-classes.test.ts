import { describe, expect, it } from 'vitest';
import { repoClassifier } from '../../src/brain/file-classes.js';

describe('repoClassifier', () => {
  const classify = repoClassifier([
    { repoId: 'web', e2eDirs: ['integration'] },
    { repoId: 'api' },
    { repoId: 'tools', e2eDirs: [] },
  ]);

  it('uses the path patterns for every repo', () => {
    for (const repo of ['web', 'api', 'tools', 'unknown']) {
      expect(classify(repo, 'src/a.test.ts')).toBe('test');
      expect(classify(repo, 'src/a.stories.tsx')).toBe('story');
      expect(classify(repo, 'src/Page.tsx')).toBe('production');
    }
  });

  it('adds the directories of the repo that names them, and only that repo', () => {
    expect(classify('web', 'integration/pages/Login.tsx')).toBe('e2e');
    expect(classify('api', 'integration/pages/Login.tsx')).toBe('production');
    expect(classify('tools', 'integration/pages/Login.tsx')).toBe('production');
    expect(classify('unknown', 'integration/pages/Login.tsx')).toBe('production');
  });
});
