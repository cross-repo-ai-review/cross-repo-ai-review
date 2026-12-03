import ts from 'typescript';
import type { BrowserStateCollector, BrowserWhere } from '../../../../contracts/browser-state.js';
import { collectImports } from '../modules/imports.js';

/**
 * State stores that micro-frontends share (architecture: `browser-shared-state`, stores):
 * - Redux Toolkit: a `createSlice({ name, initialState })` is `redux:<key>`, its key being the name
 *   a `configureStore` / `combineReducers` of the file gives its reducer, else the slice's name.
 *   A selector (`useSelector((s) => s.cart.items)`, or a function of a `RootState`) reads `items`
 *   of `redux:cart`.
 * - NgRx: `createFeature({ name })`, `StoreModule.forFeature('cart', reducer)`, `provideState`, and
 *   the keys of `StoreModule.forRoot` / `provideStore` are `ngrx:<key>`, with the fields of the
 *   `createReducer` initial state. `createFeatureSelector('cart')`, the projectors of
 *   `createSelector` over it, and `store.select(...)` are its reads.
 * - Zustand and Pinia: a store is used through the hook a package exports, so it is
 *   `store:<hook name>` (`store:useCartStore`), with the fields of the state, getters and actions.
 *   An import of a `use…Store` hook from another package is a use, with the fields read through
 *   a selector, the store object, destructuring, `storeToRefs` or `getState()`.
 * Fields are the top-level keys. A store in a `.vue` file is not read.
 */
