import path from 'node:path';
import ts from 'typescript';
import { AppError } from '../../../contracts/errors.js';
import type { SyntaxIssue } from '../../../contracts/sdk.js';

const SCRIPT_KINDS: Readonly<Record<string, ts.ScriptKind>> = {
  '.ts': ts.ScriptKind.TS,
  '.mts': ts.ScriptKind.TS,
  '.cts': ts.ScriptKind.TS,
  '.tsx': ts.ScriptKind.TSX,
  // TypeScript parses JSX in JavaScript files, which many React projects rely on.
  '.js': ts.ScriptKind.JS,
  '.mjs': ts.ScriptKind.JS,
  '.cjs': ts.ScriptKind.JS,
  '.jsx': ts.ScriptKind.JSX,
};

export const JS_EXTENSIONS: readonly string[] = Object.keys(SCRIPT_KINDS);

export interface ParsedJsFile {
  /** Repo-relative POSIX path. */
  path: string;
  sourceFile: ts.SourceFile;
  /** Syntax errors; the tree is still usable, but results from this file may be partial. */
  syntaxIssues: SyntaxIssue[];
}

export class NotJsFileError extends AppError {
  constructor(file: string) {
    super('NOT_JS_FILE', `Not a JavaScript or TypeScript file: ${file}`, 422);
  }
}

export function isJsFile(file: string): boolean {
  return path.posix.extname(file) in SCRIPT_KINDS;
}

export function parseJsFile(file: string, text: string): ParsedJsFile {
  const kind = SCRIPT_KINDS[path.posix.extname(file)];
  if (kind === undefined) throw new NotJsFileError(file);
  const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  return { path: file, sourceFile, syntaxIssues: syntaxIssuesOf(sourceFile) };
}

// `parseDiagnostics` is not in the public typings, but it is how the compiler itself reports
// syntax errors without building a whole program. A test guards it across TypeScript upgrades.
export function syntaxIssuesOf(sourceFile: ts.SourceFile): SyntaxIssue[] {
  const diagnostics = (
    sourceFile as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }
  ).parseDiagnostics;
  return (diagnostics ?? []).map((d) => {
    const { line, character } = sourceFile.getLineAndCharacterOfPosition(d.start ?? 0);
    return {
      line: line + 1,
      column: character + 1,
      message: ts.flattenDiagnosticMessageText(d.messageText, ' '),
    };
  });
}
