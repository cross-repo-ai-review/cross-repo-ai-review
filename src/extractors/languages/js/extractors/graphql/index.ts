import ts from 'typescript';
import { GraphqlCollector } from '../../../../contracts/graphql-contracts.js';
import { parseGraphql } from '../../../../contracts/graphql.js';
import { defineExtractor, SDK_VERSION } from '../../../../contracts/sdk.js';
import { isJsFile } from '../../parse/parse.js';
import type { JsSession } from '../../session.js';
import { CODE_FIRST_MODULES, CodeFirstSchema } from './code-first.js';

const TAGS = new Set(['gql', 'graphql', 'gqlTag']);
const MAX_PER_FILE = 200;

/**
 * `graphql`, JavaScript and TypeScript: GraphQL in `gql` and `graphql` tagged templates and in
 * `gql('…')` calls. A document that defines types (Apollo's `typeDefs`) is a schema and becomes
 * `type` contracts, one with operations becomes uses of the root types with the field paths it
 * selects. `${…}` in a template (a fragment spliced in) is left out, so a fragment defined elsewhere
 * adds nothing, and the document is `possible`. Code-first schemas of NestJS and TypeGraphQL
 * (dialects `nestjs` and `type-graphql`, see `code-first.ts`) give the same `type` contracts; a type
 * that a `gql` schema of the package already defines is not given twice.
 */
export const jsGraphql = defineExtractor<JsSession>({
  name: 'graphql',
  version: '1.1.0',
  sdkVersion: SDK_VERSION,
  supports: [
    { framework: 'gql-tags', range: '*', dialect: 'gql-tags' },
    { framework: '@nestjs/graphql', range: '*', dialect: 'nestjs' },
    { framework: 'type-graphql', range: '*', dialect: 'type-graphql' },
  ],
  detect: () => true,
  async extract(input, { session, signal }) {
    const graphql = new GraphqlCollector('gql-tags');
    // The dialect is the library a file imports its decorators from.
    const codeFirst = { nestjs: new CodeFirstSchema(), 'type-graphql': new CodeFirstSchema() };
    for (const file of [...input.files].filter(isJsFile).sort()) {
      if (signal.aborted) break;
      const parsed = await session.sources.get(file);
      if (parsed === undefined) continue;
      const text = parsed.sourceFile.text;
      const library = CODE_FIRST_MODULES.exec(text)?.[0];
      if (library !== undefined)
        codeFirst[library.includes('@nestjs') ? 'nestjs' : 'type-graphql'].read(
          parsed.sourceFile,
          file,
        );
      if (!/\bgql\b|\bgraphql\b/.test(text)) continue;
      const sf = parsed.sourceFile;
      let seen = 0;
      const visit = (node: ts.Node): void => {
        if (seen >= MAX_PER_FILE) return;
        const template = templateOf(node);
        if (template !== undefined) {
          seen += 1;
          const doc = parseGraphql(template.text);
          // The template starts on the line of its backtick; the document's own lines count from there.
          const offset = sf.getLineAndCharacterOfPosition(template.node.getStart(sf)).line;
          graphql.addSchema(doc, file, offset);
          graphql.addOperations(doc, file, offset, template.spliced ? 'possible' : 'high');
          return;
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }
    const exposes = graphql.exposes();
    for (const [dialect, schema] of Object.entries(codeFirst)) {
      const collector = new GraphqlCollector(dialect);
      for (const { type, file } of schema.types())
        collector.addSchema({ types: [type], operations: [], fragments: [], roots: {} }, file);
      const known = new Set(exposes.map((e) => e.name));
      exposes.push(...collector.exposes().filter((e) => !known.has(e.name)));
    }
    exposes.sort((a, b) => a.name.localeCompare(b.name));
    return { exposes, consumes: graphql.consumes(), problems: [] };
  },
});

/** The text of `gql\`…\``, `graphql\`…\`` and `gql('…')`, with `${…}` taken out. */
function templateOf(node: ts.Node): { text: string; node: ts.Node; spliced: boolean } | undefined {
  if (ts.isTaggedTemplateExpression(node) && TAGS.has(node.tag.getText())) {
    const t = node.template;
    if (ts.isNoSubstitutionTemplateLiteral(t)) return { text: t.text, node: t, spliced: false };
    return {
      text: t.head.text + t.templateSpans.map((s) => ` ${s.literal.text}`).join(''),
      node: t,
      spliced: true,
    };
  }
  if (
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    TAGS.has(node.expression.text)
  ) {
    const a = node.arguments[0];
    if (a !== undefined && ts.isStringLiteralLike(a))
      return { text: a.text, node: a, spliced: false };
  }
  return undefined;
}
