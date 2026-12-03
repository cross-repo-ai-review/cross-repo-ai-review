import ts from 'typescript';

/** A JSON object; signatures must stay JSON so they can be hashed and stored. */
export type Signature = { [key: string]: SignatureValue };
type SignatureValue = string | number | boolean | Signature | SignatureValue[];

// Long type texts add little for comparison and bloat stored contracts.
const MAX_TEXT = 300;

function text(node: ts.Node | undefined, sf: ts.SourceFile): string | undefined {
  if (node === undefined) return undefined;
  const raw = node.getText(sf).replace(/\s+/g, ' ').trim();
  return raw.length > MAX_TEXT ? `${raw.slice(0, MAX_TEXT)}…` : raw;
}

/** Drops `undefined` and `false` flags so signatures stay small and JSON-valid. */
function compact(entries: Record<string, SignatureValue | undefined>): Signature {
  const out: Signature = {};
  for (const [key, value] of Object.entries(entries)) {
    if (value !== undefined && value !== false) out[key] = value;
  }
  return out;
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return (
    ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some((m) => m.kind === kind) ?? false)
  );
}

export function parameters(
  params: ts.NodeArray<ts.ParameterDeclaration>,
  sf: ts.SourceFile,
): Signature[] {
  return params.map((p) =>
    compact({
      name: ts.isIdentifier(p.name) ? p.name.text : (text(p.name, sf) ?? '?'),
      // Destructured fields are what callers must pass, e.g. a component's props.
      fields: ts.isObjectBindingPattern(p.name)
        ? p.name.elements
            .filter((e) => e.dotDotDotToken === undefined)
            .map((e) => (e.propertyName ?? e.name).getText(sf))
        : undefined,
      // `...rest` in a destructured parameter accepts any further fields.
      acceptsMoreFields:
        ts.isObjectBindingPattern(p.name) &&
        p.name.elements.some((e) => e.dotDotDotToken !== undefined),
      optional: p.questionToken !== undefined || p.initializer !== undefined,
      rest: p.dotDotDotToken !== undefined,
      default: text(p.initializer, sf),
      type: text(p.type, sf),
    }),
  );
}

export function functionSignature(node: ts.SignatureDeclarationBase, sf: ts.SourceFile): Signature {
  return compact({
    params: parameters(node.parameters, sf),
    returns: text(node.type, sf),
    async: hasModifier(node, ts.SyntaxKind.AsyncKeyword),
    generator:
      (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) &&
      node.asteriskToken !== undefined,
    typeParameters: node.typeParameters?.length,
  });
}

/** Public members only: private, protected and `#private` members are not a contract. */
export function classSignature(node: ts.ClassLikeDeclaration, sf: ts.SourceFile): Signature {
  const members: Signature[] = [];
  let ctor: Signature[] | undefined;
  for (const member of node.members) {
    if (ts.isConstructorDeclaration(member)) {
      ctor = parameters(member.parameters, sf);
      continue;
    }
    const name = member.name;
    if (name === undefined || ts.isPrivateIdentifier(name)) continue;
    if (
      hasModifier(member, ts.SyntaxKind.PrivateKeyword) ||
      hasModifier(member, ts.SyntaxKind.ProtectedKeyword)
    )
      continue;
    const kind = ts.isMethodDeclaration(member)
      ? 'method'
      : ts.isGetAccessor(member)
        ? 'getter'
        : ts.isSetAccessor(member)
          ? 'setter'
          : 'property';
    members.push(
      compact({
        name: name.getText(sf),
        kind,
        static: hasModifier(member, ts.SyntaxKind.StaticKeyword),
        optional: 'questionToken' in member && member.questionToken !== undefined,
        params: ts.isMethodDeclaration(member) ? parameters(member.parameters, sf) : undefined,
      }),
    );
  }
  return compact({
    constructor: ctor,
    members,
    extends: text(
      node.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword),
      sf,
    ),
  });
}

export function interfaceSignature(
  node: ts.InterfaceDeclaration | ts.TypeLiteralNode,
  sf: ts.SourceFile,
): Signature {
  return compact({
    members: node.members.map((m) =>
      compact({
        name:
          m.name?.getText(sf) ??
          (ts.isIndexSignatureDeclaration(m)
            ? '[index]'
            : ts.isCallSignatureDeclaration(m)
              ? '()'
              : '?'),
        optional: m.questionToken !== undefined,
        type: ts.isPropertySignature(m) ? text(m.type, sf) : text(m, sf)?.replace(/[;,]\s*$/, ''),
      }),
    ),
  });
}

export function typeAliasSignature(node: ts.TypeAliasDeclaration, sf: ts.SourceFile): Signature {
  return ts.isTypeLiteralNode(node.type)
    ? interfaceSignature(node.type, sf)
    : compact({ type: text(node.type, sf), typeParameters: node.typeParameters?.length });
}

export function enumSignature(node: ts.EnumDeclaration, sf: ts.SourceFile): Signature {
  return { members: node.members.map((m) => m.name.getText(sf)) };
}

export function valueSignature(type: ts.TypeNode | undefined, sf: ts.SourceFile): Signature {
  return compact({ type: text(type, sf) });
}
