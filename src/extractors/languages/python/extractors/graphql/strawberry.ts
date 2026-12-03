import type { GqlArgument, GqlField, GqlType } from '../../../../contracts/graphql.js';
import {
  isPyNode,
  nodesOfType,
  type PyNode,
  type PyValue,
} from '../../../../contracts/python-tree.js';
import { keyword, lastName, positional, stringOf } from '../../call-args.js';
import { qualified, type PyImport } from '../../imports.js';
import {
  camel,
  defaultText,
  list,
  nodes,
  SCALARS,
  str,
  type PyGqlType,
  type TypeRef,
} from './types.js';

/**
 * Strawberry: `@strawberry.type`, `input`, `interface` (also `strawberry.federation.*`) classes
 * whose annotated attributes are fields, methods decorated `@strawberry.field`, `mutation` or
 * `subscription` with their arguments, `@strawberry.enum` classes, and unions written as
 * `Annotated[Union[A, B], strawberry.union("Name")]`. Names are camelCase unless `name=` says
 * otherwise, and `strawberry.Private` attributes are not fields.
 */
const CLASS_KINDS: Readonly<Record<string, GqlType['kind']>> = {
  type: 'object',
  input: 'input',
  interface: 'interface',
  enum: 'enum',
};
const FIELD_DECORATORS = new Set(['field', 'mutation', 'subscription']);
const NOT_ARGS = new Set(['self', 'cls', 'root', 'info']);

export function readStrawberry(
  tree: PyNode,
  file: string,
  imports: ReadonlyMap<string, PyImport>,
  out: { types: PyGqlType[]; refs: Map<GqlField | GqlArgument, TypeRef> },
): void {
  const strawberry = (node: PyValue | undefined): string | undefined => {
    const target = isPyNode(node) && node._ === 'Call' ? node['func'] : node;
    const q = qualified(target, imports);
    return q?.startsWith('strawberry.') === true ? q.split('.').pop() : undefined;
  };

  for (const cls of nodesOfType(tree, 'ClassDef')) {
    const className = str(cls['name']);
    const decorator = nodes(cls['decorator_list']).find(
      (d) => CLASS_KINDS[strawberry(d) ?? ''] !== undefined,
    );
    if (className === undefined || decorator === undefined) continue;
    const kind = CLASS_KINDS[strawberry(decorator) ?? ''] ?? 'object';
    const named = decorator._ === 'Call' ? stringOf(keyword(decorator, 'name')) : undefined;
    const type: PyGqlType = {
      kind,
      className,
      name: named ?? className,
      file,
      line: cls.line ?? 1,
      fields: [],
      // A Strawberry interface is a base class.
      implements: nodes(cls['bases']).flatMap((b) => lastName(b) ?? []),
      members: [],
      inherits: nodes(cls['bases']).flatMap((b) => lastName(b) ?? []),
    };
    for (const s of nodes(cls['body'])) {
      if (kind === 'enum') {
        if (s._ === 'Assign')
          for (const t of nodes(s['targets']))
            if (typeof t['id'] === 'string')
              type.fields.push({ name: t['id'], args: [], line: s.line ?? 1 });
        continue;
      }
      if (s._ === 'AnnAssign') readAttribute(s, type, out.refs, strawberry);
      if (s._ === 'FunctionDef' || s._ === 'AsyncFunctionDef')
        readMethod(s, type, out.refs, strawberry);
    }
    out.types.push(type);
  }

  // `SearchResult = Annotated[Union[A, B], strawberry.union("SearchResult")]`
  for (const assign of nodesOfType(tree, 'Assign')) {
    const value = assign['value'];
    if (!isPyNode(value) || value._ !== 'Subscript' || lastName(value['value']) !== 'Annotated')
      continue;
    const [inner, ...marks] = sliceItems(value);
    const mark = marks.find((m) => strawberry(m) === 'union');
    const name = isPyNode(mark) ? stringOf(positional(mark)[0]) : undefined;
    if (name === undefined) continue;
    out.types.push({
      kind: 'union',
      className: str(nodes(assign['targets'])[0]?.['id']) ?? name,
      name,
      file,
      line: assign.line ?? 1,
      fields: [],
      implements: [],
      members: unionMembers(inner),
      inherits: [],
    });
  }
}

function readAttribute(
  s: PyNode,
  type: PyGqlType,
  refs: Map<GqlField | GqlArgument, TypeRef>,
  strawberry: (n: PyValue | undefined) => string | undefined,
): void {
  const target = s['target'];
  const pyName = isPyNode(target) ? str(target['id']) : undefined;
  const annotation = s['annotation'];
  if (pyName === undefined || ['Private', 'ClassVar'].includes(outerName(annotation) ?? '')) return;
  const value = s['value'];
  const field = isPyNode(value) && strawberry(value) === 'field' ? value : undefined;
  const ref = refOf(annotation);
  const fallback = field === undefined ? value : keyword(field, 'default');
  const gql: GqlField = {
    name: stringOf(field === undefined ? undefined : keyword(field, 'name')) ?? camel(pyName),
    type: '?',
    args: [],
    line: s.line ?? 1,
  };
  if (ref !== undefined) {
    const d = defaultText(fallback);
    refs.set(gql, d === undefined ? ref : { ...ref, default: d });
  }
  type.fields.push(gql);
}

