import ts from 'typescript';

/**
 * What the items of a list a hook returns are made of, and where a consumer reads them. A hook
 * such as `useCart()` returns `items`, and the fields of each item (`title`, `price`) are part
 * of what consumers depend on, although no type says so. Two halves that meet in the contract
 * diff: the provider side records the fields of the objects a store is given, the consumer
 * side records the lines where each field of an item is read.
 */

const SYNC_STORE = /^(?:React\.)?useSyncExternalStore$/;
const ARRAY_METHODS = new Set([
  'map',
  'forEach',
  'filter',
  'find',
  'findIndex',
  'findLast',
  'some',
  'every',
  'flatMap',
  'reduce',
  'reduceRight',
]);
// `reduce` passes the accumulator first, so the item is the second parameter.
const ITEM_SECOND = new Set(['reduce', 'reduceRight']);
const MAX_LINES_PER_FIELD = 50;

type FunctionNode = ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction;

/**
 * For each field a hook returns that is read with `useSyncExternalStore(store.subscribe,
 * store.get)`, the fields of the plain objects the file puts into that store as array items
 * (`store.set((items) => [...items, { id, title }])`). Objects built with a spread are partial
 * updates and are skipped. Only the hook's own file is read, and a store filled from another
 * file gives nothing, so the field is left out rather than guessed.
 */
export function storeElementFields(
  fn: FunctionNode,
  returned: ReadonlyMap<string, string>,
  sf: ts.SourceFile,
): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  if (fn.body === undefined) return out;
  for (const [field, local] of returned) {
    const store = storeOf(fn.body, local);
    if (store === undefined) continue;
    const keys = elementKeys(sf, store);
    if (keys.length > 0) out[field] = keys;
  }
  return out;
}

