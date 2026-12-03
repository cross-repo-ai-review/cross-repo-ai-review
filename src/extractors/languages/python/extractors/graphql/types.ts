import type { GqlArgument, GqlField, GqlType } from '../../../../contracts/graphql.js';
import { isPyNode, type PyNode, type PyValue } from '../../../../contracts/python-tree.js';

/** A type of a code-first Python schema, before the class names it refers to are made GraphQL names. */
export interface PyGqlType {
  kind: GqlType['kind'];
  /** The Python class name, which other annotations refer to. */
  className: string;
  /** The GraphQL name (`name=` or `Meta.name`), else the class name. */
  name: string;
  file: string;
  line: number;
  fields: GqlField[];
  /** Classes named as interfaces (Graphene's `Meta.interfaces`) or bases (Strawberry); only interfaces are kept as such. */
  implements: string[];
  members: string[];
  /** Classes whose fields this one also has: its Python bases and the interfaces it implements. */
  inherits: string[];
}

/** A GraphQL type as written in Python, before class names are resolved: `{ name, list, itemsNull, nullable }`. */
export interface TypeRef {
  name: string;
  list: boolean;
  itemsNull: boolean;
  nullable: boolean;
  /** A default value as written: an input field with one is optional. */
  default?: string;
}

/** `[T!]!` text, with a class name turned into its GraphQL name. */
export function renderRef(ref: TypeRef, names: ReadonlyMap<string, string>): string {
  const name = names.get(ref.name) ?? ref.name;
  const inner = ref.list ? `[${name}${ref.itemsNull ? '' : '!'}]` : name;
  return `${inner}${ref.nullable ? '' : '!'}`;
}

/** Both Strawberry and Graphene write names in camelCase unless told not to. */
export function camel(name: string): string {
  return name.replace(/_+([a-zA-Z0-9])/g, (_m, c: string) => c.toUpperCase());
}

export const SCALARS: Readonly<Record<string, string>> = {
  str: 'String',
  int: 'Int',
  float: 'Float',
  bool: 'Boolean',
  ID: 'ID',
  datetime: 'DateTime',
  date: 'Date',
  time: 'Time',
  Decimal: 'Decimal',
  UUID: 'UUID',
  JSON: 'JSON',
  // Graphene's scalar classes.
  String: 'String',
  Int: 'Int',
  Float: 'Float',
  Boolean: 'Boolean',
  DateTime: 'DateTime',
  Date: 'Date',
  Time: 'Time',
  JSONString: 'JSONString',
  BigInt: 'BigInt',
};

export const list = (v: PyValue | undefined): PyValue[] => (Array.isArray(v) ? v : []);
export const nodes = (v: PyValue | undefined): PyNode[] => list(v).filter(isPyNode);
export const str = (v: PyValue | undefined): string | undefined =>
  typeof v === 'string' ? v : undefined;

/** Resolves class names to GraphQL names in every field and argument, now that all classes are known. */
export function finish(
  types: readonly PyGqlType[],
  refs: ReadonlyMap<GqlField | GqlArgument, TypeRef>,
): { type: GqlType; file: string }[] {
  const names = new Map(types.map((t) => [t.className, t.name]));
  const byClass = new Map(types.map((t) => [t.className, t]));
  // Own fields win over inherited ones of the same name, as in Python.
  const fieldsOf = (t: PyGqlType, seen: ReadonlySet<string>): GqlField[] => {
    const own = new Set(t.fields.map((f) => f.name));
    const inherited = t.inherits.flatMap((b) => {
      const base = byClass.get(b);
      return base === undefined || seen.has(b) ? [] : fieldsOf(base, new Set([...seen, b]));
    });
    const unique = new Map(inherited.filter((f) => !own.has(f.name)).map((f) => [f.name, f]));
    return [...unique.values(), ...t.fields];
  };
  const typeOf = (x: GqlField | GqlArgument) => {
    const ref = refs.get(x);
    return ref === undefined ? undefined : renderRef(ref, names);
  };
  return types.map((t) => ({
    file: t.file,
    type: {
      kind: t.kind,
      name: t.name,
      line: t.line,
      implements: t.implements
        .filter((i) => byClass.get(i)?.kind === 'interface')
        .map((i) => names.get(i) ?? i),
      members: t.members.map((m) => names.get(m) ?? m),
      fields: fieldsOf(t, new Set([t.className])).map((f) => {
        const rendered = typeOf(f);
        // Only an input field's default is part of its type; an output field's is how it resolves.
        const fallback = t.kind === 'input' ? refs.get(f)?.default : undefined;
        return {
          ...f,
          ...(rendered === undefined
            ? {}
            : { type: fallback === undefined ? rendered : `${rendered} = ${fallback}` }),
          args: f.args.map((a) => ({ ...a, type: typeOf(a) ?? a.type })),
        };
      }),
    },
  }));
}

/** A default value as GraphQL would show it: a literal as JSON, anything else as `…`. */
export function defaultText(node: PyValue | undefined): string | undefined {
  if (node === undefined || node === null) return undefined;
  if (!isPyNode(node)) return undefined;
  if (node._ === 'Constant') {
    const v = node['value'];
    return v === null ? 'null' : typeof v === 'object' ? '…' : JSON.stringify(v);
  }
  return '…';
}
