import {
  dottedName,
  isPyNode,
  nodesOfType,
  type PyNode,
  type PyValue,
} from '../../contracts/python-tree.js';

export interface PyImport {
  module: string;
  level: number;
  /** The name taken from the module; absent for `import a.b as x`. */
  name?: string;
}

/** Every name an import binds in a file, with where it comes from. */
export function collectImports(module: PyNode): Map<string, PyImport> {
  const imports = new Map<string, PyImport>();
  for (const node of nodesOfType(module, 'ImportFrom', 'Import')) {
    if (node._ === 'ImportFrom') {
      const from = typeof node['module'] === 'string' ? node['module'] : '';
      const level = typeof node['level'] === 'number' ? node['level'] : 0;
      for (const alias of aliases(node))
        imports.set(alias.as, { module: from, level, name: alias.name });
    } else {
      for (const alias of aliases(node)) imports.set(alias.as, { module: alias.name, level: 0 });
    }
  }
  return imports;
}

function aliases(node: PyNode): { name: string; as: string }[] {
  const names = Array.isArray(node['names']) ? node['names'] : [];
  return names.filter(isPyNode).flatMap((a) => {
    const name = typeof a['name'] === 'string' ? a['name'] : undefined;
    if (name === undefined) return [];
    // `import a.b` binds `a`; `import a.b as x` and `from m import n as x` bind `x`.
    const as =
      typeof a['asname'] === 'string'
        ? a['asname']
        : node._ === 'Import'
          ? name.split('.')[0]
          : name;
    return as === undefined ? [] : [{ name, as }];
  });
}

/** `fastapi.FastAPI` for `FastAPI` imported from fastapi, `fastapi.FastAPI`, or an alias of either. */
export function qualified(
  func: PyValue | undefined,
  imports: ReadonlyMap<string, PyImport>,
): string | undefined {
  const dotted = dottedName(func);
  if (dotted === undefined) return undefined;
  const [head, ...rest] = dotted.split('.');
  const imported = head === undefined ? undefined : imports.get(head);
  if (imported === undefined) return undefined;
  const base =
    imported.name === undefined ? imported.module : `${imported.module}.${imported.name}`;
  return [base, ...rest].join('.');
}
