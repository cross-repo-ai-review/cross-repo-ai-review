import ts from 'typescript';
import { propertyNameText, type Scope } from './scope.js';
import { literal, opaque, type StaticValue } from './values.js';

/** The parts of the evaluator that literal builders call back into. */
export interface ExpressionEvaluator {
  evaluate(expr: ts.Expression, scope: Scope): StaticValue;
  identifier(node: ts.Identifier, scope: Scope): StaticValue;
  line(node: ts.Node): number;
}

export function evaluateTemplate(
  node: ts.TemplateExpression,
  scope: Scope,
  ev: ExpressionEvaluator,
): StaticValue {
  let text = node.head.text;
  for (const span of node.templateSpans) {
    const value = ev.evaluate(span.expression, scope);
    if (value.type === 'literal') text += String(value.value);
    else if (value.type === 'path') text += value.path;
    else return opaque('template uses a runtime value', ev.line(node));
    text += span.literal.text;
  }
  return literal(text);
}

export function evaluateObject(
  node: ts.ObjectLiteralExpression,
  scope: Scope,
  ev: ExpressionEvaluator,
): StaticValue {
  const entries = new Map<string, StaticValue>();
  let open = false;
  for (const prop of node.properties) {
    if (ts.isSpreadAssignment(prop)) {
      const spread = ev.evaluate(prop.expression, scope);
      if (spread.type === 'object') {
        for (const [k, v] of spread.entries) entries.set(k, v);
        open ||= spread.open === true;
      } else open = true;
      continue;
    }
    if (ts.isShorthandPropertyAssignment(prop)) {
      entries.set(prop.name.text, ev.identifier(prop.name, scope));
      continue;
    }
    const key = keyOf(prop.name, scope, ev);
    if (key === undefined) {
      open = true;
      continue;
    }
    entries.set(
      key,
      ts.isPropertyAssignment(prop)
        ? ev.evaluate(prop.initializer, scope)
        : opaque('function', ev.line(prop)),
    );
  }
  return open ? { type: 'object', entries, open } : { type: 'object', entries };
}

export function evaluateArray(
  node: ts.ArrayLiteralExpression,
  scope: Scope,
  ev: ExpressionEvaluator,
): StaticValue {
  const items: StaticValue[] = [];
  for (const element of node.elements) {
    if (ts.isSpreadElement(element)) {
      const spread = ev.evaluate(element.expression, scope);
      if (spread.type === 'array') items.push(...spread.items);
      else items.push(opaque('spread of a runtime value', ev.line(element)));
    } else if (!ts.isOmittedExpression(element)) items.push(ev.evaluate(element, scope));
  }
  return { type: 'array', items };
}

/** A property key, evaluating computed keys such as `[name]`; `undefined` if not static. */
export function keyOf(
  name: ts.PropertyName | undefined,
  scope: Scope,
  ev: ExpressionEvaluator,
): string | undefined {
  if (name === undefined) return undefined;
  if (!ts.isComputedPropertyName(name)) return propertyNameText(name);
  return staticKey(ev.evaluate(name.expression, scope));
}

/** The string form of a literal used as a key; `undefined` for anything else. */
export function staticKey(value: StaticValue): string | undefined {
  return value.type === 'literal' && value.value !== undefined ? String(value.value) : undefined;
}
