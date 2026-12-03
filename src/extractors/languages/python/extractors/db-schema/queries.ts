import type { Confidence } from '../../../../contracts/contract.js';
import {
  isPyNode,
  nodesOfType,
  walk,
  type PyNode,
  type PyValue,
} from '../../../../contracts/python-tree.js';
import type { SqlAction, SqlUses } from '../../../../contracts/sql-uses.js';
import { lastName, stringOf } from '../../call-args.js';
import { collectImports, qualified, type PyImport } from '../../imports.js';
import type { PyModelInfo, PyModels } from './models/registry.js';

/**
 * The tables and columns the queries of Django's ORM and SQLAlchemy use (plan M5, "ORM queries other
 * than Prisma", Python slice). A call chain is one use of a table with what is done to it (select,
 * insert, update, delete) and the columns it names: `Book.objects.filter(author__name='x')`,
 * `select(User.id).where(User.email == 'x')`, `session.query(User).filter_by(email='x')`. A model is
 * known by the name of its class, so a query on a name two models share is not read.
 */
export interface PyOrmUse {
  uses: SqlUses;
  node: PyNode;
  confidence: Confidence;
}

const newUses = (): SqlUses => ({ tables: new Map(), columns: new Map() });
function addTable(u: SqlUses, table: string, action: SqlAction): void {
  const s = u.tables.get(table) ?? new Set<SqlAction>();
  s.add(action);
  u.tables.set(table, s);
}
function addColumn(u: SqlUses, table: string, column: string, action: SqlAction): void {
  const key = `${table}.${column}`;
  const s = u.columns.get(key) ?? new Set<SqlAction>();
  s.add(action);
  u.columns.set(key, s);
}

interface Link {
  name: string;
  args: PyValue[];
  keywords: PyNode[];
  node: PyNode;
  /** The first call of a chain that is a plain function (`select(…)`), not a method. */
  root: boolean;
}

const list = (v: PyValue | undefined): PyValue[] => (Array.isArray(v) ? v : []);

function chain(call: PyNode): { links: Link[]; base: PyValue | undefined } {
  const links: Link[] = [];
  let cur: PyValue | undefined = call;
  while (isPyNode(cur) && cur._ === 'Call') {
    const func: PyValue | undefined = cur['func'];
    const link = {
      args: list(cur['args']),
      keywords: list(cur['keywords']).filter(isPyNode),
      node: cur,
    };
    if (isPyNode(func) && func._ === 'Attribute' && typeof func['attr'] === 'string') {
      links.unshift({ ...link, name: func['attr'], root: false });
      cur = func['value'];
    } else {
      links.unshift({ ...link, name: lastName(func) ?? '', root: true });
      cur = undefined;
      break;
    }
  }
  return { links, base: cur };
}

const kw = (link: Link): { name: string; value: PyValue | undefined }[] =>
  link.keywords.flatMap((k) =>
    typeof k['arg'] === 'string' ? [{ name: k['arg'], value: k['value'] }] : [],
  );

// ---- Django ---------------------------------------------------------------------------------

const LOOKUPS = new Set([
  'exact',
  'iexact',
  'contains',
  'icontains',
  'in',
  'gt',
  'gte',
  'lt',
  'lte',
  'startswith',
  'istartswith',
  'endswith',
  'iendswith',
  'range',
  'isnull',
  'regex',
  'iregex',
  'date',
  'year',
  'month',
  'day',
  'week',
  'week_day',
  'quarter',
  'time',
  'hour',
  'minute',
  'second',
  'has_key',
  'has_keys',
  'has_any_keys',
  'contained_by',
  'overlap',
  'search',
  'unaccent',
]);
const DJANGO_FILTERS = new Set(['filter', 'exclude', 'get', 'get_or_create', 'update_or_create']);
const DJANGO_STRING_ARGS = new Set([
  'order_by',
  'values',
  'values_list',
  'only',
  'defer',
  'distinct',
  'latest',
  'earliest',
  'in_bulk',
]);

