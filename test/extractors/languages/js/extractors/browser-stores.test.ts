import { describe, expect, it } from 'vitest';
import { diffSignature } from '../../../../../src/brain/diff.js';
import type { ReverseIndexConsumer } from '../../../../../src/brain/documents.js';
import { assessImpact } from '../../../../../src/brain/impact.js';
import { memoryRepo } from '../../../../../src/extractors/core/memory-repo.js';
import { runExtractors } from '../../../../../src/extractors/core/pipeline.js';
import { PackRegistry } from '../../../../../src/extractors/core/registry.js';
import { detectRepoStack } from '../../../../../src/extractors/detect/detect.js';
import { jsPack } from '../../../../../src/extractors/languages/js/pack.js';

async function scan(files: Record<string, string>) {
  const repo = memoryRepo(
    new Map(
      Object.entries({
        'package.json': '{ "name": "mfe", "dependencies": { "react": "18.0.0" } }',
        ...files,
      }),
    ),
  );
  const registry = new PackRegistry().register(jsPack);
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: new Set(['browser-shared-state']),
    registry,
  });
  return runExtractors({ repoId: 'repo', repo, profile, registry });
}
type Result = Awaited<ReturnType<typeof scan>>;
const written = (r: Result) =>
  r.exposes.map(
    (e) => `${e.name} ${((e.signature as { fields?: string[] }).fields ?? []).join(',')}`,
  );
const reads = (r: Result) =>
  r.consumes.flatMap((c) =>
    c.usages.map(
      (u) =>
        `${c.reference.specifier}:${c.reference.name} ${((u.details as { fieldsRead?: string[] } | undefined)?.fieldsRead ?? []).join(',')}`,
    ),
  );

describe('browser-shared-state: stores', () => {
  it('names a Redux slice by its key in the root state, and reads selectors per key', async () => {
    const result = await scan({
      'a.ts': `import { combineReducers, createSlice } from '@reduxjs/toolkit';
import { useAppSelector } from './hooks';
const s = createSlice({ name: 'shoppingCart', initialState: { lines: [], ...extra }, reducers: {} });
export const root = combineReducers({ cart: s.reducer });
export const Badge = () => useAppSelector((st) => st.cart.lines);`,
    });
    expect(written(result)).toEqual(['redux:cart lines']);
    expect(reads(result)).toEqual(['redux:cart lines']);
  });

  it('only exposes Zustand and Pinia stores a package exports, under the hook name', async () => {
    const result = await scan({
      's.ts': `import { create } from 'zustand';
import { defineStore } from 'pinia';
export const useA = create((set) => ({ x: 1 }));
export const useBStore = defineStore({ id: 'b', state: () => ({ y: 2 }) });
const useHidden = create(() => ({ z: 3 }));
export const notAStore = make(() => ({ w: 4 }));`,
    });
    expect(written(result).sort()).toEqual(['store:useA x', 'store:useBStore y']);
  });

  it('reads a store hook imported from another package, not one of the same package', async () => {
    const result = await scan({
      'u.ts': `import { useCartStore } from '@shop/state';
import { useLocalStore } from './local';
const { lines, total } = useCartStore();
const n = useLocalStore((s) => s.n);`,
    });
    expect(reads(result)).toEqual(['store:useCartStore lines,total']);
  });

  it('breaks a reader of a store field that was removed, and flags a reader of the whole value', () => {
    const changes = diffSignature(
      { family: 'store', fields: ['lines', 'total', 'currency'] },
      { family: 'store', fields: ['lines', 'currency', 'discount'] },
    );
    expect(changes.map((c) => `${c.severity} ${c.part} ${c.name} ${c.change}`)).toEqual([
      'safe state-field discount added',
      'breaking state-field total removed',
    ]);
    const use = (repo: string, fieldsRead?: string[]): ReverseIndexConsumer => ({
      kind: 'browser-state',
      reference: { specifier: 'store', name: 'useCartStore' },
      usages: [
        {
          location: { path: 'src/a.ts', line: 3 },
          ...(fieldsRead === undefined ? {} : { details: { fieldsRead } }),
        },
      ],
      confidence: 'high',
      evidence: 'browser-state-use',
      packagePath: '.',
      producedBy: 'browser-shared-state@1.1.0',
      repo,
      version: 1,
    });
    const report = assessImpact(
      [
        {
          contractId: 'shell:browser-state:store:useCartStore',
          kind: 'browser-state',
          name: 'store:useCartStore',
          change: 'changed',
          severity: 'breaking',
          changes,
        },
      ],
      () => [use('checkout', ['total']), use('header', ['lines']), use('legacy')],
    );
    expect(
      report.changes.flatMap((c) =>
        c.consumers.map((k) => `${k.repo} ${k.verdict} ${k.usages[0]?.reasons.join('|') ?? ''}`),
      ),
    ).toEqual([
      'checkout breaks-now reads total of store:useCartStore, which no longer has it',
      'legacy at-risk reads store:useCartStore whole; it no longer has total',
    ]);
  });
});
