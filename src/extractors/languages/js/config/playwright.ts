import path from 'node:path';
import ts from 'typescript';
import type { RepoFiles } from '../../../contracts/repo-files.js';

// `playwright.config.ts`, `playwright-ct.config.js`, `playwright.e2e.config.mjs`, in any folder.
const CONFIG_FILE = /(?:^|\/)playwright(?:-ct)?(?:\.[\w-]+)?\.config\.[cm]?[jt]s$/;
const MAX_CONFIG_BYTES = 512 * 1024;
const MAX_DIRS = 50;
const PATH_BUILDERS = new Set(['join', 'resolve']);

/**
 * The directories Playwright runs its tests from (`testDir`, also inside `projects`), as
 * repo-relative POSIX paths, read without running the config. A directory outside the repo or
 * the config's own folder (`.`, the default) is left out: every file would count, and the usual
 * `*.spec.*` patterns already cover that case. Only what can be worked out is returned: a
 * `testDir` computed from the environment is skipped, never guessed.
 */
export async function playwrightTestDirs(repo: RepoFiles): Promise<string[]> {
  const found = new Set<string>();
  for (const file of [...repo.files].filter((f) => CONFIG_FILE.test(f)).sort()) {
    const read = await repo.read(file, MAX_CONFIG_BYTES);
    if (!read.ok) continue;
    const sf = ts.createSourceFile(file, read.text, ts.ScriptTarget.Latest, true, scriptKind(file));
    const base = path.posix.dirname(file);
    for (const value of testDirValues(sf)) {
      // Checked before joining, which would turn an absolute path into a relative one.
      if (path.posix.isAbsolute(value)) continue;
      const dir = path.posix.normalize(path.posix.join(base, value)).replace(/\/+$/, '');
      if (dir === '.' || dir === '' || dir.startsWith('..')) continue;
      found.add(dir);
    }
  }
  return [...found].sort().slice(0, MAX_DIRS);
}

function scriptKind(file: string): ts.ScriptKind {
  return /\.[cm]?ts$/.test(file) ? ts.ScriptKind.TS : ts.ScriptKind.JS;
}

/** Every `testDir: …` in the file whose value can be worked out, relative to the config's folder. */
function testDirValues(sf: ts.SourceFile): string[] {
  const values: string[] = [];
  const visit = (n: ts.Node): void => {
    if (
      ts.isPropertyAssignment(n) &&
      (ts.isIdentifier(n.name) || ts.isStringLiteralLike(n.name)) &&
      n.name.text === 'testDir'
    ) {
      const value = evaluate(n.initializer);
      if (value !== undefined) values.push(value);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return values;
}

/**
 * A string, or `path.join(__dirname, 'e2e')` and its relatives, as a path from the config's
 * folder (`__dirname` is that folder, written `.`). `undefined` for anything else.
 */
function evaluate(node: ts.Expression): string | undefined {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node)
  )
    return evaluate(node.expression);
  if (isConfigDir(node)) return '.';
  if (ts.isTemplateExpression(node)) {
    let out = node.head.text;
    for (const span of node.templateSpans) {
      const part = evaluate(span.expression);
      if (part === undefined) return undefined;
      out += part + span.literal.text;
    }
    return out === '' ? '.' : out;
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = evaluate(node.left);
    const right = evaluate(node.right);
    if (left === undefined || right === undefined) return undefined;
    return left + right;
  }
  if (ts.isCallExpression(node) && builderName(node.expression) !== undefined) {
    const parts: string[] = [];
    for (const arg of node.arguments) {
      const part = evaluate(arg);
      if (part === undefined) return undefined;
      parts.push(part);
    }
    return path.posix.join(...parts) || '.';
  }
  return undefined;
}

/** `__dirname`, `import.meta.dirname`, or `process.cwd()`, the folder the config sits in. */
function isConfigDir(node: ts.Expression): boolean {
  if (ts.isIdentifier(node)) return node.text === '__dirname';
  if (ts.isPropertyAccessExpression(node))
    return node.name.text === 'dirname' && node.expression.getText() === 'import.meta';
  return ts.isCallExpression(node) && node.expression.getText() === 'process.cwd';
}

function builderName(callee: ts.Expression): string | undefined {
  const name = ts.isPropertyAccessExpression(callee)
    ? callee.name.text
    : ts.isIdentifier(callee)
      ? callee.text
      : undefined;
  return name !== undefined && PATH_BUILDERS.has(name) ? name : undefined;
}
