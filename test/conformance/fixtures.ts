import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { ConformanceCase } from '../../src/extractors/core/conformance.js';
import { listRepoFiles } from '../../src/extractors/core/repo-files.js';

/**
 * Loads an extractor's golden fixtures from `test/fixtures/<pack>/<extractor>/<case>/`.
 * A case directory is named after its dialect, optionally with a label: `runes` or
 * `runes--snippets`. An `expected.json` next to the fixture files is its golden output.
 */
export async function loadCases(pack: string, extractor: string): Promise<ConformanceCase[]> {
  const base = path.resolve('test/fixtures', pack, extractor);
  let entries: string[];
  try {
    entries = (await readdir(base, { withFileTypes: true }))
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    return []; // no fixtures yet: the kit reports "no fixture cases"
  }
  const cases: ConformanceCase[] = [];
  for (const name of entries.sort()) {
    const dir = path.join(base, name);
    const files = new Map<string, string>();
    let expected: ConformanceCase['expected'];
    for (const file of await listRepoFiles(dir)) {
      const text = await readFile(path.join(dir, file), 'utf8');
      if (file === 'expected.json') expected = JSON.parse(text) as ConformanceCase['expected'];
      else files.set(file, text);
    }
    cases.push({
      name,
      dialect: name.split('--')[0] ?? name,
      files,
      ...(expected === undefined ? {} : { expected }),
    });
  }
  return cases;
}
