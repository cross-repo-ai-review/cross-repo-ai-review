import type { GqlArgument, GqlField, GqlType } from '../../../../contracts/graphql.js';
import {
  isPyNode,
  nodesOfType,
  type PyNode,
  type PyValue,
} from '../../../../contracts/python-tree.js';
import { isTrue, keyword, lastName, positional, stringOf } from '../../call-args.js';
import { qualified, type PyImport } from '../../imports.js';
import { camel, defaultText, nodes, SCALARS, str, type PyGqlType, type TypeRef } from './types.js';

/**
 * Graphene: subclasses of `ObjectType`, `InputObjectType`, `Interface`, `Enum`, `Union` and
 * `Mutation`, with fields written as class attributes (`name = graphene.String(required=True)`,
 * `graphene.Field(User, id=graphene.ID())`, `graphene.List(graphene.NonNull(Post))`). A
 * `Mutation`'s `Arguments` are the arguments of the field `CreateUser.Field()` makes, and its own
 * fields are its payload type. `class Meta` gives `name`, `interfaces` and a union's `types`.
 * A `DjangoObjectType` is read only for the fields it writes out, not those of its model.
 */
const BASES: Readonly<Record<string, GqlType['kind'] | 'mutation'>> = {
  ObjectType: 'object',
  DjangoObjectType: 'object',
  InputObjectType: 'input',
  Interface: 'interface',
  Enum: 'enum',
  Union: 'union',
  Mutation: 'mutation',
};
const NOT_ARGS = new Set([
  'required',
  'description',
  'name',
  'default_value',
  'deprecation_reason',
  'resolver',
  'source',
]);

export interface GrapheneState {
  types: PyGqlType[];
  refs: Map<GqlField | GqlArgument, TypeRef>;
  /** Arguments of each `Mutation` class, for the fields `X.Field()` makes. */
  mutationArgs: Map<string, GqlArgument[]>;
  /** Fields made by `X.Field()`, which take X's arguments once every file is read. */
  mutationFields: { field: GqlField; mutation: string }[];
}

export function readGraphene(
  tree: PyNode,
  file: string,
  imports: ReadonlyMap<string, PyImport>,
  state: GrapheneState,
): void {
  const graphene = (node: PyValue | undefined): string | undefined => {
    const q = qualified(node, imports);
    return q !== undefined && /^graphene(?:_django)?\./.test(q) ? q.split('.').pop() : undefined;
  };

  for (const cls of nodesOfType(tree, 'ClassDef')) {
    const className = str(cls['name']);
    const base = nodes(cls['bases'])
      .map((b) => BASES[graphene(b) ?? ''])
      .find((k) => k !== undefined);
    if (className === undefined || base === undefined) continue;
    const body = nodes(cls['body']);
    const meta = body.find((s) => s._ === 'ClassDef' && s['name'] === 'Meta');
    const metaValue = (key: string) =>
      nodes(meta?.['body']).find(
        (s) => s._ === 'Assign' && nodes(s['targets']).some((t) => t['id'] === key),
      )?.['value'];
    const type: PyGqlType = {
      kind: base === 'mutation' ? 'object' : base,
      className,
      name: stringOf(metaValue('name')) ?? className,
      file,
      line: cls.line ?? 1,
      fields: [],
      implements: namesOf(metaValue('interfaces')),
      members: base === 'union' ? namesOf(metaValue('types')) : [],
      // A Graphene type has the fields of its interfaces and of the classes it extends.
      inherits: [
        ...namesOf(metaValue('interfaces')),
        ...nodes(cls['bases']).flatMap((b) =>
          graphene(b) === undefined ? (lastName(b) ?? []) : [],
        ),
      ],
    };
    for (const s of body) {
      if (s._ !== 'Assign') continue;
      const target = nodes(s['targets'])[0];
      const pyName = str(target?.['id']);
      if (pyName === undefined) continue;
      if (base === 'enum') {
        type.fields.push({ name: pyName, args: [], line: s.line ?? 1 });
        continue;
      }
      const field = fieldOf(s['value'], pyName, s.line ?? 1, state, graphene);
      if (field !== undefined) type.fields.push(field);
    }
    if (base === 'mutation') {
      const args = body.find((s) => s._ === 'ClassDef' && s['name'] === 'Arguments');
      state.mutationArgs.set(
        className,
        nodes(args?.['body']).flatMap((s) => {
          const pyName = str(nodes(s['targets'])[0]?.['id']);
          return s._ === 'Assign' && pyName !== undefined
            ? (argOf(s['value'], pyName, state, graphene) ?? [])
            : [];
        }),
      );
    }
    state.types.push(type);
  }
}

