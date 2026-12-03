import ts from 'typescript';
import type { Confidence } from '../../../../contracts/contract.js';
import { BrowserStateCollector, type BrowserFamily } from '../../../../contracts/browser-state.js';
import { defineExtractor, SDK_VERSION } from '../../../../contracts/sdk.js';
import { hasLiteral } from '../../../../contracts/url-template.js';
import { isJsFile } from '../../parse/parse.js';
import type { JsSession } from '../../session.js';
import { collectConstants, urlOf } from '../http-client/url.js';
import { DOM_EVENTS, STORAGE_METHODS, WINDOW_BUILTINS } from './builtins.js';
import { readStores, STORE_MODULES } from './stores.js';

const MAX_NODES_PER_FILE = 20_000;
const WINDOWS = new Set(['window', 'globalThis', 'self']);
const STORAGES = new Set(['localStorage', 'sessionStorage']);
const MESSAGE_KEYS = new Set(['type', 'action', 'kind', 'event']);
// Cheap check before a file is walked: it must mention one of the browser APIs read here.
const MENTIONS =
  /\b(?:window|globalThis|self|localStorage|sessionStorage|CustomEvent|BroadcastChannel|addEventListener|postMessage|dispatchEvent)\b/;

/**
 * `browser-shared-state`: how micro-frontends and scripts of one page share state: `window` globals
 * (`window.appState = …` and reads of `window.appState.user.name`), `localStorage` and `sessionStorage`
 * keys (`setItem`, `getItem`, `removeItem`, property access, and `storage` events that test `e.key`),
 * DOM events by name (`new CustomEvent('cart:updated', { detail })` and `addEventListener`, with the
 * `detail` fields a listener reads), `BroadcastChannel`s, and `postMessage` message types (`{ type:
 * 'ready' }` sent, and `e.data.type === 'ready'` or a `switch` on it received). What is written is
 * exposed as `browser-state` contracts `family:name` with the object fields it sets, what is read
 * is a use. Names that are not a literal or a constant are skipped.
 */
export const browserSharedState = defineExtractor<JsSession>({
  name: 'browser-shared-state',
  version: '1.1.0',
  sdkVersion: SDK_VERSION,
  supports: [
    { framework: 'browser-apis', range: '*', dialect: 'browser-apis' },
    { framework: 'state-stores', range: '*', dialect: 'stores' },
  ],
  detect: () => true,
  async extract(input, { session, signal }) {
    const state = new BrowserStateCollector('browser-apis');
    const stores = new BrowserStateCollector('stores');
    for (const file of [...input.files].filter(isJsFile).sort()) {
      if (signal.aborted) break;
      const parsed = await session.sources.get(file);
      if (parsed === undefined) continue;
      const sf = parsed.sourceFile;
      if (MENTIONS.test(sf.text)) readFile(sf, file, state);
      if (STORE_MODULES.test(sf.text) || /\buse[A-Z]\w*Store\b/.test(sf.text))
        readStores(sf, stores, (node) => ({
          path: file,
          line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
          snippet: node.getText(sf).split('\n')[0] ?? '',
        }));
    }
    const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
    return {
      exposes: [...state.exposes(), ...stores.exposes()].sort(byName),
      consumes: [...state.consumes(), ...stores.consumes()].sort((a, b) =>
        `${a.reference.specifier}:${a.reference.name}`.localeCompare(
          `${b.reference.specifier}:${b.reference.name}`,
        ),
      ),
      problems: [],
    };
  },
});

type Name = { name: string; confidence: Confidence } | undefined;

