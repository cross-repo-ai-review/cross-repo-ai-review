import { describe, expect, it } from 'vitest';
import { memoryRepo } from '../../../../../src/extractors/core/memory-repo.js';
import { playwrightTestDirs } from '../../../../../src/extractors/languages/js/config/playwright.js';

const dirs = (files: Record<string, string>) =>
  playwrightTestDirs(memoryRepo(new Map(Object.entries(files))));

describe('playwrightTestDirs', () => {
  it.each([
    ["testDir: './e2e'", 'e2e'],
    ["testDir: 'e2e'", 'e2e'],
    ["testDir: './tests/e2e/'", 'tests/e2e'],
    ['testDir: `./integration`', 'integration'],
    ["testDir: path.join(__dirname, 'e2e')", 'e2e'],
    ["testDir: path.resolve(__dirname, 'tests', 'ui')", 'tests/ui'],
    ["testDir: join(__dirname, 'specs')", 'specs'],
    ["testDir: path.join(import.meta.dirname, 'e2e')", 'e2e'],
    ["testDir: path.join(process.cwd(), 'e2e')", 'e2e'],
    ['testDir: `${__dirname}/browser`', 'browser'],
    ["testDir: __dirname + '/browser'", 'browser'],
    ["testDir: ('./e2e' as string)", 'e2e'],
  ])('reads %s', async (property, expected) => {
    expect(
      await dirs({ 'playwright.config.ts': `export default defineConfig({ ${property} });` }),
    ).toEqual([expected]);
  });

  it('reads the config as written in JavaScript too, in any of the usual file names', async () => {
    for (const file of [
      'playwright.config.js',
      'playwright.config.mjs',
      'playwright.config.cjs',
      'playwright.config.mts',
      'playwright-ct.config.ts',
      'playwright.e2e.config.ts',
    ])
      expect(await dirs({ [file]: "module.exports = { testDir: './e2e' };" }), file).toEqual([
        'e2e',
      ]);
  });

  it('reads a testDir inside projects, and several at once, sorted and without repeats', async () => {
    expect(
      await dirs({
        'playwright.config.ts': `export default {
          testDir: './e2e',
          projects: [{ name: 'a', testDir: './e2e' }, { name: 'b', testDir: './integration' }],
        };`,
      }),
    ).toEqual(['e2e', 'integration']);
  });

  it('puts a directory relative to the config that names it, not to the repo root', async () => {
    expect(
      await dirs({
        'apps/web/playwright.config.ts': "export default { testDir: './e2e' };",
        'apps/admin/playwright.config.ts':
          "export default { testDir: path.join(__dirname, 'ui') };",
        'tools/playwright.config.ts': "export default { testDir: '../shared/e2e' };",
      }),
    ).toEqual(['apps/admin/ui', 'apps/web/e2e', 'shared/e2e']);
  });

  it('leaves out the default folder, a folder outside the repo, and anything it cannot work out', async () => {
    for (const property of [
      "testDir: '.'",
      "testDir: './'",
      'testDir: path.join(__dirname)',
      "testDir: '../../outside'",
      "testDir: '/abs/e2e'",
      'testDir: process.env.E2E_DIR',
      'testDir: `./${process.env.APP}/e2e`',
      "testDir: getDir('e2e')",
      'testDir: path.join(__dirname, process.env.X)',
    ])
      expect(
        await dirs({ 'playwright.config.ts': `export default { ${property} };` }),
        property,
      ).toEqual([]);
  });

  it('gives nothing without a config, and for one it cannot read', async () => {
    expect(await dirs({ 'src/a.ts': "const testDir = './e2e';" })).toEqual([]);
    expect(await dirs({ 'playwright.config.ts': 'export default {{{ not typescript' })).toEqual([]);
    expect(await dirs({ 'playwright.config.ts': '' })).toEqual([]);
  });

  it('does not read a file that only mentions testDir, such as a vite config', async () => {
    expect(await dirs({ 'vite.config.ts': "export default { testDir: './e2e' };" })).toEqual([]);
  });
});
