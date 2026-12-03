import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ContractChange } from '../../src/brain/diff.js';
import type { ReverseIndexConsumer } from '../../src/brain/documents.js';
import { repoClassifier, type RepoClassifier } from '../../src/brain/file-classes.js';
import { assessImpact } from '../../src/brain/impact.js';
import { memoryRepo } from '../../src/extractors/core/memory-repo.js';
import { defaultRegistry } from '../../src/extractors/core/packs.js';
import { runExtractors } from '../../src/extractors/core/pipeline.js';
import { listRepoFiles } from '../../src/extractors/core/repo-files.js';
import { detectRepoStack } from '../../src/extractors/detect/detect.js';

// The "shop" fixture uses `Button` from `@acme/ui` once in production code and once in each
// kind of code that does not ship: a unit test, a story, a Cypress component test, a
// Playwright test and a test helper (architecture: Stack detection and extractors).
const DIR = path.resolve('test/fixtures/js/file-classes/shop');

interface Expected {
  fileClasses: Record<string, number>;
  classes: Record<string, string>;
}

async function load(): Promise<{ files: Map<string, string>; expected: Expected }> {
  const files = new Map<string, string>();
  let expected: Expected | undefined;
  for (const file of await listRepoFiles(DIR)) {
    const text = await readFile(path.join(DIR, file), 'utf8');
    if (file === 'expected.json') expected = JSON.parse(text) as Expected;
    else files.set(file, text);
  }
  if (expected === undefined) throw new Error('fixture has no expected.json');
  return { files, expected };
}

async function scan(files: Map<string, string>) {
  const registry = defaultRegistry();
  const repo = memoryRepo(files);
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: registry.availableExtractors(),
    registry,
  });
  return { registry, result: await runExtractors({ repoId: 'shop', repo, profile, registry }) };
}

describe('file classes on the shop fixture', () => {
  it('tags every file with the class its path says, and counts them', async () => {
    const { files, expected } = await load();
    const { registry, result } = await scan(files);
    expect(
      Object.fromEntries([...files.keys()].sort().map((f) => [f, registry.classify(f)])),
    ).toEqual(expected.classes);
    expect(result.fileClasses).toEqual(expected.fileClasses);
  });

  it('still extracts the uses in code that does not ship: tagged, not dropped', async () => {
    const { files } = await load();
    const { result } = await scan(files);
    const button = result.consumes.filter(
      (c) => c.reference.specifier === '@acme/ui' && c.reference.name === 'Button',
    );
    const paths = button.flatMap((c) => c.usages.map((u) => u.location.path));
    expect([...new Set(paths)].sort()).toEqual([
      'cypress/component/Button.cy.tsx',
      'e2e/button.spec.tsx',
      'src/Page.stories.tsx',
      'src/Page.test.tsx',
      'src/Page.tsx',
      'tests/helpers.tsx',
    ]);
  });
});

