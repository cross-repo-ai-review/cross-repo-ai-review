import {
  dottedName,
  isPyNode,
  nodesOfType,
  type PyNode,
} from '../../../../contracts/python-tree.js';
import { collectImports, type PyImport } from '../../imports.js';
import { STDLIB } from './stdlib.js';

/** How one place in the code uses an imported name. */
export interface UseSite {
  line: number;
  /** For a call: how many positional arguments and which keywords it passes. */
  call?: { positional: number; keywords: string[] };
}

export interface PythonImportUse {
  /** The dotted module, as written. */
  module: string;
  /** The name used from it: `from m import name`, or `name` in `m.name` after `import m`. */
  name: string;
  sites: UseSite[];
}

/**
 * The uses of modules that reach outside the project: imports that are not relative, not the
 * standard library, and not a top-level name the project provides (`isInternal`). `from m import n`
 * is a use of `n`. After `import m` (or `import m as x`), each `m.n` is a use of `n`, so that a
 * module imported whole still says what it is used for. Calls keep how they pass arguments.
 */
export function externalImports(
  tree: PyNode,
  isInternal: (topLevel: string) => boolean,
): PythonImportUse[] {
  const imports: ReadonlyMap<string, PyImport> = collectImports(tree);
  const importLines = new Map<string, number>();
  for (const node of nodesOfType(tree, 'Import', 'ImportFrom'))
    for (const alias of Array.isArray(node['names']) ? node['names'].filter(isPyNode) : []) {
      const written = typeof alias['name'] === 'string' ? alias['name'] : '';
      const bound =
        typeof alias['asname'] === 'string'
          ? alias['asname']
          : node._ === 'Import'
            ? written.split('.')[0]
            : written;
      if (bound !== undefined) importLines.set(bound, node.line ?? 1);
    }

  const uses = new Map<string, PythonImportUse>();
  const add = (module: string, name: string, site: UseSite) => {
    const key = `${module}\u0000${name}`;
    const use = uses.get(key) ?? { module, name, sites: [] };
    use.sites.push(site);
    uses.set(key, use);
  };
  const external = ([, imported]: [string, PyImport]) => {
    const top = imported.module.split('.')[0] ?? '';
    return imported.level === 0 && top !== '' && !STDLIB.has(top) && !isInternal(top);
  };
  const named = [...imports].filter(external).filter(([, i]) => i.name !== undefined);
  const wholes = [...imports].filter(external).filter(([, i]) => i.name === undefined);

  for (const [local, imported] of named)
    add(imported.module, imported.name ?? '*', { line: importLines.get(local) ?? 1 });

  // Calls of a name imported with `from`, and attribute uses of a module imported whole.
  const callOf = (call: PyNode) => ({
    positional: Array.isArray(call['args']) ? call['args'].length : 0,
    keywords: (Array.isArray(call['keywords']) ? call['keywords'] : [])
      .flatMap((k) => (isPyNode(k) && typeof k['arg'] === 'string' ? [k['arg']] : []))
      .sort(),
  });
  const namedByLocal = new Map(named.map(([local, i]) => [local, i] as const));
  for (const call of nodesOfType(tree, 'Call')) {
    const func = call['func'];
    const head =
      isPyNode(func) && func._ === 'Name' && typeof func['id'] === 'string'
        ? func['id']
        : undefined;
    const imported = head === undefined ? undefined : namedByLocal.get(head);
    if (imported?.name !== undefined)
      add(imported.module, imported.name, { line: call.line ?? 1, call: callOf(call) });
  }
  const callsByAttribute = new Map<PyNode, PyNode>();
  for (const call of nodesOfType(tree, 'Call'))
    if (isPyNode(call['func'])) callsByAttribute.set(call['func'], call);
  for (const attribute of nodesOfType(tree, 'Attribute')) {
    const dotted = dottedName(attribute);
    if (dotted === undefined) continue;
    for (const [local, imported] of wholes) {
      // `import a.b` binds `a` but is used as `a.b.f`; `import a.b as x` is used as `x.f`.
      const prefix =
        imported.module.includes('.') &&
        !importLines.has(imported.module) &&
        local === imported.module.split('.')[0]
          ? imported.module
          : local;
      if (!dotted.startsWith(`${prefix}.`)) continue;
      // `a.b.f` is visited as `a.b` and then `a.b.f`: only the access that is exactly one member counts.
      const rest = dotted.slice(prefix.length + 1);
      if (rest === '' || rest.includes('.')) continue;
      const call = callsByAttribute.get(attribute);
      add(imported.module, rest, {
        line: attribute.line ?? 1,
        ...(call === undefined ? {} : { call: callOf(call) }),
      });
    }
  }
  return [...uses.values()];
}
