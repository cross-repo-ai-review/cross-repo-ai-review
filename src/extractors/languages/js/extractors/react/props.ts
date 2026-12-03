import ts from 'typescript';

const MAX_TEXT = 200;

export interface Prop {
  name: string;
  required?: boolean;
  type?: string;
  default?: string;
}

/**
 * Each field comes from the first source that knows it. Callers pass declared types and
 * PropTypes first, so a typed `required` wins over a destructuring default (TypeScript still
 * requires that prop); a default makes a prop optional only when no type says otherwise.
 */
export function merge(props: Map<string, Prop>, next: Prop): void {
  const current = props.get(next.name);
  if (current === undefined) {
    props.set(next.name, { ...next });
    return;
  }
  props.set(next.name, {
    name: next.name,
    ...((current.required ?? next.required) === undefined
      ? {}
      : { required: current.required ?? next.required }),
    ...((current.type ?? next.type) === undefined ? {} : { type: current.type ?? next.type }),
    ...((current.default ?? next.default) === undefined
      ? {}
      : { default: current.default ?? next.default }),
  });
}

/** `props.x`, `props['x']` and `const { x } = props` inside the component body. */
export function propReads(body: ts.Node | undefined, param: string, sf: ts.SourceFile): string[] {
  const reads = new Set<string>();
  const visit = (n: ts.Node): void => {
    if (
      ts.isPropertyAccessExpression(n) &&
      ts.isIdentifier(n.expression) &&
      n.expression.text === param
    )
      reads.add(n.name.text);
    if (
      ts.isVariableDeclaration(n) &&
      n.initializer !== undefined &&
      ts.isIdentifier(n.initializer) &&
      n.initializer.text === param &&
      ts.isObjectBindingPattern(n.name)
    ) {
      for (const e of n.name.elements)
        if (e.dotDotDotToken === undefined) reads.add((e.propertyName ?? e.name).getText(sf));
    }
    ts.forEachChild(n, visit);
  };
  if (body !== undefined) visit(body);
  return [...reads];
}

/** `this.props.x` and `const { x } = this.props` in a class or `createReactClass` spec. */
export function thisPropReads(node: ts.Node, sf: ts.SourceFile): string[] {
  const reads = new Set<string>();
  const visit = (n: ts.Node): void => {
    if (ts.isPropertyAccessExpression(n) && n.expression.getText(sf) === 'this.props')
      reads.add(n.name.text);
    if (
      ts.isVariableDeclaration(n) &&
      n.initializer?.getText(sf) === 'this.props' &&
      ts.isObjectBindingPattern(n.name)
    ) {
      for (const e of n.name.elements)
        if (e.dotDotDotToken === undefined) reads.add((e.propertyName ?? e.name).getText(sf));
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return [...reads];
}

/** `FC<Props>`, `React.FunctionComponent<Props>`, `VFC<Props>`: the props type argument. */
export function genericProps(type: ts.TypeNode | undefined): ts.TypeNode | undefined {
  return type !== undefined && ts.isTypeReferenceNode(type) ? type.typeArguments?.[0] : undefined;
}

/** Members of an inline props type, or of a local interface or type alias it names. */
export function typeMembers(type: ts.TypeNode | undefined, sf: ts.SourceFile): Prop[] {
  if (type === undefined) return [];
  if (ts.isTypeLiteralNode(type)) return membersOf(type.members, sf);
  if (!ts.isTypeReferenceNode(type)) return [];
  const name = type.typeName.getText(sf);
  for (const statement of sf.statements) {
    if (ts.isInterfaceDeclaration(statement) && statement.name.text === name)
      return membersOf(statement.members, sf);
    if (
      ts.isTypeAliasDeclaration(statement) &&
      statement.name.text === name &&
      ts.isTypeLiteralNode(statement.type)
    ) {
      return membersOf(statement.type.members, sf);
    }
  }
  return [];
}

export function membersOf(members: readonly ts.TypeElement[], sf: ts.SourceFile): Prop[] {
  return members.flatMap((m) => {
    if (m.name === undefined || ts.isComputedPropertyName(m.name)) return [];
    const type = ts.isPropertySignature(m)
      ? text(m.type, sf)
      : text(m, sf)?.replace(/[;,]\s*$/, '');
    return [
      {
        name: m.name.getText(sf),
        required: m.questionToken === undefined,
        ...(type === undefined ? {} : { type }),
      },
    ];
  });
}

/** `Name.propTypes = {…}` and `Name.defaultProps = {…}` written after the component. */
export function propTypesFor(sf: ts.SourceFile, name: string | undefined): Prop[] {
  if (name === undefined) return [];
  const found: Prop[] = [];
  for (const statement of sf.statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isBinaryExpression(statement.expression))
      continue;
    const { left, right, operatorToken } = statement.expression;
    if (operatorToken.kind !== ts.SyntaxKind.EqualsToken) continue;
    const target = left.getText(sf);
    if (target === `${name}.propTypes`) found.push(...propTypeEntries(right, sf));
    if (target === `${name}.defaultProps`) found.push(...defaultEntries(right, sf));
  }
  return found;
}

/** `{ title: PropTypes.string.isRequired }` → `title`, type `string`, required. */
export function propTypeEntries(node: ts.Expression, sf: ts.SourceFile): Prop[] {
  const obj = unwrap(node);
  if (!ts.isObjectLiteralExpression(obj)) return [];
  return obj.properties.flatMap((p) => {
    if (!ts.isPropertyAssignment(p) || ts.isComputedPropertyName(p.name)) return [];
    const raw = p.initializer.getText(sf).replace(/\s+/g, '');
    const required = /\.isRequired$/.test(raw);
    const type = raw
      .replace(/^(?:React\.)?PropTypes\./, '')
      .replace(/\.isRequired$/, '')
      .slice(0, MAX_TEXT);
    return [{ name: p.name.getText(sf).replace(/^['"]|['"]$/g, ''), required, type }];
  });
}

export function defaultEntries(node: ts.Expression, sf: ts.SourceFile): Prop[] {
  const obj = unwrap(node);
  if (!ts.isObjectLiteralExpression(obj)) return [];
  return obj.properties.flatMap((p) =>
    ts.isPropertyAssignment(p) && !ts.isComputedPropertyName(p.name)
      ? [{ name: p.name.getText(sf), default: text(p.initializer, sf) ?? '', required: false }]
      : [],
  );
}

export function unwrap(node: ts.Expression): ts.Expression {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current)
  )
    current = current.expression;
  return current;
}

export function text(node: ts.Node | undefined, sf: ts.SourceFile): string | undefined {
  if (node === undefined) return undefined;
  const raw = node.getText(sf).replace(/\s+/g, ' ').trim();
  return raw.length > MAX_TEXT ? `${raw.slice(0, MAX_TEXT)}…` : raw;
}
