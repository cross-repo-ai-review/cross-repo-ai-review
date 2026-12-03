import type { PyImport } from '../../imports.js';
import type { PyModelField, PyClassRef, PyModel } from './models.js';
import { refOf } from './models.js';
import type { BodyParam } from './body.js';
import type { PyValue } from '../../../../contracts/python-tree.js';

/** What the expansion needs of the project: each file's classes and imports, and where a module is. */
export interface ModelWorld {
  models(file: string): ReadonlyMap<string, PyModel> | undefined;
  imports(file: string): ReadonlyMap<string, PyImport> | undefined;
  /** The file of a module imported from `from`; see `moduleFile` in `index.ts`. */
  moduleFile(from: string, module: string, level: number): string | undefined;
}

interface Resolved {
  file: string;
  name: string;
  model: PyModel;
}

const MAX_DEPTH = 6;
const join = (base: string, name: string) => (base === '' ? name : `${base}.${name}`);

/** The class a name written in `file` stands for: one of the file's own, or one it imports. */
export function resolveClass(
  world: ModelWorld,
  file: string,
  dotted: string,
): Resolved | undefined {
  const [head = '', ...rest] = dotted.split('.');
  const own = world.models(file)?.get(head);
  if (own !== undefined && rest.length === 0) return { file, name: head, model: own };
  const imported = world.imports(file)?.get(head);
  if (imported === undefined) return undefined;
  // `from m import Item`: the class is in module `m`. `import m` or `from p import m`: it is in `m`, named by the rest.
  const tries: [string, string | undefined][] = [];
  if (imported.name !== undefined && rest.length === 0)
    tries.push([imported.module, imported.name]);
  const module =
    imported.name === undefined ? imported.module : `${imported.module}.${imported.name}`;
  tries.push([module.replace(/^\./, ''), rest[0]]);
  for (const [mod, name] of tries) {
    if (name === undefined) continue;
    const target = world.moduleFile(file, mod, imported.level);
    const model = target === undefined ? undefined : world.models(target)?.get(name);
    if (target !== undefined && model !== undefined) return { file: target, name, model };
  }
  return undefined;
}

/** Whether a class is a Pydantic model: it extends `BaseModel`, or a class that does. */
function isModel(world: ModelWorld, found: Resolved, seen: ReadonlySet<string>): boolean {
  if (found.model.pydantic) return true;
  const key = `${found.file}#${found.name}`;
  if (seen.has(key)) return false;
  return found.model.bases.some((base) => {
    const parent = resolveClass(world, found.file, base);
    return parent !== undefined && isModel(world, parent, new Set([...seen, key]));
  });
}

/** The fields of a model, its base classes' first, so that a field it redeclares wins. */
function fieldsOf(world: ModelWorld, found: Resolved, seen: ReadonlySet<string>): PyModelField[] {
  const key = `${found.file}#${found.name}`;
  if (seen.has(key)) return [];
  const inherited = found.model.bases.flatMap((base) => {
    const parent = resolveClass(world, found.file, base);
    return parent === undefined ? [] : fieldsOf(world, parent, new Set([...seen, key]));
  });
  const merged = new Map(inherited.map((f) => [f.name, f]));
  for (const field of found.model.fields) merged.set(field.name, field);
  return [...merged.values()];
}

/**
 * Every field path a model declares, as the JS side writes them (`lines`, `lines[].sku`,
 * `owner.name`): nested models are followed, lists add `[]`. A cycle is cut where it closes.
 */
function pathsOf(
  world: ModelWorld,
  found: Resolved,
  prefix: string,
  chain: ReadonlySet<string>,
  depth: number,
  into: Set<string>,
  /** Every ancestor is required, so a required field here is one a client must send. */
  required: Set<string> | undefined,
  ancestors: boolean,
): void {
  const key = `${found.file}#${found.name}`;
  if (depth > MAX_DEPTH) return;
  for (const field of fieldsOf(world, found, new Set())) {
    const path = join(prefix, field.name);
    into.add(path);
    const must = ancestors && field.required;
    if (must) required?.add(path);
    const ref: PyClassRef | undefined = field.ref;
    const target = ref === undefined ? undefined : resolveClass(world, found.file, ref.dotted);
    if (ref === undefined || target === undefined) continue;
    const next = `${target.file}#${target.name}`;
    if (chain.has(next) || next === key || !isModel(world, target, new Set())) continue;
    pathsOf(
      world,
      target,
      ref.array ? `${path}[]` : path,
      new Set([...chain, key]),
      depth + 1,
      into,
      required,
      must,
    );
  }
}

/**
 * The body fields a FastAPI route declares through Pydantic models. One body model is the body
 * itself; with several, or with `Body(embed=True)`, each sits under its parameter's name, as
 * FastAPI reads it.
 */
export function modelBodyFields(
  world: ModelWorld,
  file: string,
  params: readonly BodyParam[],
): { fields: string[]; required: string[] } {
  const bodies = params.flatMap((param) => {
    const ref = refOf(param.annotation);
    const found = ref === undefined ? undefined : resolveClass(world, file, ref.dotted);
    return ref === undefined || found === undefined || !isModel(world, found, new Set())
      ? []
      : [{ param, ref, found }];
  });
  const into = new Set<string>();
  const required = new Set<string>();
  for (const { param, ref, found } of bodies) {
    const nested = bodies.length > 1 || param.embed;
    const prefix = nested ? `${param.name}${ref.array ? '[]' : ''}` : ref.array ? '[]' : '';
    if (nested) {
      into.add(param.name);
      if (!param.optional) required.add(param.name);
    }
    pathsOf(world, found, prefix, new Set(), 0, into, required, !param.optional);
  }
  return { fields: [...into].sort(), required: [...required].sort() };
}

/**
 * The fields of the model an annotation names (`response_model=Item`, `-> list[Item]`), or
 * `undefined` when it is not a model this project declares: the caller then reads the returns.
 */
export function annotationFields(
  world: ModelWorld,
  file: string,
  annotation: PyValue | undefined,
): string[] | undefined {
  const ref = refOf(annotation);
  const found = ref === undefined ? undefined : resolveClass(world, file, ref.dotted);
  if (ref === undefined || found === undefined || !isModel(world, found, new Set()))
    return undefined;
  const into = new Set<string>();
  pathsOf(world, found, ref.array ? '[]' : '', new Set(), 0, into, undefined, false);
  return [...into].sort();
}