describe('impact on the shop fixture', () => {
  const removeLoading: ContractChange = {
    contractId: 'ui:component:Button',
    kind: 'component',
    name: 'Button',
    change: 'changed',
    severity: 'breaking',
    changes: [{ part: 'prop', name: 'loading', change: 'removed', severity: 'breaking' }],
  };

  /** The shop's real scan, as the reverse index would hold it, limited to some files. */
  async function consumers(keep: (file: string) => boolean) {
    const { files } = await load();
    const { registry, result } = await scan(files);
    const entries = result.consumes
      .filter((c) => c.reference.specifier === '@acme/ui' && c.reference.name === 'Button')
      .map((c): ReverseIndexConsumer => ({
        ...c,
        usages: c.usages.filter((u) => keep(u.location.path)),
        repo: 'shop',
        version: 1,
        inRange: true,
      }))
      .filter((c) => c.usages.length > 0);
    return { registry, entries };
  }

  it('says breaks-tests, with the class as scope, when only code that does not ship uses the prop', async () => {
    const { registry, entries } = await consumers(
      (f) => defaultRegistry().classify(f) !== 'production',
    );
    const report = assessImpact(
      [removeLoading],
      () => entries,
      (_repo, p) => registry.classify(p),
    );
    const usages = report.changes.flatMap((c) => c.consumers.flatMap((k) => k.usages));
    expect(usages.map((u) => [u.path, u.verdict, u.scope])).toEqual([
      ['cypress/component/Button.cy.tsx', 'breaks-tests', 'e2e'],
      ['e2e/button.spec.tsx', 'breaks-tests', 'e2e'],
      ['src/Page.stories.tsx', 'breaks-tests', 'story'],
      ['src/Page.test.tsx', 'breaks-tests', 'test'],
      ['tests/helpers.tsx', 'breaks-tests', 'test'],
    ]);
    expect(report.verdict).toBe('breaks-tests');
    expect(report.counts).toEqual({
      'breaks-now': 0,
      'breaks-on-upgrade': 0,
      'at-risk': 0,
      'breaks-tests': 5,
    });
  });

  it('says breaks-now for the same prop once production code uses it too', async () => {
    const { registry, entries } = await consumers(() => true);
    const report = assessImpact(
      [removeLoading],
      () => entries,
      (_repo, p) => registry.classify(p),
    );
    expect(report.verdict).toBe('breaks-now');
    expect(report.counts).toEqual({
      'breaks-now': 1,
      'breaks-on-upgrade': 0,
      'at-risk': 0,
      'breaks-tests': 5,
    });
    const production = report.changes
      .flatMap((c) => c.consumers.flatMap((k) => k.usages))
      .find((u) => u.path === 'src/Page.tsx');
    expect(production).toMatchObject({ verdict: 'breaks-now' });
    expect(production).not.toHaveProperty('scope');
  });
});

// A repo whose Playwright config puts its browser tests in `integration/`, a name no path pattern
// knows: its page objects and fixtures are end-to-end code only because the config says so.
describe('a custom Playwright testDir', () => {
  const CUSTOM = path.resolve('test/fixtures/js/file-classes/custom-dir');

  async function loadCustom() {
    const files = new Map<string, string>();
    for (const file of await listRepoFiles(CUSTOM)) {
      files.set(file, await readFile(path.join(CUSTOM, file), 'utf8'));
    }
    return files;
  }

  it('reads the directory from the config, and counts its files as end-to-end', async () => {
    const { result } = await scan(await loadCustom());
    expect(result.e2eDirs).toEqual(['integration']);
    expect(result.fileClasses).toEqual({ production: 3, test: 0, story: 0, e2e: 3 });
    expect(result.problems).toEqual([]);
  });

  it('says breaks-tests for a page object in it, and breaks-now only for production code', async () => {
    const files = await loadCustom();
    const { result } = await scan(files);
    const entries = result.consumes
      .filter((c) => c.reference.specifier === '@acme/ui' && c.reference.name === 'Button')
      .map((c): ReverseIndexConsumer => ({ ...c, repo: 'portal', version: 1, inRange: true }));
    const change: ContractChange = {
      contractId: 'ui:component:Button',
      kind: 'component',
      name: 'Button',
      change: 'changed',
      severity: 'breaking',
      changes: [{ part: 'prop', name: 'loading', change: 'removed', severity: 'breaking' }],
    };
    const lines = (classify: RepoClassifier) =>
      assessImpact([change], () => entries, classify)
        .changes.flatMap((c) => c.consumers.flatMap((k) => k.usages))
        .map((u) => `${u.path} ${u.verdict} ${u.scope ?? '-'}`);

    expect(lines(repoClassifier([{ repoId: 'portal', e2eDirs: result.e2eDirs }]))).toEqual([
      'integration/pages/LoginPage.tsx breaks-tests e2e',
      'src/Page.tsx breaks-now -',
    ]);
    // Without the config's directory the page object looks like production code.
    expect(lines(repoClassifier([{ repoId: 'portal' }]))).toEqual([
      'integration/pages/LoginPage.tsx breaks-now -',
      'src/Page.tsx breaks-now -',
    ]);
  });
});