function readFile(sf: ts.SourceFile, file: string, state: BrowserStateCollector): void {
  const constants = collectConstants(sf);
  const where = (node: ts.Node) => ({
    path: file,
    line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
    snippet: node.getText(sf).split('\n')[0] ?? '',
  });
  const nameOf = (node: ts.Expression | undefined): Name => {
    if (node === undefined) return undefined;
    const t = urlOf(node, constants);
    return t === undefined || !(hasLiteral(t) || /^\{env:\w+\}$/.test(t.text))
      ? undefined
      : { name: t.text, confidence: t.anchored ? 'high' : 'possible' };
  };
  const write = (family: BrowserFamily, node: ts.Node, name: Name, fields: string[] = []) => {
    if (name !== undefined)
      state.write(family, name.name, where(node), { fields, confidence: name.confidence });
  };
  const use = (family: BrowserFamily, node: ts.Node, name: Name, fieldsRead: string[] = []) => {
    if (name !== undefined)
      state.use(family, name.name, where(node), { fieldsRead, confidence: name.confidence });
  };

  // Functions by name, so `addEventListener('message', onMessage)` can look inside `onMessage`.
  const functions = new Map<string, ts.Node>();
  const channels = new Map<string, Name>();
  const collect = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name !== undefined)
      functions.set(node.name.text, node);
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined
    ) {
      if (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
        functions.set(node.name.text, node.initializer);
      if (
        ts.isNewExpression(node.initializer) &&
        node.initializer.expression.getText(sf) === 'BroadcastChannel'
      )
        channels.set(node.name.text, nameOf(node.initializer.arguments?.[0]));
    }
    ts.forEachChild(node, collect);
  };
  collect(sf);

  const handlerOf = (arg: ts.Expression | undefined): ts.Node | undefined =>
    arg === undefined
      ? undefined
      : ts.isIdentifier(arg)
        ? functions.get(arg.text)
        : ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)
          ? arg
          : undefined;

  let seen = 0;
  const visit = (node: ts.Node): void => {
    if (++seen > MAX_NODES_PER_FILE) return;
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))
      readAccess(node, nameOf, write, use);
    else if (ts.isCallExpression(node)) readCall(node, sf, nameOf, write, use, channels, handlerOf);
    else if (ts.isNewExpression(node)) readNew(node, nameOf, write);
    else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(node.left) &&
      node.left.name.text === 'onmessage'
    ) {
      const receiver = node.left.expression;
      if (ts.isIdentifier(receiver) && channels.has(receiver.text))
        use('channel', node, channels.get(receiver.text));
      else readMessageHandler(handlerOf(node.right), use);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

const unwrap = (e: ts.Expression): ts.Expression =>
  ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e)
    ? unwrap(e.expression)
    : e;

function keysOf(node: ts.Expression | undefined, skip: ReadonlySet<string> = new Set()): string[] {
  if (node === undefined) return [];
  const n = unwrap(node);
  if (ts.isCallExpression(n) && n.expression.getText() === 'JSON.stringify')
    return keysOf(n.arguments[0], skip);
  if (!ts.isObjectLiteralExpression(n)) return [];
  return n.properties.flatMap((p) =>
    p.name !== undefined &&
    (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) &&
    !skip.has(p.name.text)
      ? [p.name.text]
      : [],
  );
}

const propOf = (obj: ts.Expression | undefined, key: string): ts.Expression | undefined => {
  if (obj === undefined || !ts.isObjectLiteralExpression(obj)) return undefined;
  for (const p of obj.properties)
    if (
      p.name !== undefined &&
      (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) &&
      p.name.text === key
    )
      return ts.isPropertyAssignment(p)
        ? p.initializer
        : ts.isShorthandPropertyAssignment(p)
          ? p.name
          : undefined;
  return undefined;
};

type Write = (family: BrowserFamily, node: ts.Node, name: Name, fields?: string[]) => void;
type Use = (family: BrowserFamily, node: ts.Node, name: Name, fieldsRead?: string[]) => void;
type NameOf = (node: ts.Expression | undefined) => Name;

const isAssignTarget = (node: ts.Node): ts.BinaryExpression | undefined => {
  const parent = node.parent;
  return ts.isBinaryExpression(parent) &&
    parent.left === node &&
    parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ? parent
    : undefined;
};

