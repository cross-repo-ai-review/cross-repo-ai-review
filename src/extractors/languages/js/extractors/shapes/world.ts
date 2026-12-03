import ts from 'typescript';
import type { ImportResolver } from '../../parse/resolve.js';
import { collectImports, type ImportBinding } from '../modules/imports.js';
import { memberFunction } from './members.js';

/** A function a route or a call can name: a declaration, an arrow or function expression, or a method of a class or object. */
export type FunctionNode =
  ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression | ts.MethodDeclaration;

/** How many function calls the shape readers follow, from where a body is read or sent. */
export const MAX_HOPS = 5;

/** Functions of one file by name, so a call or a route can name its function. */
export function collectFunctions(sf: ts.SourceFile): Map<string, FunctionNode> {
  const found = new Map<string, FunctionNode>();
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name !== undefined) found.set(node.name.text, node);
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
    )
      found.set(node.name.text, node.initializer);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/** The name a function is known by: its own, or the variable an arrow or function expression is kept in. */
export function nameOf(fn: FunctionNode): string | undefined {
  if (ts.isFunctionDeclaration(fn)) return fn.name?.text;
  if (ts.isMethodDeclaration(fn)) return ts.isIdentifier(fn.name) ? fn.name.text : undefined;
  const holder = fn.parent;
  // `const get = () => …`, `{ get: () => … }`, and a class field `get = () => …`.
  if (
    (ts.isVariableDeclaration(holder) ||
      ts.isPropertyAssignment(holder) ||
      ts.isPropertyDeclaration(holder)) &&
    ts.isIdentifier(holder.name)
  )
    return holder.name.text;
  return undefined;
}

export interface Call {
  file: string;
  call: ts.CallExpression;
}

/**
 * Every parsed file of a package, with what the shape readers ask across them: the function a name
 * stands for (declared in the file or imported from another), and the calls that reach a function.
 * Nothing is run and nothing outside the package is read.
 */
export class World {
  private readonly functions = new Map<string, Map<string, FunctionNode>>();
  private readonly imports = new Map<string, Map<string, ImportBinding>>();
  private calls: Map<string, Call[]> | undefined;

  constructor(
    readonly sources: ReadonlyMap<string, ts.SourceFile>,
    private readonly resolver: ImportResolver,
  ) {}

  functionsOf(file: string): ReadonlyMap<string, FunctionNode> {
    let found = this.functions.get(file);
    if (found === undefined) {
      const sf = this.sources.get(file);
      found = sf === undefined ? new Map() : collectFunctions(sf);
      this.functions.set(file, found);
    }
    return found;
  }

  importsOf(file: string): ReadonlyMap<string, ImportBinding> {
    let found = this.imports.get(file);
    if (found === undefined) {
      const sf = this.sources.get(file);
      found = new Map(
        sf === undefined ? [] : collectImports(sf).bindings.map((b) => [b.local, b] as const),
      );
      this.imports.set(file, found);
    }
    return found;
  }

  /** The file an import specifier of `from` stands for, when it is one of the package's. */
  fileOf(specifier: string, from: string): string | undefined {
    const target = this.resolver.resolve(specifier, from);
    return target.kind === 'file' && this.sources.has(target.file) ? target.file : undefined;
  }

  /**
   * The function a callee stands for: `name(…)` declared in `file` or imported into it, or
   * `ns.name(…)` through a namespace or default import of another file.
   */
  functionFor(file: string, callee: ts.Expression): { file: string; fn: FunctionNode } | undefined {
    const own = this.functionsOf(file);
    if (ts.isIdentifier(callee)) {
      const local = own.get(callee.text);
      if (local !== undefined) return { file, fn: local };
      const binding = this.importsOf(file).get(callee.text);
      return binding === undefined
        ? undefined
        : this.exported(file, binding, binding.namespace ? 'default' : binding.name);
    }
    if (ts.isPropertyAccessExpression(callee)) {
      if (ts.isIdentifier(callee.expression)) {
        const binding = this.importsOf(file).get(callee.expression.text);
        if (binding !== undefined && binding.namespace)
          return this.exported(file, binding, callee.name.text);
        // A default import is a module of functions, or an object or instance (below).
        if (binding?.name === 'default') {
          const fn = this.exported(file, binding, callee.name.text);
          if (fn !== undefined) return fn;
        }
      }
      // `service.find(…)`, `this.repo.save(…)`, `Orders.handle(…)`: a method of an object, instance or class.
      return memberFunction(this, file, callee);
    }
    return undefined;
  }

  private exported(
    from: string,
    binding: ImportBinding,
    name: string,
  ): { file: string; fn: FunctionNode } | undefined {
    const target = this.fileOf(binding.specifier, from);
    if (target === undefined) return undefined;
    const fn = this.functionsOf(target).get(name);
    return fn === undefined ? undefined : { file: target, fn };
  }

  /**
   * The calls, in any file, that reach the function `name` declared in `file`. Given `fn`, and
   * `fn` is a method or a function held by an object or class (`api.get`), only calls whose
   * receiver resolves to it count: other objects share the name (`headers.get`, `build.query`).
   */
  callersOf(file: string, name: string, fn?: FunctionNode): Call[] {
    const index = (this.calls ??= this.indexCalls());
    const member =
      fn !== undefined && !ts.isFunctionDeclaration(fn) && !ts.isVariableDeclaration(fn.parent);
    return (index.get(name) ?? []).filter(({ file: from, call }) => {
      if (member) {
        const callee = call.expression;
        return (
          ts.isPropertyAccessExpression(callee) && memberFunction(this, from, callee)?.fn === fn
        );
      }
      if (from === file) return true;
      const callee = call.expression;
      const bound = ts.isIdentifier(callee)
        ? this.importsOf(from).get(callee.text)
        : ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)
          ? this.importsOf(from).get(callee.expression.text)
          : undefined;
      return bound !== undefined && this.fileOf(bound.specifier, from) === file;
    });
  }

  /** Calls by the last name of the callee (`createInvoice(…)`, `client.createInvoice(…)`). */
  private indexCalls(): Map<string, Call[]> {
    const index = new Map<string, Call[]>();
    for (const [file, sf] of this.sources) {
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node)) {
          const callee = node.expression;
          const name = ts.isIdentifier(callee)
            ? callee.text
            : ts.isPropertyAccessExpression(callee)
              ? callee.name.text
              : undefined;
          if (name !== undefined)
            index.set(name, [...(index.get(name) ?? []), { file, call: node }]);
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }
    return index;
  }
}
