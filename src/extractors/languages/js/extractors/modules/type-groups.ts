import ts from 'typescript';
import type { Symbols } from './symbols.js';

// Shared declarations may import each other; this stops a cycle.
export const MAX_FOLLOW = 5;

export interface TypeGroup {
  members: readonly ts.TypeElement[];
  /** The file the members are written in, for reading their text. */
  sf: ts.SourceFile;
}

/**
 * The member lists a type is made of: literals, intersections, and interfaces (with `extends`)
 * and aliases from this file or a file it imports. `complete` is false when a part is generic,
 * computed or not in the repo, so the list may be missing members.
 */
export function typeGroups(
  type: ts.TypeNode,
  sf: ts.SourceFile,
  symbols: Symbols,
  depth = 0,
): { groups: TypeGroup[]; complete: boolean } {
  if (ts.isParenthesizedTypeNode(type)) return typeGroups(type.type, sf, symbols, depth);
  if (ts.isTypeLiteralNode(type))
    return { groups: [{ members: type.members, sf }], complete: true };
  if (ts.isIntersectionTypeNode(type)) {
    const parts = type.types.map((t) => typeGroups(t, sf, symbols, depth));
    return {
      groups: parts.flatMap((p) => p.groups),
      complete: parts.every((p) => p.complete),
    };
  }
  if (ts.isTypeReferenceNode(type) && type.typeArguments === undefined)
    return namedTypeGroups(type.typeName.getText(sf), symbols, depth);
  return { groups: [], complete: false };
}

function namedTypeGroups(
  name: string,
  symbols: Symbols,
  depth: number,
): { groups: TypeGroup[]; complete: boolean } {
  const declared = depth < MAX_FOLLOW ? symbols.type(name) : undefined;
  if (declared === undefined) return { groups: [], complete: false };
  const { node, sf } = declared;
  if (ts.isTypeAliasDeclaration(node)) return typeGroups(node.type, sf, symbols, depth + 1);
  const own = { members: node.members, sf };
  const parents = (node.heritageClauses ?? [])
    .filter((h) => h.token === ts.SyntaxKind.ExtendsKeyword)
    .flatMap((h) => h.types)
    .map((t) =>
      ts.isIdentifier(t.expression) && t.typeArguments === undefined
        ? namedTypeGroups(t.expression.text, symbols, depth + 1)
        : { groups: [], complete: false },
    );
  return {
    groups: [own, ...parents.flatMap((p) => p.groups)],
    complete: parents.every((p) => p.complete),
  };
}
