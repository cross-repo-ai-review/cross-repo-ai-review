import {
  isPyNode,
  nodesOfType,
  type PyNode,
  type PyValue,
} from '../../../../../contracts/python-tree.js';
import type { ColumnDefinition, TableDef } from '../../../../../contracts/db-tables.js';
import { isFalse, isTrue, keyword, lastName, positional, stringOf } from '../../../call-args.js';

/** `Column(...)` and `mapped_column(...)` are both columns; the first also names a class attribute. */
const COLUMN_FACTORIES = new Set(['Column', 'mapped_column']);

/**
 * SQLAlchemy declarative classes (`__tablename__` and `Column` or `mapped_column` attributes, with
 * `Mapped[Optional[T]]` annotations) and classic `Table('name', metadata, Column(...))`.
 */
export function readSqlAlchemy(tree: PyNode, file: string): TableDef[] {
  const tables: TableDef[] = [];
  for (const cls of nodesOfType(tree, 'ClassDef')) {
    const body = Array.isArray(cls['body']) ? cls['body'].filter(isPyNode) : [];
    const name = body.flatMap((s) => (s._ === 'Assign' ? tablename(s) : [])).at(0);
    if (name === undefined) continue;
    const columns = body.flatMap((s) => attribute(s));
    tables.push({ name, file, line: cls.line ?? 1, columns });
  }
  for (const call of nodesOfType(tree, 'Call')) {
    if (lastName(call['func']) !== 'Table') continue;
    const [first, , ...rest] = positional(call);
    const name = stringOf(first);
    if (name === undefined) continue;
    const columns = rest.flatMap((a) =>
      isPyNode(a) && lastName(a) === 'Column' ? [fromColumn(a, undefined, undefined)] : [],
    );
    tables.push({ name, file, line: call.line ?? 1, columns });
  }
  return tables;
}

function tablename(assign: PyNode): string[] {
  const targets = Array.isArray(assign['targets']) ? assign['targets'] : [];
  const t = targets[0];
  return isPyNode(t) && t['id'] === '__tablename__'
    ? [stringOf(assign['value'])].filter((s): s is string => s !== undefined)
    : [];
}

/** An attribute assigned a column: `id = Column(...)` or `id: Mapped[int] = mapped_column(...)`. */
function attribute(statement: PyNode): ColumnDefinition[] {
  if (statement._ !== 'Assign' && statement._ !== 'AnnAssign') return [];
  const value = statement['value'];
  if (
    !isPyNode(value) ||
    value._ !== 'Call' ||
    !COLUMN_FACTORIES.has(lastName(value['func']) ?? '')
  )
    return [];
  const target =
    statement._ === 'Assign' && Array.isArray(statement['targets'])
      ? statement['targets'][0]
      : statement['target'];
  if (!isPyNode(target) || target._ !== 'Name' || typeof target['id'] !== 'string') return [];
  return [fromColumn(value, target['id'], statement['annotation'])];
}

function fromColumn(
  call: PyNode,
  attribute: string | undefined,
  annotation: PyValue | undefined,
): ColumnDefinition {
  const args = positional(call);
  const written = stringOf(args[0]);
  const rest = written === undefined ? args : args.slice(1);
  const typeArg = rest.find(
    (a) => isPyNode(a) && a._ !== 'Constant' && lastName(a) !== 'ForeignKey',
  );
  const foreignKey = rest.find(
    (a) => isPyNode(a) && a._ === 'Call' && lastName(a) === 'ForeignKey',
  );
  const mapped = mappedType(annotation);
  const primaryKey = isTrue(keyword(call, 'primary_key'));
  const target = isPyNode(foreignKey) ? stringOf(positional(foreignKey)[0]) : undefined;
  return {
    name: stringOf(keyword(call, 'name')) ?? written ?? attribute ?? 'unknown',
    type: typeOf(typeArg) ?? mapped.type ?? 'unknown',
    // Without `nullable=`, a `Mapped[T]` is not null, a `Mapped[Optional[T]]` is, and a plain Column is.
    nullable: primaryKey
      ? false
      : isFalse(keyword(call, 'nullable'))
        ? false
        : isTrue(keyword(call, 'nullable'))
          ? true
          : (mapped.nullable ?? true),
    hasDefault:
      keyword(call, 'default') !== undefined ||
      keyword(call, 'server_default') !== undefined ||
      keyword(call, 'insert_default') !== undefined,
    ...(primaryKey ? { primaryKey: true } : {}),
    ...(isTrue(keyword(call, 'unique')) ? { unique: true } : {}),
    ...(target === undefined ? {} : { references: target }),
    line: call.line ?? 1,
  };
}

/** `String(50)` → `string(50)`, `sa.Integer` → `integer`. */
function typeOf(node: PyValue | undefined): string | undefined {
  if (!isPyNode(node)) return undefined;
  const name = lastName(node)?.toLowerCase();
  if (name === undefined) return undefined;
  const length = node._ === 'Call' ? positional(node)[0] : undefined;
  const n =
    isPyNode(length) && typeof length['value'] === 'number' ? `(${String(length['value'])})` : '';
  return `${name}${n}`;
}

/** `Mapped[Optional[str]]` → `{ type: 'str', nullable: true }`, `Mapped[int]` → not null. */
function mappedType(annotation: PyValue | undefined): { type?: string; nullable?: boolean } {
  if (
    !isPyNode(annotation) ||
    annotation._ !== 'Subscript' ||
    lastName(annotation['value']) !== 'Mapped'
  )
    return {};
  const inner = annotation['slice'];
  if (isPyNode(inner) && inner._ === 'Subscript' && lastName(inner['value']) === 'Optional') {
    const t = lastName(inner['slice']);
    return { ...(t === undefined ? {} : { type: t.toLowerCase() }), nullable: true };
  }
  // `Mapped[int | None]`
  if (isPyNode(inner) && inner._ === 'BinOp') {
    const sides = [inner['left'], inner['right']];
    const none = sides.findIndex((x) => isPyNode(x) && x._ === 'Constant' && x['value'] === null);
    const other = none === -1 ? undefined : lastName(sides[1 - none]);
    if (other !== undefined) return { type: other.toLowerCase(), nullable: true };
  }
  const t = lastName(inner);
  return { ...(t === undefined ? {} : { type: t.toLowerCase() }), nullable: false };
}
