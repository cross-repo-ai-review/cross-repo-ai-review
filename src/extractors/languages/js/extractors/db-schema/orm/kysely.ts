import ts from 'typescript';
import type { ColumnDefinition, TableDef } from '../../../../../contracts/db-tables.js';
import { lineOf } from './ast.js';

/** `new Kysely<Database>()` with `interface Database { person: PersonTable }` in the same file. */
export function readKysely(sf: ts.SourceFile, file: string): TableDef[] {
  const interfaces = new Map<string, ts.TypeElement[]>();
  const aliases = new Map<string, ts.TypeElement[]>();
  let root: string | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isInterfaceDeclaration(node)) interfaces.set(node.name.text, [...node.members]);
    if (ts.isTypeAliasDeclaration(node) && ts.isTypeLiteralNode(node.type))
      aliases.set(node.name.text, [...node.type.members]);
    if (ts.isNewExpression(node) && /(?:^|\.)Kysely$/.test(node.expression.getText(sf))) {
      const arg = node.typeArguments?.[0];
      if (arg !== undefined && ts.isTypeReferenceNode(arg) && ts.isIdentifier(arg.typeName))
        root = arg.typeName.text;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  const members = root === undefined ? undefined : (interfaces.get(root) ?? aliases.get(root));
  if (members === undefined) return [];
  const tables: TableDef[] = [];
  for (const member of members) {
    if (
      !ts.isPropertySignature(member) ||
      member.type === undefined ||
      !(ts.isIdentifier(member.name) || ts.isStringLiteral(member.name))
    )
      continue;
    const type = member.type;
    const fields = ts.isTypeLiteralNode(type)
      ? [...type.members]
      : ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName)
        ? (interfaces.get(type.typeName.text) ?? aliases.get(type.typeName.text))
        : undefined;
    if (fields === undefined) continue;
    tables.push({
      name: member.name.text,
      file,
      line: lineOf(sf, member),
      columns: fields.flatMap((f) => columnOf(sf, f)),
    });
  }
  return tables;
}

function columnOf(sf: ts.SourceFile, field: ts.TypeElement): ColumnDefinition[] {
  if (
    !ts.isPropertySignature(field) ||
    field.type === undefined ||
    !(ts.isIdentifier(field.name) || ts.isStringLiteral(field.name))
  )
    return [];
  let type: ts.TypeNode = field.type;
  let hasDefault = false;
  let nullable = field.questionToken !== undefined;
  // `Generated<number>` has a default; `ColumnType<Select, Insert, Update>` reads as its select type.
  if (
    ts.isTypeReferenceNode(type) &&
    type.typeName.getText(sf) === 'Generated' &&
    type.typeArguments?.[0] !== undefined
  ) {
    hasDefault = true;
    type = type.typeArguments[0];
  }
  if (
    ts.isTypeReferenceNode(type) &&
    type.typeName.getText(sf) === 'ColumnType' &&
    type.typeArguments?.[0] !== undefined
  )
    type = type.typeArguments[0];
  if (ts.isUnionTypeNode(type)) {
    const rest = type.types.filter(
      (t) =>
        !(
          t.kind === ts.SyntaxKind.NullKeyword ||
          (ts.isLiteralTypeNode(t) && t.literal.kind === ts.SyntaxKind.NullKeyword)
        ),
    );
    nullable ||= rest.length !== type.types.length;
    type = rest.length === 1 && rest[0] !== undefined ? rest[0] : type;
  }
  return [
    {
      name: field.name.text,
      type: type.getText(sf).toLowerCase(),
      nullable,
      hasDefault,
      line: lineOf(sf, field),
    },
  ];
}
