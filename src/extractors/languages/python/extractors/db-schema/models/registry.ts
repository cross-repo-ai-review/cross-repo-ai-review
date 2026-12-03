import path from 'node:path';
import { isPyNode, nodesOfType, type PyNode } from '../../../../../contracts/python-tree.js';
import { isTrue, keyword, lastName, positional, stringOf } from '../../../call-args.js';

/**
 * What a query needs to know about a model: its table, and the column each of its attributes is.
 * The models are found by the name of the class (a Django model, a SQLAlchemy declarative class) or
 * of the variable (a SQLAlchemy `Table`); a name two models share is left out, so a query on it is
 * never guessed.
 */
export interface PyModelInfo {
  table: string;
  /** attribute → column name */
  keys: Map<string, string>;
  /** Django: a relation's attribute → the model it points at. */
  relations: Map<string, string>;
  possible: boolean;
  /** Django, or SQLAlchemy. */
  orm: 'django' | 'sqlalchemy';
}

const SKIPPED = new Set(['ManyToManyField', 'GenericForeignKey', 'GenericRelation']);

export class PyModels {
  private readonly byName = new Map<string, PyModelInfo | 'ambiguous'>();

  get(name: string | undefined): PyModelInfo | undefined {
    const found = name === undefined ? undefined : this.byName.get(name);
    return found === 'ambiguous' ? undefined : found;
  }

  get size(): number {
    return this.byName.size;
  }

  private put(name: string, info: PyModelInfo): void {
    this.byName.set(name, this.byName.has(name) ? 'ambiguous' : info);
  }

  add(tree: PyNode, file: string): void {
    this.addDjango(tree, file);
    this.addSqlAlchemy(tree);
  }

  private addDjango(tree: PyNode, file: string): void {
    const app = appLabel(file);
    if (app === undefined) return;
    for (const cls of nodesOfType(tree, 'ClassDef')) {
      const bases = Array.isArray(cls['bases']) ? cls['bases'] : [];
      if (!bases.some((b) => lastName(b) === 'Model') || typeof cls['name'] !== 'string') continue;
      const body = Array.isArray(cls['body']) ? cls['body'].filter(isPyNode) : [];
      const meta = metaOf(body.find((s) => s._ === 'ClassDef' && s['name'] === 'Meta'));
      if (meta.abstract) continue;
      const keys = new Map<string, string>();
      const relations = new Map<string, string>();
      let primary = 'id';
      for (const statement of body) {
        const field = fieldOf(statement);
        if (field === undefined) continue;
        keys.set(field.attribute, field.column);
        if (field.target !== undefined) relations.set(field.attribute, field.target);
        if (field.primary) primary = field.column;
      }
      if (!keys.has('id') && ![...keys.values()].includes(primary)) keys.set('id', 'id');
      keys.set('pk', primary);
      this.put(cls['name'], {
        table: meta.dbTable ?? `${app}_${cls['name'].toLowerCase()}`,
        keys,
        relations,
        // Django's `<app>_<model>` is exact, and `Meta.db_table` is read, so a table is never a guess.
        possible: false,
        orm: 'django',
      });
    }
  }

  private addSqlAlchemy(tree: PyNode): void {
    for (const cls of nodesOfType(tree, 'ClassDef')) {
      const body = Array.isArray(cls['body']) ? cls['body'].filter(isPyNode) : [];
      const table = body.flatMap((s) => (s._ === 'Assign' ? tablename(s) : [])).at(0);
      if (table === undefined || typeof cls['name'] !== 'string') continue;
      const keys = new Map<string, string>();
      for (const s of body) {
        const column = columnOf(s);
        if (column !== undefined) keys.set(column.attribute, column.name);
      }
      this.put(cls['name'], {
        table,
        keys,
        relations: new Map(),
        possible: false,
        orm: 'sqlalchemy',
      });
    }
    // `users = Table('users', metadata, Column('id', ...))`: the variable is the table, `users.c.id` its column.
    for (const assign of nodesOfType(tree, 'Assign')) {
      const value = assign['value'];
      const target = Array.isArray(assign['targets']) ? assign['targets'][0] : undefined;
      if (!isPyNode(value) || value._ !== 'Call' || lastName(value['func']) !== 'Table') continue;
      if (!isPyNode(target) || typeof target['id'] !== 'string') continue;
      const [first, , ...rest] = positional(value);
      const table = stringOf(first);
      if (table === undefined) continue;
      const keys = new Map<string, string>();
      for (const a of rest)
        if (isPyNode(a) && a._ === 'Call' && lastName(a['func']) === 'Column') {
          const name = stringOf(positional(a)[0]);
          if (name !== undefined) keys.set(name, name);
        }
      this.put(target['id'], {
        table,
        keys,
        relations: new Map(),
        possible: false,
        orm: 'sqlalchemy',
      });
    }
  }
}

