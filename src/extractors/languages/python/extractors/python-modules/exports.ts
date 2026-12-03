import { isPyNode, type PyNode } from '../../../../contracts/python-tree.js';
import { stringOf } from '../../call-args.js';
import { classSignature, functionSignature, type Sig } from './definitions.js';

export interface PublicName {
  name: string;
  kind: 'function' | 'class' | 'type' | 'value';
  signature: Sig;
  line: number;
}

/** A name a package re-exports from a module it imports (`from .utils import parse`). */
export interface ReExport {
  name: string;
  from: string;
  original: string;
  line: number;
}

export interface ModuleExports {
  defined: PublicName[];
  reexports: ReExport[];
  /** `__all__` when the module sets it; then only those names are public. */
  all: string[] | undefined;
}

/**
 * The public names of a module: its top-level functions and classes whose names do not start with
 * an underscore, or exactly the names in `__all__` when it has one. `from .x import y` is a
 * re-export of `y` when it is in an `__init__` (the usual way a package presents its API) or listed
 * in `__all__`, and `y` is public by the same rule. It is resolved to its definition later.
 */
export function readModule(
  tree: PyNode,
  isInit: boolean,
  resolveRelative: (level: number, module: string) => string | undefined,
): ModuleExports {
  const body = Array.isArray(tree['body']) ? tree['body'].filter(isPyNode) : [];
  const all = allOf(body);
  const isPublic = (name: string) =>
    all === undefined ? !name.startsWith('_') : all.includes(name);
  const defined: PublicName[] = [];
  const reexports: ReExport[] = [];
  for (const s of body) {
    const line = s.line ?? 1;
    const name = typeof s['name'] === 'string' ? s['name'] : undefined;
    if (
      (s._ === 'FunctionDef' || s._ === 'AsyncFunctionDef') &&
      name !== undefined &&
      isPublic(name)
    ) {
      defined.push({ name, kind: 'function', signature: functionSignature(s), line });
    } else if (s._ === 'ClassDef' && name !== undefined && isPublic(name)) {
      const { kind, signature } = classSignature(s);
      defined.push({ name, kind, signature, line });
    } else if (s._ === 'ImportFrom' && typeof s['level'] === 'number' && s['level'] > 0) {
      const from = resolveRelative(s['level'], typeof s['module'] === 'string' ? s['module'] : '');
      if (from === undefined || !Array.isArray(s['names'])) continue;
      for (const alias of s['names'].filter(isPyNode)) {
        const original = typeof alias['name'] === 'string' ? alias['name'] : undefined;
        if (original === undefined || original === '*') continue;
        const exposed = typeof alias['asname'] === 'string' ? alias['asname'] : original;
        // A package's `__init__` presents its API by importing it; in any other module an import is
        // just a dependency, unless `__all__` lists the name.
        const listed = all?.includes(exposed) === true;
        if (isPublic(exposed) && (isInit || listed))
          reexports.push({ name: exposed, from, original, line });
      }
    }
  }
  return { defined, reexports, all };
}

function allOf(body: PyNode[]): string[] | undefined {
  for (const s of body) {
    const targets = s._ === 'Assign' && Array.isArray(s['targets']) ? s['targets'] : [s['target']];
    const target = targets[0];
    if (!isPyNode(target) || target['id'] !== '__all__') continue;
    const value = s['value'];
    if (!isPyNode(value) || !Array.isArray(value['elts'])) continue;
    return value['elts'].flatMap((e) => stringOf(e) ?? []);
  }
  return undefined;
}
