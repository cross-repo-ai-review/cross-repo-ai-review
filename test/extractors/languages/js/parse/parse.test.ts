import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import {
  NotJsFileError,
  parseJsFile,
} from '../../../../../src/extractors/languages/js/parse/parse.js';
import { createRepoFiles } from '../../../../../src/extractors/core/repo-files.js';
import {
  JsSources,
  MAX_SOURCE_BYTES,
} from '../../../../../src/extractors/languages/js/parse/sources.js';

describe('parseJsFile', () => {
  it('parses JSX inside a plain .js file', () => {
    const parsed = parseJsFile('src/App.js', 'export const App = () => <main className="x" />;');
    expect(parsed.syntaxIssues).toEqual([]);
    expect(parsed.sourceFile.languageVariant).toBe(ts.LanguageVariant.JSX);
  });

  it('parses TypeScript generics that would be JSX in a .tsx file', () => {
    expect(parseJsFile('src/id.ts', 'export const id = <T>(x: T) => x;').syntaxIssues).toEqual([]);
  });

  // Guards the internal `parseDiagnostics` field across TypeScript upgrades.
  it('reports syntax errors with line and column', () => {
    const parsed = parseJsFile('src/broken.ts', 'const ok = 1;\nconst = 2;\n');
    expect(parsed.syntaxIssues[0]).toMatchObject({ line: 2, column: 7 });
    expect(parsed.syntaxIssues[0]?.message).toMatch(/expected/i);
  });

  it('refuses files that are not JavaScript or TypeScript', () => {
    expect(() => parseJsFile('src/App.vue', '<template />')).toThrow(NotJsFileError);
  });
});

describe('JsSources', () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  async function sources(files: Record<string, string>): Promise<JsSources> {
    dir = await mkdtemp(path.join(tmpdir(), 'crr-js-'));
    for (const [name, content] of Object.entries(files)) {
      await mkdir(path.join(dir, path.dirname(name)), { recursive: true });
      await writeFile(path.join(dir, name), content);
    }
    return new JsSources(createRepoFiles(dir, Object.keys(files)));
  }

  it('parses each file once and shares the result', async () => {
    const js = await sources({ 'src/a.ts': 'export const a = 1;', 'README.md': '# hi' });
    const first = await js.get('src/a.ts');
    expect(first?.sourceFile.statements).toHaveLength(1);
    expect(await js.get('src/a.ts')).toBe(first);
    expect(js.jsFiles()).toEqual(['src/a.ts']);
  });

  it('keeps a file with syntax errors and records the problem', async () => {
    const js = await sources({ 'src/b.js': 'export const b = ;' });
    expect(await js.get('src/b.js')).toBeDefined();
    expect(js.problems).toEqual([
      { path: 'src/b.js', message: expect.stringMatching(/^Syntax error at 1:18/) as string },
    ]);
  });

  it('skips files that are too large to be hand-written', async () => {
    const js = await sources({
      'dist-like/bundle.js': `var x = "${'a'.repeat(MAX_SOURCE_BYTES)}";`,
    });
    expect(await js.get('dist-like/bundle.js')).toBeUndefined();
    expect(js.problems[0]?.message).toMatch(/larger than 1 MB/);
  });

  it('reports files that are missing or not JavaScript', async () => {
    const js = await sources({ 'src/a.ts': '' });
    expect(await js.get('src/missing.ts')).toBeUndefined();
    expect(await js.get('README.md')).toBeUndefined();
    expect(js.problems).toHaveLength(2);
  });
});
