/**
 * The syntax tree the Python sidecar sends (see `toolchains/python/parse_server.py`), which is the
 * agreement between that toolchain and the Python pack: plain JSON, one object per `ast`
 * node. A node is `{ _: 'FunctionDef', <fields>, line, col, endLine, endCol }`. Values that JSON
 * cannot hold are tagged objects: `{ _: 'int', value: '…' }` for an integer past 2^53,
 * `{ _: 'float', value: 'inf' }`, `{ _: 'bytes', value }` (Latin-1, one character per byte),
 * `{ _: 'complex', real, imag }` and `{ _: 'Ellipsis' }`. Columns are UTF-8 byte offsets, as `ast`
 * gives them, so use `line` when a position is shown.
 */
export type PyValue = string | number | boolean | null | PyNode | PyValue[];

export interface PyNode {
  /** The `ast` class name: `Module`, `FunctionDef`, `Name`, `Constant`, and so on. */
  _: string;
  line?: number;
  col?: number;
  endLine?: number;
  endCol?: number;
  [field: string]: PyValue | undefined;
}

export const isPyNode = (value: unknown): value is PyNode =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  typeof (value as { _?: unknown })._ === 'string';

const POSITION = new Set(['_', 'line', 'col', 'endLine', 'endCol']);

/** The child nodes of a node, in the order of its fields (which is source order). */
export function* childrenOf(node: PyNode): Generator<PyNode> {
  for (const [field, value] of Object.entries(node)) {
    if (POSITION.has(field)) continue;
    if (isPyNode(value)) yield value;
    else if (Array.isArray(value)) for (const item of value) if (isPyNode(item)) yield item;
  }
}

/**
 * Every node under `root`, itself first, parents before children. It keeps its own stack, so a deep
 * tree cannot overflow the call stack, and `visit` returning `false` skips that node's children.
 */
export function walk(root: PyNode, visit: (node: PyNode) => unknown): void {
  const stack: PyNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop() as PyNode;
    if (visit(node) === false) continue;
    const kids = [...childrenOf(node)];
    for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i] as PyNode);
  }
}

/** Every node of the given `ast` class names, in source order. */
export function nodesOfType(root: PyNode, ...types: string[]): PyNode[] {
  const wanted = new Set(types);
  const found: PyNode[] = [];
  walk(root, (node) => {
    if (wanted.has(node._)) found.push(node);
  });
  return found;
}

/** `a.b.c` for a `Name` or a chain of `Attribute`s over a `Name`, otherwise `undefined`. */
export function dottedName(node: PyValue | undefined): string | undefined {
  if (!isPyNode(node)) return undefined;
  if (node._ === 'Name') return typeof node['id'] === 'string' ? node['id'] : undefined;
  if (node._ === 'Attribute') {
    const base = dottedName(node['value']);
    return base === undefined || typeof node['attr'] !== 'string'
      ? undefined
      : `${base}.${node['attr']}`;
  }
  return undefined;
}

/** The value of a literal: a string, number, boolean or `null`, from a `Constant` node. */
export function constantOf(
  node: PyValue | undefined,
): string | number | boolean | null | undefined {
  if (!isPyNode(node) || node._ !== 'Constant') return undefined;
  const value = node['value'];
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  )
    return value;
  return undefined;
}