/** `window.name`, `window['name']`, `localStorage.key`, `localStorage['key']`. */
function readAccess(
  node: ts.PropertyAccessExpression | ts.ElementAccessExpression,
  nameOf: NameOf,
  write: Write,
  use: Use,
): void {
  // `(window as any).appState` is `window.appState`.
  const receiver = unwrap(node.expression);
  const member = ts.isPropertyAccessExpression(node)
    ? node.name.text
    : ts.isStringLiteralLike(node.argumentExpression)
      ? node.argumentExpression.text
      : undefined;
  if (member === undefined) return;
  const rootName = ts.isIdentifier(receiver)
    ? receiver.text
    : ts.isPropertyAccessExpression(receiver) &&
        ts.isIdentifier(receiver.expression) &&
        WINDOWS.has(receiver.expression.text)
      ? receiver.name.text
      : undefined;
  const assigned = isAssignTarget(node);

  // `localStorage.cart = '…'` and `window.localStorage.cart`.
  if (rootName !== undefined && STORAGES.has(rootName) && !STORAGE_METHODS.has(member)) {
    const family = rootName as BrowserFamily;
    if (assigned !== undefined)
      write(family, node, { name: member, confidence: 'high' }, keysOf(assigned.right));
    else use(family, node, { name: member, confidence: 'high' });
    return;
  }
  if (
    !ts.isIdentifier(receiver) ||
    !WINDOWS.has(receiver.text) ||
    WINDOW_BUILTINS.has(member) ||
    STORAGES.has(member)
  )
    return;
  // A call of a method on window itself is not a global.
  if (ts.isCallExpression(node.parent) && node.parent.expression === node) return;
  const name: Name = { name: member, confidence: 'high' };
  if (assigned !== undefined) {
    write('window', node, name, keysOf(assigned.right));
    return;
  }
  // `window.appState.user.name`: the path read under the global; an assignment into it is a write of that field.
  const path: string[] = [];
  let current: ts.Node = node;
  while (ts.isPropertyAccessExpression(current.parent) && current.parent.expression === current) {
    current = current.parent;
    if (ts.isPropertyAccessExpression(current)) path.push(current.name.text);
  }
  const top = isAssignTarget(current);
  if (top !== undefined && path.length > 0) {
    write('window', node, name, [path[0] ?? '']);
    return;
  }
  const called = ts.isCallExpression(current.parent) && current.parent.expression === current;
  const read = (called ? path.slice(0, -1) : path).map((_, i, all) =>
    all.slice(0, i + 1).join('.'),
  );
  use('window', node, name, read);
}

function readNew(node: ts.NewExpression, nameOf: NameOf, write: Write): void {
  const cls = node.expression.getText();
  const [a, b] = node.arguments ?? [];
  if (cls === 'CustomEvent') write('event', node, nameOf(a), keysOf(propOf(b, 'detail')));
  else if (cls === 'Event') {
    const n = nameOf(a);
    if (n !== undefined && !DOM_EVENTS.has(n.name)) write('event', node, n);
  }
}

function readCall(
  node: ts.CallExpression,
  sf: ts.SourceFile,
  nameOf: NameOf,
  write: Write,
  use: Use,
  channels: ReadonlyMap<string, Name>,
  handlerOf: (arg: ts.Expression | undefined) => ts.Node | undefined,
): void {
  if (!ts.isPropertyAccessExpression(node.expression)) return;
  const method = node.expression.name.text;
  const receiver = node.expression.expression;
  const [a, b] = node.arguments;
  const storage =
    ts.isIdentifier(receiver) && STORAGES.has(receiver.text)
      ? receiver.text
      : ts.isPropertyAccessExpression(receiver) &&
          ts.isIdentifier(receiver.expression) &&
          WINDOWS.has(receiver.expression.text) &&
          STORAGES.has(receiver.name.text)
        ? receiver.name.text
        : undefined;

  if (storage !== undefined) {
    if (method === 'setItem') write(storage as BrowserFamily, node, nameOf(a), keysOf(b));
    else if (method === 'getItem' || method === 'removeItem')
      use(storage as BrowserFamily, node, nameOf(a));
    return;
  }
  const channel = ts.isIdentifier(receiver) ? channels.get(receiver.text) : undefined;
  if (ts.isIdentifier(receiver) && channels.has(receiver.text)) {
    if (method === 'postMessage') write('channel', node, channel, keysOf(a));
    else if (
      method === 'addEventListener' &&
      a !== undefined &&
      ts.isStringLiteralLike(a) &&
      a.text === 'message'
    )
      use('channel', node, channel);
    return;
  }
  if (method === 'postMessage') {
    // `target.postMessage({ type: 'ready', … }, origin)`: the type names the message. A worker is not shared state.
    if (/worker/i.test(receiver.getText(sf))) return;
    const type = [...MESSAGE_KEYS].map((k) => propOf(a, k)).find((v) => v !== undefined);
    const n = nameOf(type);
    const typeKey = [...MESSAGE_KEYS].find((k) => propOf(a, k) !== undefined);
    if (n !== undefined && typeKey !== undefined)
      write('message', node, n, keysOf(a, new Set([typeKey])));
    return;
  }
  if (method === 'addEventListener' && a !== undefined && ts.isStringLiteralLike(a)) {
    const handler = handlerOf(b);
    if (a.text === 'message') readMessageHandler(handler, use);
    else if (a.text === 'storage') readStorageHandler(handler, use);
    else if (!DOM_EVENTS.has(a.text))
      use(
        'event',
        node,
        { name: a.text, confidence: 'high' },
        handler === undefined ? [] : detailReads(handler),
      );
  }
}

