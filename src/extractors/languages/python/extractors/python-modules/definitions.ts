import {
  constantOf,
  isPyNode,
  type PyNode,
  type PyValue,
} from '../../../../contracts/python-tree.js';
import { keyword, lastName, positional } from '../../call-args.js';

export type Json = string | number | boolean | Json[] | { [key: string]: Json };
export type Sig = { [key: string]: Json };

/** The source of an annotation or default, as a short string, rebuilt from the syntax tree. */
export function expressionText(node: PyValue | undefined): string | undefined {
  if (!isPyNode(node)) return undefined;
  switch (node._) {
    case 'Name':
      return typeof node['id'] === 'string' ? node['id'] : undefined;
    case 'Attribute': {
      const base = expressionText(node['value']);
      return base === undefined || typeof node['attr'] !== 'string'
        ? undefined
        : `${base}.${node['attr']}`;
    }
    case 'Constant': {
      const v = constantOf(node);
      return v === undefined
        ? '…'
        : typeof v === 'string'
          ? JSON.stringify(v)
          : v === null
            ? 'None'
            : v === true
              ? 'True'
              : v === false
                ? 'False'
                : String(v);
    }
    case 'Subscript': {
      const inner = node['slice'];
      const parts =
        isPyNode(inner) && inner._ === 'Tuple' && Array.isArray(inner['elts'])
          ? inner['elts'].map(expressionText)
          : [expressionText(inner)];
      return `${expressionText(node['value']) ?? '?'}[${parts.map((p) => p ?? '?').join(', ')}]`;
    }
    case 'BinOp':
      return `${expressionText(node['left']) ?? '?'} | ${expressionText(node['right']) ?? '?'}`;
    case 'List':
    case 'Tuple':
      return Array.isArray(node['elts'])
        ? `[${node['elts'].map((e) => expressionText(e) ?? '?').join(', ')}]`
        : '[]';
    case 'Call':
      return `${expressionText(node['func']) ?? '?'}(…)`;
    default:
      return '…';
  }
}

interface Param {
  name: string;
  kind: 'positional-only' | 'positional' | 'keyword-only' | 'var-positional' | 'var-keyword';
  type?: string;
  default?: string;
  optional: boolean;
  rest?: boolean;
}

/** The parameters of a `def`, in call order, with how each may be passed. `self` and `cls` are left out. */
export function parametersOf(fn: PyNode, skipFirst: boolean): Param[] {
  const args = isPyNode(fn['args']) ? fn['args'] : undefined;
  if (args === undefined) return [];
  const list = (key: string) => (Array.isArray(args[key]) ? args[key].filter(isPyNode) : []);
  const posonly = list('posonlyargs');
  const normal = list('args');
  const defaults = Array.isArray(args['defaults']) ? args['defaults'] : [];
  const positionalAll = [...posonly, ...normal];
  const firstDefault = positionalAll.length - defaults.length;
  const out: Param[] = [];
  positionalAll.forEach((a, i) => {
    if (skipFirst && i === 0) return;
    const d = i >= firstDefault ? expressionText(defaults[i - firstDefault]) : undefined;
    out.push(param(a, i < posonly.length ? 'positional-only' : 'positional', d));
  });
  if (isPyNode(args['vararg']))
    out.push({ ...param(args['vararg'], 'var-positional', undefined), rest: true, optional: true });
  const kwonly = list('kwonlyargs');
  const kwDefaults = Array.isArray(args['kw_defaults']) ? args['kw_defaults'] : [];
  kwonly.forEach((a, i) => out.push(param(a, 'keyword-only', expressionText(kwDefaults[i]))));
  if (isPyNode(args['kwarg']))
    out.push({ ...param(args['kwarg'], 'var-keyword', undefined), rest: true, optional: true });
  return out;
}

function param(arg: PyNode, kind: Param['kind'], def: string | undefined): Param {
  const type = expressionText(arg['annotation']);
  return {
    name: typeof arg['arg'] === 'string' ? arg['arg'] : '?',
    kind,
    ...(type === undefined ? {} : { type }),
    ...(def === undefined ? {} : { default: def }),
    optional: def !== undefined,
  };
}

const compact = (p: Param): Sig => ({
  name: p.name,
  kind: p.kind,
  optional: p.optional,
  ...(p.rest === true ? { rest: true } : {}),
  ...(p.default === undefined ? {} : { default: p.default }),
  ...(p.type === undefined ? {} : { type: p.type }),
});

