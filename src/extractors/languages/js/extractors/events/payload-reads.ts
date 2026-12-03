import ts from 'typescript';
import { BodyReader, type Binding, type ReadSite } from '../shapes/reads.js';
import type { FunctionNode, World } from '../shapes/world.js';

/**
 * What the code that handles a message reads from it, as paths (`lines[].sku`), followed through
 * the same reader the HTTP rules use. Where its body is decoded depends on the library:
 * - `json`: the text or buffer is parsed in the handler, and what the parse is kept in is the
 *   payload: `JSON.parse(message.value.toString())` (kafkajs, amqplib, Redis, SQS), NATS's
 *   `msg.json()` and `jc.decode(msg.data)` with `jc` a `JSONCodec()`;
 * - `job`: BullMQ gives a job whose `data` is the payload.
 */
export type Decoding = 'json' | 'job';

/**
 * Where the message is, in the code that handles it: the handler's parameter at an index, names
 * the code binds it to (the variable of `for await (const m of sub)`), or any expression ending
 * in a property (`.Body` of an SQS message, whose list comes back from a receive).
 */
export type MessageAt =
  | { kind: 'param'; at: number }
  | { kind: 'names'; names: string[] }
  | { kind: 'property'; name: string };

/** Code that handles a message: a function, or the function a loop over messages sits in. */
export interface HandlerCode {
  fn: ts.Node;
  file: string;
}

export function handlerOf(
  arg: ts.Expression | undefined,
  file: string,
  world: World,
): { fn: FunctionNode; file: string } | undefined {
  if (arg === undefined) return undefined;
  if (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) return { fn: arg, file };
  if (ts.isIdentifier(arg) || ts.isPropertyAccessExpression(arg)) {
    const found = world.functionFor(file, arg);
    if (found !== undefined) return { fn: found.fn, file: found.file };
  }
  return undefined;
}

/** The function a node is written in, or its file when it is at the top level. */
export function enclosing(node: ts.Node): ts.Node {
  let at: ts.Node = node.parent;
  while (!ts.isSourceFile(at)) {
    if (ts.isFunctionLike(at)) return at;
    at = at.parent;
  }
  return at;
}

/** The names a handler parameter stands for: itself, or each name a destructuring pattern binds. */
function namesOf(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) return [name.text];
  if (!ts.isObjectBindingPattern(name)) return [];
  return name.elements.flatMap((e) => namesOf(e.name));
}

const mentions = (node: ts.Node, names: ReadonlySet<string>): boolean => {
  let found = false;
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (ts.isIdentifier(n) && names.has(n.text)) found = true;
    else ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
};

const hasProperty = (node: ts.Node, name: string): boolean => {
  let found = false;
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (ts.isPropertyAccessExpression(n) && n.name.text === name) found = true;
    else ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
};

/** The names in a file that hold a NATS `JSONCodec()`, whose `decode` parses a message. */
function jsonCodecs(sf: ts.SourceFile): Set<string> {
  const out = new Set<string>();
  const visit = (n: ts.Node): void => {
    if (
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      n.initializer !== undefined &&
      ts.isCallExpression(n.initializer) &&
      n.initializer.expression.getText() === 'JSONCodec'
    )
      out.add(n.name.text);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

const bodyOf = (fn: ts.Node): ts.Node | undefined =>
  ts.isFunctionLike(fn) ? (fn as FunctionNode).body : fn;

/** The fields the code reads of the message, with where. */
export function payloadReads(
  handler: HandlerCode,
  message: MessageAt,
  decoding: Decoding,
  world: World,
): ReadSite[] {
  const body = bodyOf(handler.fn);
  if (body === undefined) return [];
  const param =
    message.kind === 'param' && ts.isFunctionLike(handler.fn)
      ? handler.fn.parameters[message.at]
      : undefined;
  if (message.kind === 'param' && param === undefined) return [];
  const reader = new BodyReader(world);
  const scope = new Map<string, Binding>();
  const { file } = handler;

  if (decoding === 'job') {
    // `job.data.x`, or `({ data }) => data.x`: everything under `data`, which is the payload.
    if (param === undefined) return [];
    reader.bind(param.name, '', scope, file);
    reader.runOver(body, file, scope, 0);
    return reader.sites.flatMap((s) => {
      const rest = s.path.startsWith('data.') ? s.path.slice('data.'.length) : undefined;
      return rest === undefined || rest === '' ? [] : [{ ...s, path: rest }];
    });
  }

  // The parse of the message, wherever its result is kept in the handler.
  const roots = new Set(
    param !== undefined ? namesOf(param.name) : message.kind === 'names' ? message.names : [],
  );
  const isMessage = (n: ts.Node): boolean =>
    message.kind === 'property' ? hasProperty(n, message.name) : mentions(n, roots);
  const codecs = jsonCodecs(handler.fn.getSourceFile());
  const isParse = (n: ts.Node): boolean => {
    if (!ts.isCallExpression(n)) return false;
    const callee = n.expression;
    const [first] = n.arguments;
    if (callee.getText() === 'JSON.parse') return first !== undefined && isMessage(first);
    if (!ts.isPropertyAccessExpression(callee)) return false;
    // NATS: `msg.json()`, and `jc.decode(msg.data)` with a JSON codec.
    if (callee.name.text === 'json' && n.arguments.length === 0)
      return isMessage(callee.expression);
    return (
      callee.name.text === 'decode' &&
      ts.isIdentifier(callee.expression) &&
      codecs.has(callee.expression.text) &&
      first !== undefined &&
      isMessage(first)
    );
  };
  const parses: ts.CallExpression[] = [];
  const find = (n: ts.Node): void => {
    if (isParse(n)) parses.push(n as ts.CallExpression);
    ts.forEachChild(n, find);
  };
  find(body);
  for (const parse of parses) {
    let top: ts.Node = parse;
    while (
      ts.isAwaitExpression(top.parent) ||
      ts.isParenthesizedExpression(top.parent) ||
      ts.isAsExpression(top.parent) ||
      ts.isNonNullExpression(top.parent)
    )
      top = top.parent;
    const holder = top.parent;
    if (ts.isVariableDeclaration(holder) && holder.initializer === top)
      reader.bind(holder.name, '', scope, file);
  }
  if (scope.size === 0) return [];
  reader.runOver(body, file, scope, 0);
  return reader.sites;
}

/** Per file, per path, the lines where it is read, as `readsFields` carries them. */
export function linesByFile(sites: readonly ReadSite[]): Map<string, Record<string, number[]>> {
  const out = new Map<string, Map<string, Set<number>>>();
  for (const s of sites) {
    const paths = out.get(s.file) ?? new Map<string, Set<number>>();
    paths.set(s.path, (paths.get(s.path) ?? new Set<number>()).add(s.line));
    out.set(s.file, paths);
  }
  return new Map(
    [...out].map(([file, paths]) => [
      file,
      Object.fromEntries(
        [...paths]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([path, lines]) => [path, [...lines].sort((x, y) => x - y)]),
      ),
    ]),
  );
}
