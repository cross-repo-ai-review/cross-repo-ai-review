import ts from 'typescript';
import { literal, opaque, type StaticValue } from './values.js';

/** Applies a binary operator to two values already evaluated (not `&&`, `||` or `??`). */
export function applyOperator(
  op: ts.SyntaxKind,
  left: StaticValue,
  right: StaticValue,
  line: number,
): StaticValue {
  if (left.type !== 'literal' || right.type !== 'literal') {
    if (op === ts.SyntaxKind.PlusToken && left.type === 'path' && right.type === 'literal') {
      return literal(left.path + String(right.value));
    }
    return opaque('operation on a runtime value', line);
  }
  const [a, b] = [left.value, right.value];
  switch (op) {
    case ts.SyntaxKind.EqualsEqualsEqualsToken:
      return literal(a === b);
    case ts.SyntaxKind.ExclamationEqualsEqualsToken:
      return literal(a !== b);
    // Loose equality on purpose: it mirrors the operator written in the config.
    case ts.SyntaxKind.EqualsEqualsToken:
      return literal(a == b);
    case ts.SyntaxKind.ExclamationEqualsToken:
      return literal(a != b);
    case ts.SyntaxKind.PlusToken:
      return typeof a === 'number' && typeof b === 'number'
        ? literal(a + b)
        : literal(String(a) + String(b));
    default:
      return opaque(`unsupported operator ${ts.SyntaxKind[op]}`, line);
  }
}

/** A call kept as data: what it calls, where that came from, and its evaluated arguments. */
export function callValue(
  callee: string,
  importedFrom: string | undefined,
  isNew: boolean,
  args: StaticValue[],
  line: number,
): StaticValue {
  return {
    type: 'call',
    callee,
    ...(importedFrom === undefined ? {} : { importedFrom }),
    isNew,
    args,
    line,
  };
}