/** `const items = useSyncExternalStore(cart.subscribe, cart.get)` → `cart`. */
function storeOf(body: ts.Node, local: string): string | undefined {
  let store: string | undefined;
  const visit = (n: ts.Node): void => {
    if (store !== undefined) return;
    if (
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      n.name.text === local &&
      n.initializer !== undefined &&
      ts.isCallExpression(n.initializer) &&
      SYNC_STORE.test(n.initializer.expression.getText())
    ) {
      const [subscribe, snapshot] = n.initializer.arguments;
      const a = subscribe !== undefined ? ownerOf(subscribe, 'subscribe') : undefined;
      const b = snapshot !== undefined ? ownerOf(snapshot, 'get') : undefined;
      if (a !== undefined && a === b) store = a;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(body);
  return store;
}

function ownerOf(node: ts.Expression, member: string): string | undefined {
  return ts.isPropertyAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.name.text === member
    ? node.expression.text
    : undefined;
}

function elementKeys(sf: ts.SourceFile, store: string): string[] {
  const keys = new Set<string>();
  const visit = (n: ts.Node): void => {
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      ts.isIdentifier(n.expression.expression) &&
      n.expression.expression.text === store &&
      n.expression.name.text === 'set'
    ) {
      for (const arg of n.arguments) addArrayItemKeys(arg, keys, sf);
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return [...keys].sort();
}

function addArrayItemKeys(node: ts.Node, keys: Set<string>, sf: ts.SourceFile): void {
  if (ts.isArrayLiteralExpression(node)) {
    for (const item of node.elements) {
      if (ts.isObjectLiteralExpression(item)) addObjectKeys(item, keys, sf);
    }
  }
  ts.forEachChild(node, (child) => {
    addArrayItemKeys(child, keys, sf);
  });
}

function addObjectKeys(obj: ts.ObjectLiteralExpression, keys: Set<string>, sf: ts.SourceFile) {
  const own: string[] = [];
  for (const p of obj.properties) {
    if (ts.isSpreadAssignment(p) || ts.isComputedPropertyName(p.name)) return;
    own.push(p.name.getText(sf));
  }
  for (const k of own) keys.add(k);
}

/** Lines where each field of each item of a hook result is read: `{ items: { title: [84] } }`. */
export type ElementReads = Record<string, Record<string, number[]>>;

/**
 * `const { items } = useCart(); items.map((item) => item.title)` → `{ items: { title: [line] } }`.
 * Reads through `.map`, `.filter` and the other array methods, `for … of`, and destructured
 * parameters. An item handed to another function is not followed.
 */
export function elementReads(call: ts.CallExpression, sf: ts.SourceFile): ElementReads {
  const decl = call.parent;
  if (!ts.isVariableDeclaration(decl)) return {};
  const reads = new Map<string, Map<string, Set<number>>>();
  const record = (field: string, item: string, at: ts.Node) => {
    const byItem = reads.get(field) ?? new Map<string, Set<number>>();
    const lines = byItem.get(item) ?? new Set<number>();
    lines.add(sf.getLineAndCharacterOfPosition(at.getStart(sf)).line + 1);
    byItem.set(item, lines);
    reads.set(field, byItem);
  };

  // Which hook field a list expression is, if it is one: `items`, or `cart.items`.
  let listField: (expr: ts.Expression) => string | undefined;
  if (ts.isObjectBindingPattern(decl.name)) {
    const locals = new Map<string, string>();
    for (const e of decl.name.elements) {
      if (e.dotDotDotToken === undefined && ts.isIdentifier(e.name))
        locals.set(e.name.text, (e.propertyName ?? e.name).getText(sf));
    }
    listField = (expr) => (ts.isIdentifier(expr) ? locals.get(expr.text) : undefined);
  } else if (ts.isIdentifier(decl.name)) {
    const variable = decl.name.text;
    listField = (expr) =>
      ts.isPropertyAccessExpression(expr) &&
      ts.isIdentifier(expr.expression) &&
      expr.expression.text === variable
        ? expr.name.text
        : undefined;
  } else {
    return {};
  }

  const visit = (n: ts.Node): void => {
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      ARRAY_METHODS.has(n.expression.name.text)
    ) {
      const field = listField(n.expression.expression);
      const callback = n.arguments[0];
      if (
        field !== undefined &&
        callback !== undefined &&
        (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))
      ) {
        const index = ITEM_SECOND.has(n.expression.name.text) ? 1 : 0;
        itemReads(callback.parameters[index]?.name, callback.body, field, record, sf);
      }
    } else if (ts.isForOfStatement(n) && ts.isVariableDeclarationList(n.initializer)) {
      const field = listField(n.expression);
      if (field !== undefined)
        itemReads(n.initializer.declarations[0]?.name, n.statement, field, record, sf);
    }
    ts.forEachChild(n, visit);
  };
  visit(enclosingFunction(decl));

  return Object.fromEntries(
    [...reads].map(([field, byItem]) => [
      field,
      Object.fromEntries(
        [...byItem]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([item, lines]) => [
            item,
            [...lines].sort((a, b) => a - b).slice(0, MAX_LINES_PER_FIELD),
          ]),
      ),
    ]),
  );
}

function itemReads(
  item: ts.BindingName | undefined,
  body: ts.Node,
  field: string,
  record: (field: string, item: string, at: ts.Node) => void,
  sf: ts.SourceFile,
): void {
  if (item === undefined) return;
  if (ts.isObjectBindingPattern(item)) {
    for (const e of item.elements) {
      if (e.dotDotDotToken === undefined) record(field, (e.propertyName ?? e.name).getText(sf), e);
    }
    return;
  }
  if (!ts.isIdentifier(item)) return;
  const visit = (n: ts.Node): void => {
    if (
      ts.isPropertyAccessExpression(n) &&
      ts.isIdentifier(n.expression) &&
      n.expression.text === item.text
    )
      record(field, n.name.text, n.name);
    ts.forEachChild(n, visit);
  };
  visit(body);
}

function enclosingFunction(node: ts.Node): ts.Node {
  let current: ts.Node = node;
  while (!ts.isSourceFile(current) && !ts.isFunctionLike(current)) current = current.parent;
  return current;
}
