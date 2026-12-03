import ts from 'typescript';
import type { ConsumedContract } from '../../../../contracts/contract.js';
import { defineExtractor, SDK_VERSION } from '../../../../contracts/sdk.js';
import type { UsageDetails } from '../../../../contracts/usage-details.js';
import { isJsFile } from '../../parse/parse.js';
import type { JsSession } from '../../session.js';

const MAX_USAGES_PER_VARIABLE = 50;
const ENV_OBJECTS = new Set(['process.env', 'import.meta.env']);

/**
 * `env-config`, consumer side for JavaScript and TypeScript: the environment variables the code
 * reads, `process.env.X`, `process.env['X']`, `import.meta.env.X` and `const { X } = process.env`,
 * as `env-var` uses. `required` is false when a fallback is written next to the read
 * (`?? 'x'`, `|| 'x'`, a destructuring default). Writes are not reads and are skipped.
 */
export const jsEnvConfig = defineExtractor<JsSession>({
  name: 'env-config',
  version: '1.0.0',
  sdkVersion: SDK_VERSION,
  supports: [{ framework: 'js-env', range: '*', dialect: 'js-env' }],
  detect: () => true,
  async extract(input, { session, signal }) {
    const byName = new Map<string, ConsumedContract>();
    for (const file of [...input.files].filter(isJsFile).sort()) {
      if (signal.aborted) break;
      const parsed = await session.sources.get(file);
      if (parsed === undefined) continue;
      const sf = parsed.sourceFile;
      for (const read of findEnvReads(sf)) {
        const usage = {
          location: {
            path: file,
            line: sf.getLineAndCharacterOfPosition(read.node.getStart(sf)).line + 1,
          },
          snippet: read.node.getText(sf).split('\n')[0]?.slice(0, 200) ?? '',
          details: { required: read.required } satisfies UsageDetails,
        };
        const existing = byName.get(read.name);
        if (existing === undefined) {
          byName.set(read.name, {
            kind: 'env-var',
            reference: { specifier: 'env', name: read.name },
            usages: [usage],
            confidence: 'high',
            evidence: 'env-read',
            dialect: 'js-env',
          });
        } else if (existing.usages.length < MAX_USAGES_PER_VARIABLE) {
          existing.usages.push(usage);
        }
      }
    }
    const consumes = [...byName.values()].sort((a, b) =>
      a.reference.name.localeCompare(b.reference.name),
    );
    return { exposes: [], consumes, problems: [] };
  },
});

interface EnvRead {
  name: string;
  node: ts.Node;
  required: boolean;
}

function findEnvReads(sf: ts.SourceFile): EnvRead[] {
  const reads: EnvRead[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node) && ENV_OBJECTS.has(node.expression.getText(sf))) {
      if (!isWrite(node)) reads.push({ name: node.name.text, node, required: isRequired(node) });
    } else if (
      ts.isElementAccessExpression(node) &&
      ENV_OBJECTS.has(node.expression.getText(sf)) &&
      ts.isStringLiteralLike(node.argumentExpression)
    ) {
      if (!isWrite(node))
        reads.push({ name: node.argumentExpression.text, node, required: isRequired(node) });
    } else if (
      ts.isVariableDeclaration(node) &&
      node.initializer !== undefined &&
      ENV_OBJECTS.has(node.initializer.getText(sf)) &&
      ts.isObjectBindingPattern(node.name)
    ) {
      for (const element of node.name.elements) {
        if (element.dotDotDotToken !== undefined) continue;
        const name = (element.propertyName ?? element.name).getText(sf);
        reads.push({ name, node: element, required: element.initializer === undefined });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return reads;
}

function isWrite(node: ts.Node): boolean {
  const parent = node.parent;
  return (
    ts.isBinaryExpression(parent) &&
    parent.left === node &&
    parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
    parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
    parent.operatorToken.kind !== ts.SyntaxKind.QuestionQuestionEqualsToken
  );
}

function isRequired(node: ts.Node): boolean {
  const parent = node.parent;
  return !(
    ts.isBinaryExpression(parent) &&
    parent.left === node &&
    (parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
      parent.operatorToken.kind === ts.SyntaxKind.BarBarToken)
  );
}
