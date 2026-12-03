import { constantOf, isPyNode, type PyNode, type PyValue } from '../../contracts/python-tree.js';

/** The value of a keyword argument of a call, if given. */
export function keyword(call: PyNode, name: string): PyValue | undefined {
  const keywords = Array.isArray(call['keywords']) ? call['keywords'] : [];
  const found = keywords.find((k) => isPyNode(k) && k['arg'] === name);
  return isPyNode(found) ? found['value'] : undefined;
}

/** The positional arguments of a call. */
export function positional(call: PyNode): PyValue[] {
  return Array.isArray(call['args']) ? call['args'] : [];
}

export function stringOf(node: PyValue | undefined): string | undefined {
  const value = constantOf(node);
  return typeof value === 'string' ? value : undefined;
}

export const isTrue = (node: PyValue | undefined): boolean => constantOf(node) === true;
export const isFalse = (node: PyValue | undefined): boolean => constantOf(node) === false;

/** `Name` or the last name of a dotted `a.b.c`, for `sa.Integer` and `Integer` alike. */
export function lastName(node: PyValue | undefined): string | undefined {
  if (!isPyNode(node)) return undefined;
  if (node._ === 'Name') return typeof node['id'] === 'string' ? node['id'] : undefined;
  if (node._ === 'Attribute') return typeof node['attr'] === 'string' ? node['attr'] : undefined;
  if (node._ === 'Call') return lastName(node['func']);
  return undefined;
}
