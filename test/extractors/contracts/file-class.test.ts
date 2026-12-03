import { describe, expect, it } from 'vitest';
import {
  classifyFile,
  countFileClasses,
  type FileClassRule,
} from '../../../src/extractors/contracts/file-class.js';
import { defaultRegistry } from '../../../src/extractors/core/packs.js';

const registry = defaultRegistry();

describe('file classes from the default packs', () => {
  it.each([
    ['src/Button.tsx', 'production'],
    ['src/testing-utils.ts', 'production'],
    ['src/latest/index.ts', 'production'],
    ['src/Button.test.tsx', 'test'],
    ['src/Button.spec.ts', 'test'],
    ['src/__tests__/Button.tsx', 'test'],
    ['packages/ui/tests/helpers.ts', 'test'],
    ['app/test_models.py', 'test'],
    ['app/models_test.py', 'test'],
    ['src/Button.stories.tsx', 'story'],
    ['src/Button.stories.mdx', 'story'],
    ['src/Card.stories.vue', 'story'],
    ['cypress/e2e/login.cy.ts', 'e2e'],
    ['cypress/support/commands.ts', 'e2e'],
    ['src/login.cy.js', 'e2e'],
    ['e2e/login.spec.ts', 'e2e'],
    ['apps/web/playwright/fixtures.ts', 'e2e'],
  ])('%s is %s', (path, expected) => {
    expect(registry.classify(path)).toBe(expected);
  });

  it('prefers the most specific class when several match', () => {
    // A Playwright spec is both a `*.spec.*` file and under `e2e/`.
    expect(registry.classify('e2e/checkout.spec.ts')).toBe('e2e');
    expect(registry.classify('src/__tests__/Card.stories.tsx')).toBe('story');
  });

  it('does not match a directory name that only contains the word', () => {
    expect(registry.classify('src/contests/Entry.ts')).toBe('production');
    expect(registry.classify('src/e2e-helpers/index.ts')).toBe('production');
  });
});

describe('classifyFile', () => {
  it('is production when no rule matches, and with no rules at all', () => {
    expect(classifyFile('a.test.ts', [])).toBe('production');
  });

  it('uses only the rules it is given', () => {
    const rules: FileClassRule[] = [{ fileClass: 'story', pattern: /\.demo\./ }];
    expect(classifyFile('Button.demo.tsx', rules)).toBe('story');
    expect(classifyFile('Button.test.tsx', rules)).toBe('production');
  });
});

describe('countFileClasses', () => {
  it('counts every file once, in its class', () => {
    expect(
      countFileClasses(
        [
          'src/a.ts',
          'src/b.ts',
          'src/a.test.ts',
          'src/a.stories.tsx',
          'e2e/a.spec.ts',
          'cypress/e2e/a.cy.ts',
          'README.md',
        ],
        registry.fileClassRules(),
      ),
    ).toEqual({ production: 3, test: 1, story: 1, e2e: 2 });
  });

  it('is all zeros for no files', () => {
    expect(countFileClasses([], registry.fileClassRules())).toEqual({
      production: 0,
      test: 0,
      story: 0,
      e2e: 0,
    });
  });
});

describe('classifyFile with end-to-end directories from the repo config', () => {
  const rules = defaultRegistry().fileClassRules();

  it('puts everything under a directory in the end-to-end class, whatever the file is called', () => {
    for (const path of [
      'integration/login.spec.ts',
      'integration/pages/LoginPage.tsx',
      'integration/fixtures.ts',
      'integration',
    ])
      expect(classifyFile(path, rules, ['integration']), path).toBe('e2e');
  });

  it('lets it beat the other classes, but only for its own directory', () => {
    expect(classifyFile('integration/Card.stories.tsx', rules, ['integration'])).toBe('e2e');
    expect(classifyFile('integration/a.test.ts', rules, ['integration'])).toBe('e2e');
    expect(classifyFile('src/a.test.ts', rules, ['integration'])).toBe('test');
    expect(classifyFile('src/Page.tsx', rules, ['integration'])).toBe('production');
  });

  it('matches whole path segments, not prefixes of a name', () => {
    for (const path of ['integration-helpers/a.ts', 'integrations/a.ts', 'src/integration/a.ts'])
      expect(classifyFile(path, rules, ['integration']), path).toBe('production');
    // A directory deeper in the repo is its own.
    expect(classifyFile('apps/web/ui/a.ts', rules, ['apps/web/ui'])).toBe('e2e');
    expect(classifyFile('apps/web/a.ts', rules, ['apps/web/ui'])).toBe('production');
  });

  it('counts with them, and changes nothing when there are none', () => {
    const files = ['integration/a.ts', 'integration/b.spec.ts', 'src/c.ts', 'src/d.test.ts'];
    expect(countFileClasses(files, rules, ['integration'])).toEqual({
      production: 1,
      test: 1,
      story: 0,
      e2e: 2,
    });
    expect(countFileClasses(files, rules)).toEqual(countFileClasses(files, rules, []));
  });
});