function appLabel(file: string): string | undefined {
  const dir = path.posix.dirname(file);
  if (path.posix.basename(file) === 'models.py') return path.posix.basename(dir);
  if (path.posix.basename(dir) === 'models') return path.posix.basename(path.posix.dirname(dir));
  return undefined;
}

function metaOf(meta: PyNode | undefined): { dbTable?: string; abstract: boolean } {
  const body =
    meta !== undefined && Array.isArray(meta['body']) ? meta['body'].filter(isPyNode) : [];
  let dbTable: string | undefined;
  let abstract = false;
  for (const s of body) {
    const t = Array.isArray(s['targets']) ? s['targets'][0] : undefined;
    if (s._ !== 'Assign' || !isPyNode(t)) continue;
    if (t['id'] === 'db_table') dbTable = stringOf(s['value']);
    if (t['id'] === 'abstract') abstract = isTrue(s['value']);
  }
  return { ...(dbTable === undefined ? {} : { dbTable }), abstract };
}

function fieldOf(
  statement: PyNode,
): { attribute: string; column: string; target?: string; primary: boolean } | undefined {
  if (statement._ !== 'Assign' && statement._ !== 'AnnAssign') return undefined;
  const value = statement['value'];
  const kind = isPyNode(value) && value._ === 'Call' ? lastName(value['func']) : undefined;
  if (!isPyNode(value) || kind === undefined) return undefined;
  if ((!kind.endsWith('Field') && kind !== 'ForeignKey') || SKIPPED.has(kind)) return undefined;
  const target =
    statement._ === 'Assign' && Array.isArray(statement['targets'])
      ? statement['targets'][0]
      : statement['target'];
  if (!isPyNode(target) || typeof target['id'] !== 'string') return undefined;
  const relation = kind === 'ForeignKey' || kind === 'OneToOneField';
  const first = positional(value)[0];
  const rel = relation ? (stringOf(first) ?? lastName(first)) : undefined;
  return {
    attribute: target['id'],
    column:
      stringOf(keyword(value, 'db_column')) ?? (relation ? `${target['id']}_id` : target['id']),
    primary: isTrue(keyword(value, 'primary_key')),
    ...(rel === undefined ? {} : { target: rel.split('.').pop() ?? rel }),
  };
}

function tablename(assign: PyNode): string[] {
  const targets = Array.isArray(assign['targets']) ? assign['targets'] : [];
  const t = targets[0];
  return isPyNode(t) && t['id'] === '__tablename__'
    ? [stringOf(assign['value'])].filter((s): s is string => s !== undefined)
    : [];
}

/** `id = Column(...)` and `id: Mapped[int] = mapped_column(...)`: the attribute and its column's name. */
function columnOf(statement: PyNode): { attribute: string; name: string } | undefined {
  if (statement._ !== 'Assign' && statement._ !== 'AnnAssign') return undefined;
  const value = statement['value'];
  if (
    !isPyNode(value) ||
    value._ !== 'Call' ||
    !['Column', 'mapped_column'].includes(lastName(value['func']) ?? '')
  )
    return undefined;
  const target =
    statement._ === 'Assign' && Array.isArray(statement['targets'])
      ? statement['targets'][0]
      : statement['target'];
  if (!isPyNode(target) || target._ !== 'Name' || typeof target['id'] !== 'string')
    return undefined;
  const args = positional(value);
  const written = stringOf(args[0]);
  return {
    attribute: target['id'],
    name: stringOf(keyword(value, 'name')) ?? written ?? target['id'],
  };
}