export const STORE_MODULES =
  /['"](?:@reduxjs\/toolkit|redux|react-redux|@ngrx\/store|zustand(?:\/[\w-]+)?|pinia)['"]/;

const SELECTOR_HOOK = /^use\w*Selector$/;
const STORE_HOOK = /^use[A-Z]\w*Store$/;

type Where = (node: ts.Node) => BrowserWhere;

export function readStores(sf: ts.SourceFile, state: BrowserStateCollector, where: Where): void {
  const text = sf.text;
  if (/['"](?:@reduxjs\/toolkit|redux|react-redux)['"]/.test(text)) readRedux(sf, state, where);
  if (/['"]@ngrx\/store['"]/.test(text)) readNgrx(sf, state, where);
  if (/['"](?:zustand(?:\/[\w-]+)?|pinia)['"]/.test(text)) readHookStores(sf, state, where);
  readStoreHookUses(sf, state, where);
}

// ---------------------------------------------------------------- Redux

function readRedux(sf: ts.SourceFile, state: BrowserStateCollector, where: Where): void {
  const objects = constObjects(sf);
  // `configureStore({ reducer: { cart: cartSlice.reducer } })` and `combineReducers({ cart: … })`.
  const keyOfSlice = new Map<string, string>();
  for (const call of calls(sf, ['configureStore', 'combineReducers'])) {
    const arg = call.arguments[0];
    const map = calleeName(call) === 'configureStore' ? prop(objectOf(arg), 'reducer') : arg;
    for (const p of objectOf(map)?.properties ?? []) {
      if (!ts.isPropertyAssignment(p) && !ts.isShorthandPropertyAssignment(p)) continue;
      const key = keyName(p.name);
      const value = ts.isPropertyAssignment(p) ? p.initializer : p.name;
      const root = rootName(value);
      if (key !== undefined && root !== undefined) keyOfSlice.set(root, key);
    }
  }
  for (const call of calls(sf, ['createSlice'])) {
    const options = objectOf(call.arguments[0]);
    const name = literal(prop(options, 'name'));
    if (name === undefined) continue;
    const holder = call.parent;
    const variable =
      ts.isVariableDeclaration(holder) && ts.isIdentifier(holder.name) ? holder.name.text : '';
    const key = keyOfSlice.get(variable) ?? name;
    state.write('redux', key, where(call), {
      fields: keysOf(prop(options, 'initialState'), objects),
    });
  }
  // Selectors: `useSelector((s) => s.cart.items)`, `(state: RootState) => state.cart.items`.
  const visit = (node: ts.Node): void => {
    if (
      ts.isArrowFunction(node) ||
      ts.isFunctionExpression(node) ||
      ts.isFunctionDeclaration(node)
    ) {
      const param = node.parameters[0];
      const call = node.parent;
      const isSelector =
        (ts.isCallExpression(call) &&
          call.arguments[0] === node &&
          SELECTOR_HOOK.test(calleeName(call) ?? '')) ||
        /^RootState$|AppState$/.test(param?.type?.getText(sf) ?? '');
      if (isSelector && param !== undefined) {
        for (const [key, fields] of readsUnder(param.name, node)) {
          state.use('redux', key, where(node), { fieldsRead: fields });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

// ---------------------------------------------------------------- NgRx

function readNgrx(sf: ts.SourceFile, state: BrowserStateCollector, where: Where): void {
  const objects = constObjects(sf);
  // `const cartReducer = createReducer(initialState, …)`: the reducer's initial state.
  const reducers = new Map<string, string[]>();
  for (const call of calls(sf, ['createReducer'])) {
    const holder = call.parent;
    if (ts.isVariableDeclaration(holder) && ts.isIdentifier(holder.name))
      reducers.set(holder.name.text, keysOf(call.arguments[0], objects));
  }
  const fieldsOf = (reducer: ts.Expression | undefined): string[] => {
    if (reducer === undefined) return [];
    if (ts.isCallExpression(reducer) && calleeName(reducer) === 'createReducer')
      return keysOf(reducer.arguments[0], objects);
    return reducers.get(rootName(reducer) ?? '') ?? [];
  };
  for (const call of calls(sf, ['createFeature'])) {
    const options = objectOf(call.arguments[0]);
    const name = literal(prop(options, 'name'));
    if (name !== undefined)
      state.write('ngrx', name, where(call), { fields: fieldsOf(prop(options, 'reducer')) });
  }
  for (const call of calls(sf, ['forFeature', 'provideState'])) {
    const name = literal(call.arguments[0]);
    if (name !== undefined)
      state.write('ngrx', name, where(call), { fields: fieldsOf(call.arguments[1]) });
  }
  for (const call of calls(sf, ['forRoot', 'provideStore'])) {
    for (const p of objectOf(call.arguments[0])?.properties ?? []) {
      const key = p.name === undefined ? undefined : keyName(p.name);
      const value = ts.isPropertyAssignment(p) ? p.initializer : undefined;
      if (key !== undefined) state.write('ngrx', key, where(p), { fields: fieldsOf(value) });
    }
  }

  // `const selectCart = createFeatureSelector('cart')`, and projectors over it.
  const features = new Map<string, string>();
  for (const call of calls(sf, ['createFeatureSelector'])) {
    const key = literal(call.arguments[0]);
    if (key === undefined) continue;
    state.use('ngrx', key, where(call));
    const holder = call.parent;
    if (ts.isVariableDeclaration(holder) && ts.isIdentifier(holder.name))
      features.set(holder.name.text, key);
  }
  for (const call of calls(sf, ['createSelector'])) {
    const projector = call.arguments.at(-1);
    if (
      projector === undefined ||
      !(ts.isArrowFunction(projector) || ts.isFunctionExpression(projector))
    )
      continue;
    call.arguments.slice(0, -1).forEach((input, i) => {
      const key = ts.isIdentifier(input) ? features.get(input.text) : undefined;
      const param = projector.parameters[i];
      if (key === undefined || param === undefined) return;
      const fields = topReads(param.name, projector);
      if (fields.length > 0) state.use('ngrx', key, where(projector), { fieldsRead: fields });
    });
  }
  // `store.select((state) => state.cart.items)` and `store.select('cart', 'items')`.
  for (const call of calls(sf, ['select'])) {
    const [first, second] = call.arguments;
    const key = literal(first);
    if (key !== undefined) {
      const field = literal(second);
      state.use('ngrx', key, where(call), field === undefined ? {} : { fieldsRead: [field] });
    } else if (
      first !== undefined &&
      (ts.isArrowFunction(first) || ts.isFunctionExpression(first))
    ) {
      const param = first.parameters[0];
      if (param !== undefined)
        for (const [k, fields] of readsUnder(param.name, first))
          state.use('ngrx', k, where(call), { fieldsRead: fields });
    }
  }
}

// ---------------------------------------------------------------- Zustand and Pinia

function readHookStores(sf: ts.SourceFile, state: BrowserStateCollector, where: Where): void {
  const objects = constObjects(sf);
  for (const statement of sf.statements) {
    if (!ts.isVariableStatement(statement) || !isExported(statement)) continue;
    for (const d of statement.declarationList.declarations) {
      if (!ts.isIdentifier(d.name) || d.initializer === undefined) continue;
      const fields = storeFields(d.initializer, objects);
      if (fields !== undefined) state.write('store', d.name.text, where(d), { fields });
    }
  }
}

/** The fields of a Zustand `create(…)` / `createStore(…)` or a Pinia `defineStore(…)`, if this is one. */
function storeFields(
  init: ts.Expression,
  objects: ReadonlyMap<string, ts.ObjectLiteralExpression>,
): string[] | undefined {
  // `create<T>()(…)` is a call of a call; its name is the inner one's.
  if (!ts.isCallExpression(init)) return undefined;
  const call = init;
  const name = calleeName(call);
  if (name === 'create' || name === 'createStore') {
    // The state is what the innermost function returns: `create(persist((set) => ({ … }), …))`.
    return returnedKeys(call.arguments[0], objects, 3) ?? [];
  }
  if (name === 'defineStore') {
    const [first, second] = call.arguments;
    const options = objectOf(second) ?? objectOf(first);
    const setup = second !== undefined && isFunction(second) ? second : undefined;
    if (setup !== undefined) return returnedKeys(setup, objects, 0) ?? [];
    if (options === undefined) return [];
    return [
      ...(returnedKeys(prop(options, 'state'), objects, 0) ?? []),
      ...keysOf(prop(options, 'getters'), objects),
      ...keysOf(prop(options, 'actions'), objects),
    ];
  }
  return undefined;
}

/** The keys of the object a function returns, looking through up to `depth` wrapping calls. */
function returnedKeys(
  node: ts.Expression | undefined,
  objects: ReadonlyMap<string, ts.ObjectLiteralExpression>,
  depth: number,
): string[] | undefined {
  if (node === undefined) return undefined;
  if (ts.isCallExpression(node))
    return depth > 0 ? returnedKeys(node.arguments[0], objects, depth - 1) : undefined;
  if (!isFunction(node)) return undefined;
  if (!ts.isBlock(node.body)) return keysOf(node.body, objects);
  const ret = [...node.body.statements].reverse().find(ts.isReturnStatement);
  return ret?.expression === undefined ? undefined : keysOf(ret.expression, objects);
}

/** Uses of a `use…Store` hook imported from another package. */
function readStoreHookUses(sf: ts.SourceFile, state: BrowserStateCollector, where: Where): void {
  const hooks = new Map<string, string>();
  for (const b of collectImports(sf).bindings)
    if (
      !b.specifier.startsWith('.') &&
      !b.namespace &&
      STORE_HOOK.test(b.name === 'default' ? b.local : b.name)
    )
      hooks.set(b.local, b.name === 'default' ? b.local : b.name);
  if (hooks.size === 0) return;

  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      hooks.has(node.expression.text)
    ) {
      const hook = hooks.get(node.expression.text) ?? '';
      state.use('store', hook, where(node), { fieldsRead: readsOfStoreCall(node) });
    }
    // `useCartStore.getState().items`
    if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === 'getState' &&
      ts.isIdentifier(node.expression) &&
      hooks.has(node.expression.text) &&
      ts.isCallExpression(node.parent)
    ) {
      const hook = hooks.get(node.expression.text) ?? '';
      state.use('store', hook, where(node), { fieldsRead: readsOfValue(node.parent) });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

/** What the code reads of the store a hook call gives: through a selector, the result, or `storeToRefs`. */
function readsOfStoreCall(call: ts.CallExpression): string[] {
  const selector = call.arguments.map(findFunction).find((f) => f !== undefined);
  if (selector !== undefined) {
    const param = selector.parameters[0];
    return param === undefined ? [] : topReads(param.name, selector);
  }
  return readsOfValue(call);
}

/** The top-level fields read of the value an expression gives: `x.a`, `const { a } = x`, `const v = x; v.a`. */
function readsOfValue(expr: ts.Expression): string[] {
  let top: ts.Node = expr;
  while (ts.isParenthesizedExpression(top.parent) || ts.isAwaitExpression(top.parent))
    top = top.parent;
  const parent = top.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.expression === top) return [parent.name.text];
  // `storeToRefs(useCartStore())`
  if (ts.isCallExpression(parent) && calleeName(parent) === 'storeToRefs')
    return readsOfValue(parent);
  if (ts.isVariableDeclaration(parent) && parent.initializer === top) {
    const scope = enclosingScope(parent);
    const fields = topReads(parent.name, scope);
    // `const { items } = storeToRefs(cart)` reads the store too.
    if (ts.isIdentifier(parent.name)) {
      const name = parent.name.text;
      const visit = (n: ts.Node): void => {
        if (
          ts.isCallExpression(n) &&
          calleeName(n) === 'storeToRefs' &&
          n.arguments[0] !== undefined &&
          ts.isIdentifier(n.arguments[0]) &&
          n.arguments[0].text === name
        )
          fields.push(...readsOfValue(n));
        ts.forEachChild(n, visit);
      };
      visit(scope);
    }
    return [...new Set(fields)].sort();
  }
  return [];
}

// ---------------------------------------------------------------- shared helpers

/** The top-level fields read of a name (or a destructuring pattern) inside `scope`. */
function topReads(name: ts.BindingName, scope: ts.Node): string[] {
  if (ts.isObjectBindingPattern(name))
    return name.elements.flatMap((e) => {
      const key = e.propertyName ?? e.name;
      return ts.isIdentifier(key) || ts.isStringLiteralLike(key) ? [key.text] : [];
    });
  if (!ts.isIdentifier(name)) return [];
  const found = new Set<string>();
  const visit = (n: ts.Node): void => {
    if (
      ts.isPropertyAccessExpression(n) &&
      ts.isIdentifier(n.expression) &&
      n.expression.text === name.text
    )
      found.add(n.name.text);
    ts.forEachChild(n, visit);
  };
  visit(scope);
  return [...found].sort();
}

/** Per state key, the fields read under it: `s.cart.items` and `({ cart }) => cart.items` read `items` of `cart`. */
function readsUnder(name: ts.BindingName, scope: ts.Node): Map<string, string[]> {
  const out = new Map<string, Set<string>>();
  const add = (key: string, field?: string) => {
    const set = out.get(key) ?? new Set<string>();
    if (field !== undefined) set.add(field);
    out.set(key, set);
  };
  if (ts.isObjectBindingPattern(name)) {
    for (const e of name.elements) {
      const key = e.propertyName ?? e.name;
      if (!ts.isIdentifier(key) || !ts.isIdentifier(e.name)) continue;
      add(key.text);
      for (const f of topReads(e.name, scope)) add(key.text, f);
    }
  } else if (ts.isIdentifier(name)) {
    const visit = (n: ts.Node): void => {
      if (
        ts.isPropertyAccessExpression(n) &&
        ts.isIdentifier(n.expression) &&
        n.expression.text === name.text
      ) {
        add(n.name.text);
        const outer = n.parent;
        if (ts.isPropertyAccessExpression(outer) && outer.expression === n)
          add(n.name.text, outer.name.text);
      }
      ts.forEachChild(n, visit);
    };
    visit(scope);
  }
  return new Map([...out].map(([k, v]) => [k, [...v].sort()]));
}

function enclosingScope(node: ts.Node): ts.Node {
  let n: ts.Node = node;
  while (!ts.isSourceFile(n) && !ts.isBlock(n)) n = n.parent;
  return n;
}

function findFunction(node: ts.Node): ts.ArrowFunction | ts.FunctionExpression | undefined {
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return node;
  return ts.forEachChild(node, findFunction);
}

const isFunction = (n: ts.Node): n is ts.ArrowFunction | ts.FunctionExpression =>
  ts.isArrowFunction(n) || ts.isFunctionExpression(n);

const isExported = (s: ts.VariableStatement) =>
  ts.getModifiers(s)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) === true;

function calls(sf: ts.SourceFile, names: readonly string[]): ts.CallExpression[] {
  const out: ts.CallExpression[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && names.includes(calleeName(n) ?? '')) out.push(n);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

function calleeName(call: ts.CallExpression): string | undefined {
  let e: ts.Expression = call.expression;
  // `create<T>()(…)`: the name of the inner call.
  if (ts.isCallExpression(e)) return calleeName(e);
  if (ts.isPropertyAccessExpression(e)) return e.name.text;
  while (ts.isParenthesizedExpression(e)) e = e.expression;
  return ts.isIdentifier(e) ? e.text : undefined;
}

function constObjects(sf: ts.SourceFile): Map<string, ts.ObjectLiteralExpression> {
  const out = new Map<string, ts.ObjectLiteralExpression>();
  const visit = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer !== undefined) {
      const o = objectOf(n.initializer);
      if (o !== undefined) out.set(n.name.text, o);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

function objectOf(node: ts.Node | undefined): ts.ObjectLiteralExpression | undefined {
  if (node === undefined) return undefined;
  let e: ts.Node = node;
  while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e))
    e = e.expression;
  return ts.isObjectLiteralExpression(e) ? e : undefined;
}

function keysOf(
  node: ts.Expression | undefined,
  objects: ReadonlyMap<string, ts.ObjectLiteralExpression>,
): string[] {
  if (node === undefined) return [];
  const obj = objectOf(node) ?? (ts.isIdentifier(node) ? objects.get(node.text) : undefined);
  if (obj === undefined) return [];
  return obj.properties.flatMap((p) => {
    if (ts.isSpreadAssignment(p)) return keysOf(p.expression, objects);
    const key = keyName(p.name);
    return key === undefined ? [] : [key];
  });
}

function keyName(name: ts.PropertyName): string | undefined {
  return ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : undefined;
}

function prop(obj: ts.ObjectLiteralExpression | undefined, key: string): ts.Expression | undefined {
  for (const p of obj?.properties ?? []) {
    if (p.name === undefined || keyName(p.name) !== key) continue;
    if (ts.isPropertyAssignment(p)) return p.initializer;
    if (ts.isShorthandPropertyAssignment(p)) return p.name;
  }
  return undefined;
}

function literal(node: ts.Expression | undefined): string | undefined {
  return node !== undefined && ts.isStringLiteralLike(node) ? node.text : undefined;
}

/** `cartSlice.reducer` → `cartSlice`, `cartReducer` → `cartReducer`. */
function rootName(node: ts.Expression): string | undefined {
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return rootName(node.expression);
  return undefined;
}
