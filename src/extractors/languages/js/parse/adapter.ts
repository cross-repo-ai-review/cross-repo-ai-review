import ts from 'typescript';
import type { ParserAdapter } from '../../../contracts/sdk.js';
import { JS_EXTENSIONS, parseJsFile } from './parse.js';

/** The TypeScript compiler behind the SDK's parser interface. */
export const typescriptAdapter: ParserAdapter<ts.SourceFile> = {
  id: 'typescript',
  version: ts.version,
  extensions: JS_EXTENSIONS,
  parse(file, text) {
    const parsed = parseJsFile(file, text);
    return { tree: parsed.sourceFile, issues: parsed.syntaxIssues };
  },
};
