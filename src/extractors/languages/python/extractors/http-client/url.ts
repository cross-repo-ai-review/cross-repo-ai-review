import {
  constantOf,
  isPyNode,
  nodesOfType,
  type PyNode,
  type PyValue,
} from '../../../../contracts/python-tree.js';
import type { UrlTemplate } from '../../../../contracts/url-template.js';
import { qualified, type PyImport } from '../../imports.js';

export type Constants = ReadonlyMap<string, UrlTemplate>;

interface Part {
  text: string;
  anchored: boolean;
}

/** `BASE = "http://x"` and `BASE = os.environ["X"]` at any level of a file. First declaration wins. */
export function collectConstants(
  module: PyNode,
  imports: ReadonlyMap<string, PyImport>,
): Constants {
  const found = new Map<string, UrlTemplate>();
  for (const assign of nodesOfType(module, 'Assign', 'AnnAssign')) {
    const targets = assign._ === 'Assign' ? assign['targets'] : [assign['target']];
    const target = Array.isArray(targets) ? targets[0] : undefined;
    const value = assign['value'];
    if (
      !isPyNode(target) ||
      target._ !== 'Name' ||
      typeof target['id'] !== 'string' ||
      !isPyNode(value)
    )
      continue;
    if (found.has(target['id'])) continue;
    const url = urlOf(value, found, imports);
    if (url !== undefined && url.anchored) found.set(target['id'], url);
  }
  return found;
}

/** Reads a URL expression: strings, f-strings, `+` chains, constants and environment lookups. */
export function urlOf(
  node: PyValue | undefined,
  constants: Constants,
  imports: ReadonlyMap<string, PyImport>,
): UrlTemplate | undefined {
  const parts = partsOf(node, constants, imports);
  if (parts === undefined) return undefined;
  const first = parts.find((p) => p.text !== '');
  return { text: parts.map((p) => p.text).join(''), anchored: first?.anchored === true };
}

function partsOf(
  node: PyValue | undefined,
  constants: Constants,
  imports: ReadonlyMap<string, PyImport>,
): Part[] | undefined {
  if (!isPyNode(node)) return undefined;
  const text = constantOf(node);
  if (typeof text === 'string') return [{ text, anchored: text !== '' }];
  const env = envName(node, imports);
  if (env !== undefined) return [{ text: `{env:${env}}`, anchored: true }];
  if (node._ === 'Name' && typeof node['id'] === 'string') {
    const known = constants.get(node['id']);
    return known === undefined ? undefined : [{ text: known.text, anchored: known.anchored }];
  }
  if (node._ === 'JoinedStr' && Array.isArray(node['values'])) {
    return node['values'].flatMap((v): Part[] => {
      if (!isPyNode(v)) return [];
      const literal = constantOf(v);
      if (typeof literal === 'string') return [{ text: literal, anchored: false }];
      const inner = v['value'];
      return partsOf(inner, constants, imports)?.map((p) => ({ ...p })) ?? [placeholder(inner)];
    });
  }
  if (node._ === 'BinOp' && isPyNode(node['op']) && node['op']._ === 'Add') {
    const left = partsOf(node['left'], constants, imports) ?? [placeholder(node['left'])];
    const right = partsOf(node['right'], constants, imports) ?? [placeholder(node['right'])];
    return [...left, ...right.map((p) => ({ ...p, anchored: false }))];
  }
  return undefined;
}

// An f-string's first piece is the only one that can anchor it.
function placeholder(node: PyValue | undefined): Part {
  // `str(order_id)` and `int(n)` stand for the value they convert.
  if (
    isPyNode(node) &&
    node._ === 'Call' &&
    Array.isArray(node['args']) &&
    node['args'].length === 1 &&
    isPyNode(node['func']) &&
    typeof node['func']['id'] === 'string' &&
    ['str', 'int'].includes(node['func']['id'])
  )
    return placeholder(node['args'][0]);
  const name = isPyNode(node) ? (nameOf(node) ?? '?') : '?';
  return { text: `{${name}}`, anchored: false };
}

/** `os.environ["X"]`, `os.environ.get("X", …)`, `os.getenv("X", …)`. */
function envName(node: PyNode, imports: ReadonlyMap<string, PyImport>): string | undefined {
  if (node._ === 'Subscript') {
    return qualified(node['value'], imports) === 'os.environ'
      ? literalArg(node['slice'])
      : undefined;
  }
  if (node._ !== 'Call') return undefined;
  const callee = qualified(node['func'], imports);
  if (callee !== 'os.getenv' && callee !== 'os.environ.get') return undefined;
  return Array.isArray(node['args']) ? literalArg(node['args'][0]) : undefined;
}

function literalArg(node: PyValue | undefined): string | undefined {
  const value = constantOf(node);
  return typeof value === 'string' ? value : undefined;
}

/** The variable or attribute name a value is read from, for a placeholder. */
function nameOf(node: PyNode): string | undefined {
  const name = node._ === 'Name' ? node['id'] : node._ === 'Attribute' ? node['attr'] : undefined;
  return typeof name === 'string' ? name : undefined;
}
