import { readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

/**
 * Type-checks a consumer's *at risk* uses against a provider's types before and after a PR
 *. Everything is in
 * memory: the consumer's files and the provider's source at base and at head are given as text,
 * the provider's package is reached by the names the consumer imports it by, and every other
 * import is an ambient `any` module. Nothing is installed, built or run, and no file of the repos
 * is read from disk: only TypeScript's own `lib` files are.
 *
 * A use breaks, verified, when the head program has an error inside the use that the base program
 * does not have; errors present in both are the consumer's own. A clean check says nothing more
 * than *at risk* did.
 */
export interface TypeCheckInput {
  consumer: {
    /** The consumer package's files by repo path (only `.ts`, `.tsx`, `.js`, `.jsx`, `.mts`, `.cts` are read). */
    files: Readonly<Record<string, string>>;
    /** The package's directory in its repo, `.` for the root. */
    packageDir: string;
    /** The text of the package's `tsconfig.json`, read for a fixed set of options. */
    tsconfig?: string;
  };
  provider: {
    /** The specifiers the consumer imports the provider by: its npm name, a Module Federation alias. */
    names: readonly string[];
    packageDir: string;
    base: Readonly<Record<string, string>>;
    head: Readonly<Record<string, string>>;
  };
  uses: readonly { path: string; line: number }[];
  /** How many files a program may read before the check gives up. */
  maxFiles?: number;
}

export type TypeCheckOutcome =
  | { path: string; line: number; outcome: 'breaks'; message: string }
  | { path: string; line: number; outcome: 'clean' }
  | { path: string; line: number; outcome: 'not-checked'; reason: string };

const SOURCE = /\.(?:tsx?|jsx?|mts|cts)$/;
const DEFAULT_MAX_FILES = 3_000;
const MAX_MESSAGE = 300;
const CONSUMER_ROOT = '/consumer';
const PROVIDER_ROOT = '/provider';
const AMBIENT = '/__ambient__.d.ts';
// Anything not found is `any`, and JSX needs a namespace to check a component's props without React's types.
const AMBIENT_TEXT = `declare module '*';
declare namespace JSX {
  interface Element {}
  interface ElementClass {}
  interface ElementAttributesProperty {}
  interface ElementChildrenAttribute { children: {}; }
  interface IntrinsicAttributes { key?: any; }
  interface IntrinsicElements { [name: string]: any; }
}
`;
/** Options of a consumer's `tsconfig.json` that change what is an error; nothing that loads code. */
const KEPT_OPTIONS = [
  'strict',
  'strictNullChecks',
  'strictFunctionTypes',
  'strictBindCallApply',
  'strictPropertyInitialization',
  'noImplicitAny',
  'exactOptionalPropertyTypes',
  'noUncheckedIndexedAccess',
  'useUnknownInCatchVariables',
  'baseUrl',
  'paths',
  'target',
] as const;

class TooManyFiles extends Error {}

export function checkTypes(input: TypeCheckInput): TypeCheckOutcome[] {
  const present = (u: { path: string }) => input.consumer.files[u.path] !== undefined;
  const uses = input.uses.filter((u) => SOURCE.test(u.path) && present(u));
  const skipped = input.uses.flatMap((u) =>
    !SOURCE.test(u.path)
      ? [notChecked(u, 'not a TypeScript or JavaScript file')]
      : present(u)
        ? []
        : [notChecked(u, "the file is not in the consumer's checkout")],
  );
  if (uses.length === 0) return skipped;
  try {
    const base = errorsAt(input, 'base', uses);
    const head = errorsAt(input, 'head', uses);
    return [
      ...skipped,
      ...uses.map((u): TypeCheckOutcome => {
        const key = `${u.path}:${String(u.line)}`;
        const before = new Set((base.get(key) ?? []).map((e) => e.key));
        const fresh = (head.get(key) ?? []).filter((e) => !before.has(e.key));
        const first = fresh[0];
        return first === undefined
          ? { ...u, outcome: 'clean' }
          : { ...u, outcome: 'breaks', message: first.message };
      }),
    ];
  } catch (error) {
    const reason =
      error instanceof TooManyFiles
        ? 'the consumer and provider have more files than a check reads'
        : 'the type-check could not run';
    return [...skipped, ...uses.map((u) => notChecked(u, reason))];
  }
}

const notChecked = (u: { path: string; line: number }, reason: string): TypeCheckOutcome => ({
  ...u,
  outcome: 'not-checked',
  reason,
});

interface UseError {
  /** The error without where it is, so the same error at base and at head compare equal. */
  key: string;
  message: string;
}

/** Per use (`path:line`), the errors the program at one side of the PR has inside it. */
function errorsAt(
  input: TypeCheckInput,
  side: 'base' | 'head',
  uses: readonly { path: string; line: number }[],
): Map<string, UseError[]> {
  const files = new Map<string, string>();
  const put = (root: string, dir: string, all: Readonly<Record<string, string>>) => {
    for (const [p, text] of Object.entries(all))
      if (SOURCE.test(p) || p.endsWith('package.json'))
        files.set(path.posix.join(root, path.posix.relative(dir, p)), text);
  };
  put(CONSUMER_ROOT, input.consumer.packageDir, input.consumer.files);
  put(PROVIDER_ROOT, input.provider.packageDir, input.provider[side]);
  files.set(AMBIENT, AMBIENT_TEXT);

  const options = compilerOptions(input.consumer.tsconfig);
  const providerEntry = entryOf(files);
  const max = input.maxFiles ?? DEFAULT_MAX_FILES;
  let read = 0;
  // TypeScript catches what a host throws while reading, so a limit is a flag checked afterwards.
  const limit = { exceeded: false };
  const host = ts.createCompilerHost(options, true);
  const libDir = path.dirname(ts.getDefaultLibFilePath(options));
  const isLib = (f: string) => path.dirname(f) === libDir;
  host.fileExists = (f) => files.has(f) || (isLib(f) && ts.sys.fileExists(f));
  host.readFile = (f) => {
    if (files.has(f)) {
      read += 1;
      if (read > max) {
        limit.exceeded = true;
        return undefined;
      }
      return files.get(f);
    }
    return isLib(f) ? readFileSync(f, 'utf8') : undefined;
  };
  host.directoryExists = (d) =>
    d === '/' || [...files.keys()].some((f) => f.startsWith(`${d.replace(/\/$/, '')}/`));
  host.getCurrentDirectory = () => CONSUMER_ROOT;
  host.getDirectories = () => [];
  host.realpath = (p) => p;
  host.writeFile = () => undefined;
  const plain = (name: string, from: string): ts.ResolvedModuleFull | undefined =>
    ts.resolveModuleName(name, from, options, host).resolvedModule;
  host.resolveModuleNameLiterals = (literals, containingFile) =>
    literals.map((literal) => {
      const name = literal.text;
      const provider = input.provider.names.find((n) => name === n || name.startsWith(`${n}/`));
      let resolved: ts.ResolvedModuleFull | undefined;
      if (provider !== undefined) {
        const sub = name.slice(provider.length).replace(/^\//, '');
        resolved =
          sub === ''
            ? providerEntry === undefined
              ? undefined
              : plain(
                  `./${path.posix.relative(PROVIDER_ROOT, providerEntry)}`,
                  `${PROVIDER_ROOT}/x.ts`,
                )
            : (plain(`./${sub}`, `${PROVIDER_ROOT}/x.ts`) ??
              plain(`./src/${sub}`, `${PROVIDER_ROOT}/x.ts`));
      } else {
        resolved = plain(name, containingFile);
        // A module of `node_modules` is never there; one the consumer has is.
        if (resolved !== undefined && !files.has(resolved.resolvedFileName)) resolved = undefined;
      }
      return { resolvedModule: resolved };
    });

  const roots = [...new Set(uses.map((u) => toVirtual(input.consumer.packageDir, u.path)))].filter(
    (f) => files.has(f),
  );
  const program = ts.createProgram({ rootNames: [...roots, AMBIENT], options, host });
  if (limit.exceeded) throw new TooManyFiles();
  const out = new Map<string, UseError[]>();
  for (const use of uses) {
    const sf = program.getSourceFile(toVirtual(input.consumer.packageDir, use.path));
    if (sf === undefined) continue;
    const [from, to] = spanOfLine(sf, use.line);
    const errors = program
      .getSemanticDiagnostics(sf)
      .filter((d) => d.start !== undefined && d.start < to && d.start + (d.length ?? 0) > from)
      .map((d) => {
        const text = ts
          .flattenDiagnosticMessageText(d.messageText, ' ')
          .replaceAll(PROVIDER_ROOT, '')
          .replaceAll(CONSUMER_ROOT, '')
          .replace(/\s+/g, ' ')
          .trim();
        return {
          key: `${String(d.code)} ${text}`,
          message: `TS${String(d.code)}: ${text}`.slice(0, MAX_MESSAGE),
        };
      });
    out.set(`${use.path}:${String(use.line)}`, errors);
  }
  return out;
}

const toVirtual = (packageDir: string, p: string) =>
  path.posix.join(CONSUMER_ROOT, path.posix.relative(packageDir, p));

/** The extent of the outermost node that starts on a line: the whole use, also over several lines. */
function spanOfLine(sf: ts.SourceFile, line: number): [number, number] {
  const lineStart = sf.getPositionOfLineAndCharacter(Math.max(0, line - 1), 0);
  const lineEnd =
    line < sf.getLineStarts().length ? sf.getPositionOfLineAndCharacter(line, 0) : sf.end;
  let from = lineStart;
  let to = lineEnd;
  const visit = (node: ts.Node): void => {
    const start = node.getStart(sf);
    if (start >= lineStart && start < lineEnd && !ts.isSourceFile(node)) {
      // Not a whole function or class that merely starts here: its body is other uses.
      if (!ts.isFunctionLike(node) && !ts.isClassLike(node) && !ts.isBlock(node)) {
        from = Math.min(from, start);
        to = Math.max(to, node.end);
        return;
      }
    }
    if (node.pos <= lineEnd && node.end >= lineStart) ts.forEachChild(node, visit);
  };
  visit(sf);
  return [from, to];
}

function compilerOptions(tsconfig: string | undefined): ts.CompilerOptions {
  const base: ts.CompilerOptions = {
    noEmit: true,
    allowJs: true,
    checkJs: true,
    skipLibCheck: true,
    jsx: ts.JsxEmit.Preserve,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: true,
    resolveJsonModule: false,
    types: [],
    strict: false,
  };
  if (tsconfig === undefined) return base;
  const parsed = ts.parseConfigFileTextToJson('tsconfig.json', tsconfig);
  const raw = (parsed.config as { compilerOptions?: Record<string, unknown> } | undefined)
    ?.compilerOptions;
  if (raw === undefined) return base;
  const kept = Object.fromEntries(KEPT_OPTIONS.filter((k) => k in raw).map((k) => [k, raw[k]]));
  const { options } = ts.convertCompilerOptionsFromJson(kept, CONSUMER_ROOT);
  return { ...base, ...options };
}

/** The file the provider package's bare name stands for: what its `package.json` names, or the usual entry. */
function entryOf(files: ReadonlyMap<string, string>): string | undefined {
  const candidates: string[] = [];
  const manifest = files.get(`${PROVIDER_ROOT}/package.json`);
  if (manifest !== undefined) {
    try {
      const pkg = JSON.parse(manifest) as Record<string, unknown>;
      const dot = (pkg.exports as Record<string, unknown> | undefined)?.['.'] ?? pkg.exports;
      const fromExports =
        typeof dot === 'string'
          ? [dot]
          : typeof dot === 'object' && dot !== null
            ? ['types', 'import', 'default', 'require']
                .map((k) => (dot as Record<string, unknown>)[k])
                .filter((v): v is string => typeof v === 'string')
            : [];
      for (const v of [pkg.source, pkg.types, pkg.typings, ...fromExports, pkg.module, pkg.main])
        if (typeof v === 'string') candidates.push(v);
    } catch {
      // A manifest that is not JSON names nothing; the usual entries are tried below.
    }
  }
  const tries = candidates.flatMap((c) => {
    const clean = path.posix.normalize(c).replace(/^\.\//, '');
    const stem = clean.replace(/\.(?:d\.ts|d\.mts|mjs|cjs|js|jsx|ts|tsx)$/, '');
    const src = stem.replace(/^(?:dist|build|lib|out|esm|cjs)\//, 'src/');
    return [
      clean,
      ...[stem, src].flatMap((s) => ['.ts', '.tsx', '.js', '.jsx'].map((e) => `${s}${e}`)),
    ];
  });
  tries.push('src/index.ts', 'src/index.tsx', 'index.ts', 'index.tsx', 'src/index.js', 'index.js');
  return tries.map((t) => `${PROVIDER_ROOT}/${t}`).find((t) => files.has(t));
}