function readMethod(
  fn: PyNode,
  type: PyGqlType,
  refs: Map<GqlField | GqlArgument, TypeRef>,
  strawberry: (n: PyValue | undefined) => string | undefined,
): void {
  const decorator = nodes(fn['decorator_list']).find((d) =>
    FIELD_DECORATORS.has(strawberry(d) ?? ''),
  );
  const pyName = str(fn['name']);
  if (decorator === undefined || pyName === undefined) return;
  const named = decorator._ === 'Call' ? stringOf(keyword(decorator, 'name')) : undefined;
  const args = isPyNode(fn['args']) ? fn['args'] : undefined;
  const params = nodes(args?.['args']);
  const defaults = list(args?.['defaults']);
  const firstDefault = params.length - defaults.length;
  const gqlArgs: GqlArgument[] = [];
  const add = (p: PyNode, fallback: PyValue | undefined) => {
    const argName = str(p['arg']);
    if (argName === undefined || NOT_ARGS.has(argName) || lastName(p['annotation']) === 'Info')
      return;
    const ref = refOf(p['annotation']);
    const d = defaultText(fallback);
    const arg: GqlArgument = {
      name: camel(argName),
      type: '?',
      ...(d === undefined ? {} : { default: d }),
    };
    if (ref !== undefined) refs.set(arg, ref);
    gqlArgs.push(arg);
  };
  params.forEach((p, i) => {
    add(p, i >= firstDefault ? defaults[i - firstDefault] : undefined);
  });
  const kwDefaults = list(args?.['kw_defaults']);
  nodes(args?.['kwonlyargs']).forEach((p, i) => {
    add(p, kwDefaults[i] ?? undefined);
  });
  const field: GqlField = {
    name: named ?? camel(pyName),
    type: '?',
    args: gqlArgs,
    line: fn.line ?? 1,
  };
  const ref = refOf(fn['returns']);
  if (ref !== undefined) refs.set(field, ref);
  type.fields.push(field);
}

/** The items of a subscript: `X[A, B]` → `[A, B]`, `X[A]` → `[A]` (Python 3.8 wraps them in `Index`). */
function sliceItems(node: PyNode): PyValue[] {
  let slice = node['slice'];
  if (isPyNode(slice) && slice._ === 'Index') slice = slice['value'];
  if (isPyNode(slice) && slice._ === 'Tuple') return list(slice['elts']);
  return slice === undefined ? [] : [slice];
}

function outerName(node: PyValue | undefined): string | undefined {
  return isPyNode(node) && node._ === 'Subscript' ? lastName(node['value']) : undefined;
}

const isNone = (n: PyValue | undefined) =>
  isPyNode(n) && n._ === 'Constant' && (n['value'] === null || n['value'] === undefined);

function unionMembers(node: PyValue | undefined): string[] {
  if (!isPyNode(node)) return [];
  if (node._ === 'Subscript' && lastName(node['value']) === 'Union')
    return sliceItems(node).flatMap((x) => (isNone(x) ? [] : (refOf(x)?.name ?? [])));
  if (node._ === 'BinOp') return [...unionMembers(node['left']), ...unionMembers(node['right'])];
  const ref = refOf(node);
  return ref === undefined ? [] : [ref.name];
}

/** The GraphQL type of a Python annotation: `str`, `Optional[int]`, `list["Post"]`, `User | None`. */
export function refOf(node: PyValue | undefined): TypeRef | undefined {
  if (!isPyNode(node)) return undefined;
  const one = (name: string): TypeRef => ({
    name: SCALARS[name] ?? name,
    list: false,
    itemsNull: false,
    nullable: false,
  });
  if (node._ === 'Constant' && typeof node['value'] === 'string')
    return one(node['value'].replace(/^.*\./, ''));
  if (node._ === 'Name' || node._ === 'Attribute') {
    const name = lastName(node);
    return name === undefined ? undefined : one(name);
  }
  if (node._ === 'BinOp' && isPyNode(node['op']) && node['op']._ === 'BitOr') {
    const sides = [node['left'], node['right']].filter((x) => !isNone(x));
    const inner = sides.length === 1 ? refOf(sides[0]) : undefined;
    return inner === undefined ? undefined : { ...inner, nullable: true };
  }
  if (node._ !== 'Subscript') return undefined;
  const outer = lastName(node['value']);
  const items = sliceItems(node);
  if (outer === 'Optional') {
    const inner = refOf(items[0]);
    return inner === undefined ? undefined : { ...inner, nullable: true };
  }
  if (outer === 'Union') {
    const rest = items.filter((x) => !isNone(x));
    const inner = rest.length === 1 ? refOf(rest[0]) : undefined;
    return inner === undefined ? undefined : { ...inner, nullable: rest.length < items.length };
  }
  if (outer === 'Annotated') return refOf(items[0]);
  if (
    ['list', 'List', 'Sequence', 'Iterable', 'set', 'Set', 'tuple', 'Tuple'].includes(outer ?? '')
  ) {
    const inner = refOf(items[0]);
    return inner === undefined || inner.list
      ? undefined
      : { name: inner.name, list: true, itemsNull: inner.nullable, nullable: false };
  }
  return undefined;
}