export function functionSignature(fn: PyNode, skipFirst = false): Sig {
  const returns = expressionText(fn['returns']);
  return {
    params: parametersOf(fn, skipFirst).map(compact),
    ...(returns === undefined ? {} : { returns }),
    ...(fn._ === 'AsyncFunctionDef' ? { async: true } : {}),
  };
}

const MODEL_BASES = new Set(['BaseModel', 'TypedDict', 'NamedTuple', 'BaseSettings']);

interface Field {
  name: string;
  type?: string;
  default?: string;
  required: boolean;
}

/** Annotated attributes of a class body: `name: str`, `count: int = 0`, `x: int = field(default=1)`. */
function fieldsOf(cls: PyNode): Field[] {
  const body = Array.isArray(cls['body']) ? cls['body'].filter(isPyNode) : [];
  const out: Field[] = [];
  for (const s of body) {
    if (s._ !== 'AnnAssign' || !isPyNode(s['target']) || typeof s['target']['id'] !== 'string')
      continue;
    const name = s['target']['id'];
    if (name.startsWith('_')) continue;
    const annotation = expressionText(s['annotation']);
    if (annotation?.startsWith('ClassVar') === true) continue;
    // A missing value comes from the parser as `null`.
    const value = s['value'] ?? undefined;
    const call = isPyNode(value) && value._ === 'Call' ? value : undefined;
    // `field(default=…)`, `Field(...)` and `attr.ib(default=…)` hold the default in a keyword.
    const holder =
      call !== undefined &&
      ['field', 'Field', 'attrib', 'ib'].includes(lastName(call['func']) ?? '');
    const defaultNode = holder
      ? (keyword(call, 'default') ??
        keyword(call, 'default_factory') ??
        (positional(call)[0] !== undefined && lastName(call['func']) === 'Field'
          ? positional(call)[0]
          : undefined))
      : value;
    const required =
      defaultNode === undefined &&
      !(annotation !== undefined && /\bNone\b|Optional\[/.test(annotation) && false);
    const d = expressionText(defaultNode);
    out.push({
      name,
      ...(annotation === undefined ? {} : { type: annotation }),
      ...(d === undefined ? {} : { default: d }),
      required,
    });
  }
  return out;
}

export type ClassKind = 'class' | 'type';

/** A class: bases, fields of data classes, the constructor callers use, and its public methods. */
export function classSignature(cls: PyNode): { kind: ClassKind; signature: Sig } {
  const bases = (Array.isArray(cls['bases']) ? cls['bases'] : []).flatMap(
    (b) => expressionText(b) ?? [],
  );
  const decorators = (Array.isArray(cls['decorator_list']) ? cls['decorator_list'] : []).map(
    (d) => lastName(d) ?? '',
  );
  const body = Array.isArray(cls['body']) ? cls['body'].filter(isPyNode) : [];
  const baseNames = bases.map((b) => b.split('.').at(-1) ?? b);
  const dataclass = decorators.some((d) =>
    ['dataclass', 'define', 'frozen', 'mutable', 's', 'attrs'].includes(d),
  );
  const model = baseNames.some((b) => MODEL_BASES.has(b));
  const typed = baseNames.includes('TypedDict');
  const fields = dataclass || model ? fieldsOf(cls) : [];
  const init = body.find(
    (s) => (s._ === 'FunctionDef' || s._ === 'AsyncFunctionDef') && s['name'] === '__init__',
  );
  const constructor: Sig[] =
    init !== undefined
      ? parametersOf(init, true).map(compact)
      : fields.map((f) => ({
          name: f.name,
          kind: typed ? 'keyword-only' : 'positional',
          optional: !f.required,
          ...(f.default === undefined ? {} : { default: f.default }),
          ...(f.type === undefined ? {} : { type: f.type }),
        }));
  const methods: Sig[] = body
    .filter(
      (s) =>
        (s._ === 'FunctionDef' || s._ === 'AsyncFunctionDef') &&
        typeof s['name'] === 'string' &&
        !s['name'].startsWith('_'),
    )
    .map((m) => ({ name: m['name'] as string, kind: 'method', ...functionSignature(m, true) }));
  const members: Sig[] = [
    ...fields.map((f) => ({
      name: f.name,
      kind: 'field',
      required: f.required,
      ...(f.type === undefined ? {} : { type: f.type }),
      ...(f.default === undefined ? {} : { default: f.default }),
    })),
    ...methods,
  ];
  return {
    kind: typed ? 'type' : 'class',
    signature: {
      ...(bases.length === 0 ? {} : { bases }),
      ...(constructor.length === 0 ? {} : { constructor }),
      ...(members.length === 0 ? {} : { members }),
    },
  };
}
