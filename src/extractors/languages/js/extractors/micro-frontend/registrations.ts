import ts from 'typescript';
import type { UsageDetails } from '../../../../contracts/usage-details.js';

/** One `registerApplication(…)` call: an application the root config loads by name. */
export interface Registration {
  name: string;
  line: number;
  details: UsageDetails;
}

/**
 * `registerApplication({ name: '@org/navbar', app: () => System.import('@org/navbar'), activeWhen: '/' })`
 * and the positional form `registerApplication('@org/navbar', loader, activeWhen)`, also as
 * `singleSpa.registerApplication(…)`. Only names written as strings are read.
 */
export function registrations(sf: ts.SourceFile): Registration[] {
  const found: Registration[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      /(^|\.)registerApplication$/.test(node.expression.getText(sf))
    ) {
      const registration = readCall(node, sf);
      if (registration !== undefined) found.push(registration);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function readCall(call: ts.CallExpression, sf: ts.SourceFile): Registration | undefined {
  const [first, second, third] = call.arguments;
  if (first === undefined) return undefined;
  let name: string | undefined;
  let loader: ts.Expression | undefined;
  let activeWhen: ts.Expression | undefined;
  if (ts.isStringLiteralLike(first)) {
    name = first.text;
    loader = second;
    activeWhen = third;
  } else if (ts.isObjectLiteralExpression(first)) {
    for (const property of first.properties) {
      if (!ts.isPropertyAssignment(property)) continue;
      const key = property.name.getText(sf);
      if (key === 'name' && ts.isStringLiteralLike(property.initializer))
        name = property.initializer.text;
      else if (key === 'app') loader = property.initializer;
      else if (key === 'activeWhen') activeWhen = property.initializer;
    }
  }
  if (name === undefined) return undefined;
  const details: UsageDetails = { loader: loaderKind(loader, sf) };
  if (activeWhen !== undefined)
    details.activeWhen = activeWhen.getText(sf).replace(/\s+/g, ' ').slice(0, 200);
  return { name, line: sf.getLineAndCharacterOfPosition(call.getStart(sf)).line + 1, details };
}

/** How the application is fetched: SystemJS, a dynamic `import()`, or something else. */
function loaderKind(loader: ts.Expression | undefined, sf: ts.SourceFile): string {
  const text = loader?.getText(sf) ?? '';
  if (/\bSystem\.import\(/.test(text)) return 'system-import';
  if (/\bimport\(/.test(text)) return 'dynamic-import';
  return loader === undefined ? 'none' : 'function';
}
