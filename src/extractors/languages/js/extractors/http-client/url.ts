import ts from 'typescript';
import type { UrlTemplate } from '../../../../contracts/url-template.js';

/** Names bound to string-like constants in one file, so `${BASE}/x` can be read through them. */
export type Constants = ReadonlyMap<string, UrlTemplate>;

const ENV_PATTERN = /^(?:process\.env|import\.meta\.env)$/;

/** `const BASE = 'http://x'`, also built from other constants and env vars. First declaration wins. */
export function collectConstants(sf: ts.SourceFile): Constants {
  const found = new Map<string, UrlTemplate>();
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined &&
      !found.has(node.name.text)
    ) {
      const value = urlOf(node.initializer, found);
      if (value !== undefined && value.anchored) found.set(node.name.text, value);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/** Reads a URL expression: literals, templates, `+` chains, constants and env vars. */
export function urlOf(expr: ts.Expression, constants: Constants): UrlTemplate | undefined {
  const parts = partsOf(expr, constants);
  if (parts === undefined) return undefined;
  const text = parts.map((p) => p.text).join('');
  // A template starts with an empty head when its first piece is `${...}`.
  const first = parts.find((p) => p.text !== '');
  return { text, anchored: first !== undefined && first.anchored };
}

interface Part {
  text: string;
  anchored: boolean;
}

function partsOf(expr: ts.Expression, constants: Constants): Part[] | undefined {
  if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isNonNullExpression(expr))
    return partsOf(expr.expression, constants);
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr))
    return [{ text: expr.text, anchored: expr.text !== '' }];
  if (ts.isTemplateExpression(expr)) {
    const out: Part[] = [{ text: expr.head.text, anchored: expr.head.text !== '' }];
    for (const span of expr.templateSpans) {
      out.push(...(partsOf(span.expression, constants) ?? [placeholder(span.expression)]));
      out.push({ text: span.literal.text, anchored: false });
    }
    return out;
  }
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = partsOf(expr.left, constants) ?? [placeholder(expr.left)];
    const right = partsOf(expr.right, constants) ?? [placeholder(expr.right)];
    return [...left, ...right.map((p) => ({ ...p, anchored: false }))];
  }
  const env = envName(expr);
  if (env !== undefined) return [{ text: `{env:${env}}`, anchored: true }];
  if (ts.isIdentifier(expr)) {
    const known = constants.get(expr.text);
    return known === undefined ? undefined : [{ text: known.text, anchored: known.anchored }];
  }
  return undefined;
}

function placeholder(expr: ts.Expression): Part {
  const name = ts.isIdentifier(expr)
    ? expr.text
    : ts.isPropertyAccessExpression(expr)
      ? expr.name.text
      : '?';
  return { text: `{${name}}`, anchored: false };
}

/** `process.env.X`, `process.env['X']`, `import.meta.env.X`. */
export function envName(expr: ts.Expression): string | undefined {
  if (ts.isPropertyAccessExpression(expr) && ENV_PATTERN.test(expr.expression.getText()))
    return expr.name.text;
  if (
    ts.isElementAccessExpression(expr) &&
    ENV_PATTERN.test(expr.expression.getText()) &&
    ts.isStringLiteralLike(expr.argumentExpression)
  )
    return expr.argumentExpression.text;
  return undefined;
}