export function djangoUses(tree: PyNode, models: PyModels): PyOrmUse[] {
  const out: PyOrmUse[] = [];
  const calls = nodesOfType(tree, 'Call');
  const inner = innerCalls(calls);
  for (const call of calls) {
    if (inner.has(call)) continue;
    const { links, base } = chain(call);
    // `Book.objects`, `shop.models.Book.objects`, `Book._default_manager`
    if (
      !isPyNode(base) ||
      base._ !== 'Attribute' ||
      !['objects', '_default_manager', '_base_manager'].includes(
        typeof base['attr'] === 'string' ? base['attr'] : '',
      )
    )
      continue;
    const model = models.get(lastName(base['value']));
    if (model === undefined || model.orm !== 'django') continue;
    const uses = newUses();
    const actions = new Set<SqlAction>();
    const column = (path: string, action: SqlAction) => {
      lookup(uses, models, model, path, action);
    };
    for (const link of links) {
      const stringArgs = DJANGO_STRING_ARGS.has(link.name);
      if (DJANGO_FILTERS.has(link.name)) {
        for (const { name, value } of kw(link)) {
          if (name === 'defaults') {
            if (isPyNode(value) && value._ === 'Dict')
              for (const k of list(value['keys'])) {
                const key = stringOf(k);
                if (key !== undefined)
                  column(key, link.name === 'update_or_create' ? 'update' : 'insert');
              }
            continue;
          }
          column(name, 'select');
        }
        for (const a of link.args)
          conditionColumns(a, (c) => {
            column(c, 'select');
          });
        // They read the row first, then write when there is none.
        if (link.name === 'get_or_create')
          (['select', 'insert'] as SqlAction[]).forEach((a) => actions.add(a));
        if (link.name === 'update_or_create')
          (['select', 'insert', 'update'] as SqlAction[]).forEach((a) => actions.add(a));
      }
      if (stringArgs)
        for (const a of link.args) {
          const s = stringOf(a);
          if (s !== undefined && s !== '?') column(s.replace(/^-/, ''), 'select');
        }
      if (link.name === 'create') {
        actions.add('insert');
        for (const { name } of kw(link)) column(name, 'insert');
      }
      if (link.name === 'bulk_create') {
        actions.add('insert');
        const objects = link.args[0];
        // `bulk_create([Book(title='a')])`: the keywords of each constructor
        walkConstructors(objects, model, models, (name) => {
          column(name, 'insert');
        });
      }
      if (link.name === 'update') {
        actions.add('update');
        for (const { name } of kw(link)) column(name, 'update');
      }
      if (link.name === 'bulk_update') {
        actions.add('update');
        const fields = link.args[1];
        for (const f of isPyNode(fields) ? list(fields['elts']) : []) {
          const s = stringOf(f);
          if (s !== undefined) column(s, 'update');
        }
      }
      if (link.name === 'delete') actions.add('delete');
      // `Book(title='a').save()` is a chain on the constructor, read below.
    }
    if (actions.size === 0) actions.add('select');
    for (const a of actions) addTable(uses, model.table, a);
    out.push({ uses, node: call, confidence: model.possible ? 'possible' : 'high' });
  }
  // `Book(title='a').save()`
  for (const call of calls) {
    const func = call['func'];
    if (!isPyNode(func) || func._ !== 'Attribute' || func['attr'] !== 'save') continue;
    const made = func['value'];
    if (!isPyNode(made) || made._ !== 'Call') continue;
    const model = models.get(lastName(made['func']));
    if (model === undefined || model.orm !== 'django') continue;
    const uses = newUses();
    addTable(uses, model.table, 'insert');
    for (const k of list(made['keywords']).filter(isPyNode))
      if (typeof k['arg'] === 'string') lookup(uses, models, model, k['arg'], 'insert');
    out.push({ uses, node: call, confidence: model.possible ? 'possible' : 'high' });
  }
  return out;
}

/** `Q(a=1) | ~Q(b=2)`, `F('a')`: the columns a condition names, through the operators. */
function conditionColumns(node: PyValue | undefined, add: (column: string) => void): void {
  if (!isPyNode(node)) return;
  if (node._ === 'Call') {
    const name = lastName(node['func']);
    if (name === 'Q') {
      for (const k of list(node['keywords']).filter(isPyNode))
        if (typeof k['arg'] === 'string') add(k['arg']);
      for (const a of list(node['args'])) conditionColumns(a, add);
    }
    if (name === 'F') {
      const s = stringOf(list(node['args'])[0]);
      if (s !== undefined) add(s);
    }
    return;
  }
  if (node._ === 'BinOp') {
    conditionColumns(node['left'], add);
    conditionColumns(node['right'], add);
  }
  if (node._ === 'UnaryOp') conditionColumns(node['operand'], add);
}

