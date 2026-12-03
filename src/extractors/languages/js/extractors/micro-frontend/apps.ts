import type ts from 'typescript';
import type { ExportAnalyzer } from '../modules/exports.js';
import { collectImports } from '../modules/imports.js';
import type { JsSession } from '../../session.js';

/** A module that exports single-spa lifecycles: an application or a parcel. */
export interface LifecycleModule {
  file: string;
  line: number;
  lifecycles: string[];
  /** The wrapper library (`react`, `vue`, `angular`, …) when `single-spa-*` builds the lifecycles. */
  framework: string;
}

const LIFECYCLES = ['bootstrap', 'mount', 'unmount', 'update'] as const;

/**
 * Files that export `mount` and `unmount` (and usually `bootstrap`), written by hand or
 * produced by `singleSpaReact({…})`, `singleSpaVue({…})` and the other `single-spa-*` helpers.
 */
export async function lifecycleModules(
  files: readonly string[],
  session: JsSession,
  analyzer: ExportAnalyzer,
): Promise<LifecycleModule[]> {
  const found: LifecycleModule[] = [];
  for (const file of files) {
    const exports = await analyzer.exportsOf(file);
    if (!exports.has('mount') || !exports.has('unmount')) continue;
    const parsed = await session.sources.get(file);
    if (parsed === undefined) continue;
    found.push({
      file,
      line: exports.get('mount')?.line ?? 1,
      lifecycles: LIFECYCLES.filter((l) => exports.has(l)),
      framework: wrapperOf(parsed.sourceFile),
    });
  }
  return found;
}

/** `import singleSpaReact from 'single-spa-react'` → `react`; no wrapper → `vanilla`. */
function wrapperOf(sf: ts.SourceFile): string {
  for (const binding of collectImports(sf).bindings) {
    const match = /^single-spa-([\w-]+)$/.exec(binding.specifier);
    if (match?.[1] !== undefined && match[1] !== 'layout') return match[1];
  }
  return 'vanilla';
}