/** A field written as a class attribute, or nothing when the value is not a GraphQL type. */
function fieldOf(
  value: PyValue | undefined,
  pyName: string,
  line: number,
  state: GrapheneState,
  graphene: (n: PyValue | undefined) => string | undefined,
): GqlField | undefined {
  if (!isPyNode(value) || value._ !== 'Call') return undefined;
  const func = value['func'];
  // `create_user = CreateUser.Field()`: the mutation's payload, with its arguments.
  if (
    isPyNode(func) &&
    func._ === 'Attribute' &&
    func['attr'] === 'Field' &&
    graphene(func) === undefined
  ) {
    const mutation = lastName(func['value']);
    if (mutation === undefined) return undefined;
    const field: GqlField = {
      name: stringOf(keyword(value, 'name')) ?? camel(pyName),
      type: '?',
      args: [],
      line,
    };
    state.refs.set(field, { name: mutation, list: false, itemsNull: false, nullable: true });
    state.mutationFields.push({ field, mutation });
    return field;
  }
  const ref = typeRef(value, graphene);
  if (ref === undefined) return undefined;
  const args = (Array.isArray(value['keywords']) ? value['keywords'] : []).flatMap((k) => {
    if (!isPyNode(k) || typeof k['arg'] !== 'string' || NOT_ARGS.has(k['arg'])) return [];
    return argOf(k['value'], k['arg'], state, graphene) ?? [];
  });
  const field: GqlField = {
    name: stringOf(keyword(value, 'name')) ?? camel(pyName),
    type: '?',
    args,
    line,
  };
  const d = defaultText(keyword(value, 'default_value'));
  state.refs.set(field, d === undefined ? ref : { ...ref, default: d });
  return field;
}

function argOf(
  value: PyValue | undefined,
  pyName: string,
  state: GrapheneState,
  graphene: (n: PyValue | undefined) => string | undefined,
): GqlArgument | undefined {
  const ref = typeRef(value, graphene);
  if (ref === undefined || !isPyNode(value)) return undefined;
  const d = defaultText(keyword(value, 'default_value'));
  const arg: GqlArgument = {
    name: stringOf(keyword(value, 'name')) ?? camel(pyName),
    type: '?',
    ...(d === undefined ? {} : { default: d }),
  };
  state.refs.set(arg, ref);
  return arg;
}

/**
 * The type a Graphene expression stands for: `graphene.String(required=True)`, `Field(User)`,
 * `List(NonNull(Post))`, `NonNull(String)`, `Argument(ID, required=True)`, a class, or a
 * `"module.Class"` string.
 */
function typeRef(
  node: PyValue | undefined,
  graphene: (n: PyValue | undefined) => string | undefined,
): TypeRef | undefined {
  if (!isPyNode(node)) return undefined;
  const plain = (name: string): TypeRef => ({
    name: SCALARS[name] ?? name,
    list: false,
    itemsNull: false,
    nullable: true,
  });
  if (node._ === 'Constant' && typeof node['value'] === 'string')
    return plain(node['value'].replace(/^.*\./, ''));
  if (node._ === 'Name' || node._ === 'Attribute') {
    const name = graphene(node) ?? lastName(node);
    return name === undefined ? undefined : plain(name);
  }
  if (node._ === 'Lambda') return typeRef(node['body'], graphene);
  if (node._ !== 'Call') return undefined;
  const kind = graphene(node['func']);
  const required = isTrue(keyword(node, 'required'));
  const first = positional(node)[0];
  let ref: TypeRef | undefined;
  if (kind === 'Field' || kind === 'Argument' || kind === 'InputField')
    ref = typeRef(first, graphene);
  else if (kind === 'NonNull') {
    const inner = typeRef(first, graphene);
    ref = inner === undefined ? undefined : { ...inner, nullable: false };
  } else if (kind === 'List') {
    const inner = typeRef(first, graphene);
    ref =
      inner === undefined || inner.list
        ? undefined
        : { name: inner.name, list: true, itemsNull: inner.nullable, nullable: true };
  } else if (kind !== undefined && SCALARS[kind] !== undefined) ref = plain(kind);
  else if (kind === undefined) {
    // `Role()` or `UserType()`: an instance of a type of this schema.
    const name = lastName(node['func']);
    ref = name === undefined ? undefined : plain(name);
  }
  return ref === undefined ? undefined : required ? { ...ref, nullable: false } : ref;
}

function namesOf(node: PyValue | undefined): string[] {
  if (!isPyNode(node)) return [];
  if (node._ === 'Tuple' || node._ === 'List')
    return (Array.isArray(node['elts']) ? node['elts'] : []).flatMap((e) => lastName(e) ?? []);
  const one = lastName(node);
  return one === undefined ? [] : [one];
}