function walkConstructors(
  node: PyValue | undefined,
  model: PyModelInfo,
  models: PyModels,
  add: (name: string) => void,
): void {
  if (!isPyNode(node)) return;
  if (node._ === 'Call') {
    const target = models.get(lastName(node['func']));
    if (target === model)
      for (const k of list(node['keywords']).filter(isPyNode))
        if (typeof k['arg'] === 'string') add(k['arg']);
    return;
  }
  for (const e of [...list(node['elts']), node['elt']]) walkConstructors(e, model, models, add);
}

/** `author__name__icontains`: each part names a column of the model it is on, through the relations. */
function lookup(
  uses: SqlUses,
  models: PyModels,
  start: PyModelInfo,
  path: string,
  action: SqlAction,
): void {
  let model: PyModelInfo | undefined = start;
  for (const part of path.split('__')) {
    if (model === undefined || LOOKUPS.has(part)) return;
    const column = model.keys.get(part);
    if (column === undefined) return;
    addColumn(uses, model.table, column, action);
    const next = model.relations.get(part);
    if (next === undefined) return;
    model = models.get(next);
    if (model !== undefined) addTable(uses, model.table, 'select');
    // After a relation the action is a read of the other table's column.
    action = 'select';
  }
}

// ---- SQLAlchemy ------------------------------------------------------------------------------

const ROOTS: Readonly<Record<string, SqlAction>> = {
  select: 'select',
  insert: 'insert',
  update: 'update',
  delete: 'delete',
};
const JOINS = new Set(['join', 'outerjoin', 'select_from', 'join_from']);

