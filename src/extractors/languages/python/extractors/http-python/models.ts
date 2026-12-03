import { qualified, type PyImport } from '../../imports.js';
import {
  constantOf,
  dottedName,
  isPyNode,
  nodesOfType,
  type PyNode,
  type PyValue,
} from '../../../../contracts/python-tree.js';

/** A Pydantic class as one file declares it; what it extends and refers to is resolved later. */
export interface PyModel {
  /** The base classes as written (`BaseModel`, `base.Item`), resolved through the file's imports. */
  bases: string[];
  /** Whether a base is Pydantic's own `BaseModel`. */
  pydantic: boolean;
  fields: PyModelField[];
}

export interface PyModelField {
  /** The name a client sends: the `alias` when the field has one. */
  name: string;
  /** A client must send it: no default, or `Field(...)` with none. `Optional[X]` alone is not required. */
  required: boolean;
  /** What the field holds, when it is (a list of) a class: the class as written. */
  ref?: PyClassRef;
}

export interface PyClassRef {
  dotted: string;
  /** The field is a list, set or tuple of it. */
  array: boolean;
}

const BASE_MODELS = new Set(['pydantic.BaseModel', 'pydantic.v1.BaseModel']);
const FIELDS = new Set(['pydantic.Field', 'pydantic.fields.Field', 'pydantic.v1.Field']);
const LISTS = new Set([
  'List',
  'list',
  'Sequence',
  'Set',
  'set',
  'FrozenSet',
  'frozenset',
  'Tuple',
  'tuple',
  'Iterable',
  'Collection',
]);

const asList = (value: PyValue | undefined): PyValue[] => (Array.isArray(value) ? value : []);

/** The classes of a file that look like Pydantic models: extending `BaseModel` or another class. */
export function readModels(
  module: PyNode,
  imports: ReadonlyMap<string, PyImport>,
): Map<string, PyModel> {
  const models = new Map<string, PyModel>();
  for (const cls of nodesOfType(module, 'ClassDef')) {
    if (typeof cls['name'] !== 'string') continue;
    const bases = asList(cls['bases']).flatMap((b) => {
      const dotted = dottedName(b);
      return dotted === undefined ? [] : [dotted];
    });
    if (bases.length === 0) continue;
    const pydantic = asList(cls['bases']).some((b) => BASE_MODELS.has(qualified(b, imports) ?? ''));
    const fields: PyModelField[] = [];
    for (const item of asList(cls['body'])) {
      if (!isPyNode(item) || item._ !== 'AnnAssign') continue;
      const target = item['target'];
      if (!isPyNode(target) || target._ !== 'Name' || typeof target['id'] !== 'string') continue;
      const id = target['id'];
      if (id.startsWith('_') || id === 'model_config') continue;
      const ref = refOf(item['annotation']);
      fields.push({
        name: aliasOf(item['value'], imports) ?? id,
        required: isRequired(item['value'], item['annotation'], imports),
        ...(ref === undefined ? {} : { ref }),
      });
    }
    models.set(cls['name'], { bases, pydantic, fields });
  }
  return models;
}

/** The `alias` of `Field(alias="x")`, which is the name a client sends. */
function aliasOf(
  value: PyValue | undefined,
  imports: ReadonlyMap<string, PyImport>,
): string | undefined {
  if (
    !isPyNode(value) ||
    value._ !== 'Call' ||
    !FIELDS.has(qualified(value['func'], imports) ?? '')
  )
    return undefined;
  const found = asList(value['keywords']).find(
    (k) => isPyNode(k) && (k['arg'] === 'alias' || k['arg'] === 'validation_alias'),
  );
  const alias = isPyNode(found) ? constantOf(found['value']) : undefined;
  return typeof alias === 'string' && alias !== '' ? alias : undefined;
}

const isNone = (node: PyValue | undefined) => isPyNode(node) && constantOf(node) === null;

/**
 * The class an annotation is, or is a list of: through `Optional`, `Union`, `Annotated`, `X | None`
 * and a quoted name. A dict, a scalar and anything else give nothing.
 */
export function refOf(annotation: PyValue | undefined, array = false): PyClassRef | undefined {
  if (!isPyNode(annotation)) return undefined;
  if (annotation._ === 'Name' || annotation._ === 'Attribute') {
    const dotted = dottedName(annotation);
    return dotted === undefined ? undefined : { dotted, array };
  }
  const text = constantOf(annotation);
  if (typeof text === 'string')
    return /^[A-Za-z_][\w.]*$/.test(text) ? { dotted: text, array } : undefined;
  if (annotation._ === 'BinOp')
    return refOf(isNone(annotation['left']) ? annotation['right'] : annotation['left'], array);
  if (annotation._ !== 'Subscript') return undefined;
  const base = (dottedName(annotation['value']) ?? '').split('.').pop() ?? '';
  const slice =
    isPyNode(annotation['slice']) && annotation['slice']._ === 'Index'
      ? annotation['slice']['value']
      : annotation['slice'];
  const items = isPyNode(slice) && slice._ === 'Tuple' ? asList(slice['elts']) : [slice];
  if (base === 'Optional' || base === 'Annotated') return refOf(items[0], array);
  if (base === 'Union')
    return refOf(
      items.find((i) => !isNone(i)),
      array,
    );
  if (LISTS.has(base)) return refOf(items[0], true);
  return undefined;
}

/**
 * Whether a client must send the field: it has no default, or is `Field(...)` or `Field()` with
 * neither `default` nor `default_factory`. `Optional[X]` with no default counts as not required:
 * Pydantic 1 treats it so and Pydantic 2 does not, and the doubt goes to the quieter side.
 */
function isRequired(
  value: PyValue | undefined,
  annotation: PyValue | undefined,
  imports: ReadonlyMap<string, PyImport>,
): boolean {
  if (value === undefined || value === null) return !allowsNone(annotation);
  if (!isPyNode(value) || value._ !== 'Call') return false;
  if (!FIELDS.has(qualified(value['func'], imports) ?? '')) return false;
  const keywords = asList(value['keywords']).filter(isPyNode);
  if (keywords.some((k) => k['arg'] === 'default' || k['arg'] === 'default_factory')) return false;
  const first = asList(value['args'])[0];
  return (first === undefined && !allowsNone(annotation)) || isEllipsis(first);
}

const isEllipsis = (node: PyValue | undefined): boolean =>
  isPyNode(node) &&
  (node._ === 'Ellipsis' ||
    (node._ === 'Constant' && isPyNode(node['value']) && node['value']._ === 'Ellipsis'));

/** `Optional[X]`, `Union[X, None]` and `X | None`: a value of `None` is accepted. */
function allowsNone(annotation: PyValue | undefined): boolean {
  if (!isPyNode(annotation)) return false;
  if (annotation._ === 'BinOp') return isNone(annotation['left']) || isNone(annotation['right']);
  if (annotation._ !== 'Subscript') return false;
  const base = (dottedName(annotation['value']) ?? '').split('.').pop() ?? '';
  const slice =
    isPyNode(annotation['slice']) && annotation['slice']._ === 'Index'
      ? annotation['slice']['value']
      : annotation['slice'];
  const items = isPyNode(slice) && slice._ === 'Tuple' ? asList(slice['elts']) : [slice];
  return base === 'Optional' || (base === 'Union' && items.some(isNone));
}