/** The fields of `event.detail` a listener reads: `e.detail.id`, `const { id } = e.detail`. */
function detailReads(handler: ts.Node): string[] {
  const fields = new Set<string>();
  const first =
    ts.isArrowFunction(handler) ||
    ts.isFunctionExpression(handler) ||
    ts.isFunctionDeclaration(handler)
      ? handler.parameters[0]
      : undefined;
  const event = first !== undefined && ts.isIdentifier(first.name) ? first.name.text : undefined;
  if (first !== undefined && ts.isObjectBindingPattern(first.name))
    for (const el of first.name.elements)
      if ((el.propertyName ?? el.name).getText() === 'detail' && ts.isObjectBindingPattern(el.name))
        for (const d of el.name.elements) fields.add((d.propertyName ?? d.name).getText());
  const visit = (node: ts.Node): void => {
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'detail' &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === event
    )
      fields.add(node.name.text);
    if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer !== undefined &&
      ts.isPropertyAccessExpression(node.initializer) &&
      node.initializer.name.text === 'detail'
    )
      for (const d of node.name.elements) fields.add((d.propertyName ?? d.name).getText());
    ts.forEachChild(node, visit);
  };
  visit(handler);
  return [...fields];
}

/** Message types a listener tests: `e.data.type === 'ready'` and `switch (e.data.type) { case 'ready': }`. */
function readMessageHandler(handler: ts.Node | undefined, use: Use): void {
  if (handler === undefined) return;
  const isTypeAccess = (e: ts.Expression): boolean =>
    ts.isPropertyAccessExpression(e) &&
    MESSAGE_KEYS.has(e.name.text) &&
    /\bdata\b|^data$/.test(e.expression.getText());
  const visit = (node: ts.Node): void => {
    if (
      ts.isBinaryExpression(node) &&
      [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken].includes(
        node.operatorToken.kind,
      )
    ) {
      const value = isTypeAccess(node.left)
        ? node.right
        : isTypeAccess(node.right)
          ? node.left
          : undefined;
      if (value !== undefined && ts.isStringLiteralLike(value))
        use('message', node, { name: value.text, confidence: 'high' });
    }
    if (ts.isSwitchStatement(node) && isTypeAccess(node.expression))
      for (const c of node.caseBlock.clauses)
        if (ts.isCaseClause(c) && ts.isStringLiteralLike(c.expression))
          use('message', c, { name: c.expression.text, confidence: 'high' });
    ts.forEachChild(node, visit);
  };
  visit(handler);
}

/** `e.key === 'cart'` in a `storage` listener: the key that another tab changed. */
function readStorageHandler(handler: ts.Node | undefined, use: Use): void {
  if (handler === undefined) return;
  const visit = (node: ts.Node): void => {
    if (
      ts.isBinaryExpression(node) &&
      [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken].includes(
        node.operatorToken.kind,
      )
    ) {
      const key =
        ts.isPropertyAccessExpression(node.left) && node.left.name.text === 'key'
          ? node.right
          : ts.isPropertyAccessExpression(node.right) && node.right.name.text === 'key'
            ? node.left
            : undefined;
      if (key !== undefined && ts.isStringLiteralLike(key))
        use('localStorage', node, { name: key.text, confidence: 'high' });
    }
    ts.forEachChild(node, visit);
  };
  visit(handler);
}