export function sqlalchemyUses(tree: PyNode, models: PyModels): PyOrmUse[] {
  const out: PyOrmUse[] = [];
  const imports: ReadonlyMap<string, PyImport> = collectImports(tree);
  const calls = nodesOfType(tree, 'Call');
  const inner = innerCalls(calls);
  const sa = (m: PyModelInfo | undefined): m is PyModelInfo => m?.orm === 'sqlalchemy';
  /** The model a name or `Model.attr` / `table.c.attr` refers to. */
  const modelOf = (n: PyValue | undefined): PyModelInfo | undefined => {
    const name = isPyNode(n) && n._ === 'Name' && typeof n['id'] === 'string' ? n['id'] : undefined;
    const m = models.get(name);
    return sa(m) ? m : undefined;
  };
  /** Every column an expression names: `User.email`, `users.c.email`, `users.c['email']`. */
  const columnsIn = (node: PyValue | undefined, add: (m: PyModelInfo, column: string) => void) => {
    if (!isPyNode(node)) return;
    walk(node, (n) => {
      if (n._ === 'Attribute' && typeof n['attr'] === 'string') {
        const direct = modelOf(n['value']);
        if (direct !== undefined) {
          const column = direct.keys.get(n['attr']);
          if (column !== undefined) add(direct, column);
        }
        const v = n['value'];
        if (isPyNode(v) && v._ === 'Attribute' && v['attr'] === 'c') {
          const table = modelOf(v['value']);
          if (table !== undefined) add(table, n['attr']);
        }
      }
      if (n._ === 'Subscript') {
        const v = n['value'];
        const key = stringOf(isPyNode(n['slice']) ? n['slice'] : undefined);
        if (isPyNode(v) && v._ === 'Attribute' && v['attr'] === 'c' && key !== undefined) {
          const table = modelOf(v['value']);
          if (table !== undefined) add(table, key);
        }
      }
    });
  };
  for (const call of calls) {
    if (inner.has(call)) continue;
    const { links } = chain(call);
    const first = links[0];
    if (first === undefined) continue;
    // `select(...)` imported from sqlalchemy, or `sa.select(...)` through an alias of the module.
    const full = qualified(first.node['func'], imports);
    const rootAction =
      full !== undefined && /^sqlalchemy\b/.test(full) ? ROOTS[first.name] : undefined;
    const isQuery = rootAction === undefined && !first.root && first.name === 'query';
    if (rootAction === undefined && !isQuery) continue;
    const uses = newUses();
    let possible = false;
    const touched = new Map<PyModelInfo, SqlAction[]>();
    const table = (m: PyModelInfo, action: SqlAction) => {
      touched.set(m, [...(touched.get(m) ?? []), action]);
      addTable(uses, m.table, action);
    };
    // The models the chain is about: the arguments of the root, and of `join`, `select_from`.
    const rootAction2: SqlAction = rootAction ?? 'select';
    const mainModels: PyModelInfo[] = [];
    for (const a of first.args) {
      const m = modelOf(a);
      if (m !== undefined) {
        table(m, rootAction2);
        mainModels.push(m);
      }
      columnsIn(a, (m2, c) => {
        table(m2, rootAction2 === 'select' ? 'select' : rootAction2);
        addColumn(uses, m2.table, c, 'select');
        if (!mainModels.includes(m2)) mainModels.push(m2);
      });
    }
    if (mainModels.length === 0 && !first.args.some((a) => modelOf(a) !== undefined)) continue;
    for (const link of links.slice(1)) {
      if (JOINS.has(link.name))
        for (const a of link.args) {
          const m = modelOf(a);
          if (m !== undefined) table(m, 'select');
        }
      if (link.name === 'delete') for (const m of mainModels) table(m, 'delete');
      // Conditions, ordering, grouping: `User.email == 'x'`
      if (
        ['where', 'filter', 'having', 'order_by', 'group_by', 'on', 'join', 'outerjoin'].includes(
          link.name,
        )
      )
        for (const a of link.args)
          columnsIn(a, (m, c) => {
            addColumn(uses, m.table, c, 'select');
          });
      if (link.name === 'filter_by')
        for (const { name } of kw(link))
          for (const m of mainModels.slice(0, 1)) {
            const c = m.keys.get(name);
            if (c !== undefined) addColumn(uses, m.table, c, 'select');
          }
      // Written values: `.values(a=1)`, `.values({'a': 1})`, `.update({'a': 1})` on a query.
      const written: SqlAction | undefined =
        link.name === 'values'
          ? rootAction === 'update'
            ? 'update'
            : 'insert'
          : link.name === 'update' && isQuery
            ? 'update'
            : undefined;
      if (written !== undefined) {
        const target = mainModels[0];
        if (written === 'update' && link.name === 'update')
          for (const m of mainModels) table(m, 'update');
        if (target !== undefined) {
          for (const { name } of kw(link)) {
            const c = target.keys.get(name);
            if (c !== undefined) addColumn(uses, target.table, c, written);
          }
          for (const a of link.args) {
            if (!isPyNode(a) || a._ !== 'Dict') continue;
            for (const k of list(a['keys'])) {
              const s = stringOf(k);
              if (s !== undefined) {
                const c = target.keys.get(s) ?? (target.keys.has(s) ? s : undefined);
                if (c !== undefined) addColumn(uses, target.table, c, written);
              } else
                columnsIn(k, (m, c) => {
                  addColumn(uses, m.table, c, written);
                });
            }
          }
        }
      }
    }
    if (touched.size === 0) continue;
    for (const m of touched.keys()) if (m.possible) possible = true;
    out.push({ uses, node: call, confidence: possible ? 'possible' : 'high' });
  }
  // `session.add(User(name='x'))`, `add_all([...])`, `bulk_save_objects([...])`
  for (const call of calls) {
    const func = call['func'];
    if (
      !isPyNode(func) ||
      func._ !== 'Attribute' ||
      !['add', 'add_all', 'bulk_save_objects', 'merge'].includes(
        typeof func['attr'] === 'string' ? func['attr'] : '',
      )
    )
      continue;
    const uses = newUses();
    let found = false;
    for (const a of list(call['args'])) {
      for (const made of isPyNode(a) && a._ === 'Call'
        ? [a]
        : isPyNode(a)
          ? list(a['elts']).filter(isPyNode)
          : []) {
        if (made._ !== 'Call') continue;
        const m = modelOf(made['func']);
        if (m === undefined) continue;
        found = true;
        addTable(uses, m.table, 'insert');
        for (const k of list(made['keywords']).filter(isPyNode)) {
          const c = typeof k['arg'] === 'string' ? m.keys.get(k['arg']) : undefined;
          if (c !== undefined) addColumn(uses, m.table, c, 'insert');
        }
      }
    }
    if (found) out.push({ uses, node: call, confidence: 'high' });
  }
  return out;
}

/** The calls that are the `value` of another call's attribute: the inside of a chain. */
function innerCalls(calls: readonly PyNode[]): Set<PyNode> {
  const inner = new Set<PyNode>();
  for (const c of calls) {
    const func = c['func'];
    if (
      isPyNode(func) &&
      func._ === 'Attribute' &&
      isPyNode(func['value']) &&
      func['value']._ === 'Call'
    )
      inner.add(func['value']);
  }
  return inner;
}
