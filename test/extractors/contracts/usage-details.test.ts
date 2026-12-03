import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  parseUsageDetails,
  usageDetailsSchema,
} from '../../../src/extractors/contracts/usage-details.js';
import { listRepoFiles } from '../../../src/extractors/core/repo-files.js';

const KNOWN = new Set(Object.keys(usageDetailsSchema.shape));

describe('parseUsageDetails', () => {
  it('keeps the keys that are well formed', () => {
    expect(
      parseUsageDetails({
        props: ['a', 'b'],
        spreadsProps: true,
        slotProps: { item: ['row'] },
        elementReads: { items: { title: [3, 5] } },
        entries: { development: 'http://localhost:5175/remoteEntry.js' },
        items: 2,
      }),
    ).toEqual({
      props: ['a', 'b'],
      spreadsProps: true,
      slotProps: { item: ['row'] },
      elementReads: { items: { title: [3, 5] } },
      entries: { development: 'http://localhost:5175/remoteEntry.js' },
      items: 2,
    });
  });

  it('drops a malformed key without losing the others, and ignores keys it does not know', () => {
    expect(
      parseUsageDetails({
        props: 'not a list',
        events: ['select', 3],
        slots: ['a'],
        spreadsProps: 'yes',
        somethingNew: true,
      }),
    ).toEqual({ slots: ['a'] });
  });

  it('gives nothing for a value that is not an object, and never throws', () => {
    for (const value of [undefined, null, 3, 'props', ['props'], true])
      expect(parseUsageDetails(value)).toEqual({});
  });

  it('tells a use that reports no props from one that reports none passed', () => {
    // The impact rules judge props only for a use that reports them (a template tag, JSX).
    expect(parseUsageDetails({}).props).toBeUndefined();
    expect(parseUsageDetails({ props: [] }).props).toEqual([]);
  });
});

describe('the vocabulary', () => {
  it('covers every key the extractors write in the golden fixtures', async () => {
    const root = path.resolve('test/fixtures');
    const used = new Map<string, string>();
    for (const file of await listRepoFiles(root)) {
      if (!file.endsWith('expected.json')) continue;
      const expected = JSON.parse(await readFile(path.join(root, file), 'utf8')) as {
        consumes?: { usages: { details?: Record<string, unknown> }[] }[];
      };
      for (const c of expected.consumes ?? [])
        for (const u of c.usages)
          for (const key of Object.keys(u.details ?? {})) used.set(key, file);
    }
    expect(used.size).toBeGreaterThan(5);
    const unknown = [...used].filter(([key]) => !KNOWN.has(key));
    expect(unknown, 'details keys an extractor writes that usage-details.ts does not list').toEqual(
      [],
    );
  });
});
