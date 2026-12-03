import ts from 'typescript';
import { hasLiteral, type UrlTemplate } from '../../../../contracts/url-template.js';
import { MAX_HOPS, nameOf, type Call, type FunctionNode, type World } from '../shapes/world.js';
import type { ParameterizedUrl } from './calls.js';
import { urlOf, type Constants } from './url.js';

/** One URL a helper is asked for, and the calls that ask: from the helper's own caller outward. */
export interface ResolvedUrl {
  url: UrlTemplate;
  /** The callers, innermost first; the last is the one that writes the path. */
  chain: Call[];
}

/**
 * The URLs a request helper is called for. A request made as `fetch(BASE + path)` in a function
 * `getJson(path)` is, for each caller, the endpoint that caller names: `getJson('/orders/1')` is
 * `GET /api/orders/1`. The values come from what the callers pass, as the body fields of a call
 * already do (architecture: `http-client` 1.3.0), read the same way as the URL of a direct call
 * (literals, templates, `+`, constants and env vars). A caller that is itself a helper, whose
 * argument is one of its own parameters, is followed to its callers, up to `MAX_HOPS` calls away.
 * A caller whose argument cannot be read gives nothing, and a URL with no literal part is dropped.
 */
export function resolveThroughCallers(
  via: ParameterizedUrl,
  file: string,
  world: World,
  constantsOf: (file: string) => Constants,
): ResolvedUrl[] {
  // The helper's own use stays unless the callers tell more than it does: a URL that names more
  // of the path than the helper writes (`/api/orders/1` for `/api{path}`). One that only renames a
  // placeholder, or repeats the helper's URL from the caller's line, adds nothing.
  const own = literalOf(via.asWritten?.text ?? '');
  return resolve(via.fn, file, via.used, via.evaluate, world, constantsOf, 1, []).filter(
    (r) => hasLiteral(r.url) && literalOf(r.url.text).length > own.length,
  );
}

/** The text of a URL template without its placeholders. */
const literalOf = (text: string): string => text.replace(/\{[^{}]*\}/g, '');

type Evaluate = (bindings: Constants) => UrlTemplate | undefined;

function resolve(
  fn: FunctionNode,
  file: string,
  used: ReadonlySet<string>,
  evaluate: Evaluate,
  world: World,
  constantsOf: (file: string) => Constants,
  depth: number,
  chain: readonly Call[],
): ResolvedUrl[] {
  const name = nameOf(fn);
  if (name === undefined) return [];
  const out: ResolvedUrl[] = [];
  for (const caller of world.callersOf(file, name, fn)) {
    // A function that calls itself, or two that call each other, are not followed round again.
    if (chain.some((c) => c.call === caller.call)) continue;
    const here = constantsOf(caller.file);
    const outer = enclosingFunction(caller.call);
    const outerParams = new Set(
      (outer?.parameters ?? []).flatMap((p) => (ts.isIdentifier(p.name) ? [p.name.text] : [])),
    );
    // What the caller passes for each parameter the URL uses: read as written (an unknown name in
    // it stays a placeholder), and, when it uses a parameter of the caller's own function, what
    // that function's callers pass instead.
    const direct = new Map<string, UrlTemplate>();
    const deeper: { param: string; arg: ts.Expression }[] = [];
    const names = new Set<string>();
    let readable = true;
    for (const [i, p] of fn.parameters.entries()) {
      if (!ts.isIdentifier(p.name) || !used.has(p.name.text)) continue;
      const arg = caller.call.arguments[i];
      if (arg === undefined) continue;
      const through = identifiersIn(arg).filter((n) => outerParams.has(n));
      const value = urlOf(arg, here);
      if (value !== undefined) direct.set(p.name.text, value);
      if (through.length > 0) {
        deeper.push({ param: p.name.text, arg });
        for (const n of through) names.add(n);
      } else if (value === undefined) readable = false;
    }
    if (!readable) continue;
    const next = [...chain, caller];
    const outward =
      deeper.length === 0 || outer === undefined || depth >= MAX_HOPS
        ? []
        : resolve(
            outer,
            caller.file,
            names,
            (outerBindings) => {
              const merged = new Map(direct);
              for (const { param, arg } of deeper) {
                const value = urlOf(arg, new Map([...here, ...outerBindings]));
                if (value === undefined) return undefined;
                merged.set(param, value);
              }
              return evaluate(merged);
            },
            world,
            constantsOf,
            depth + 1,
            next,
          );
    if (outward.length > 0) {
      out.push(...outward);
      continue;
    }
    // Nothing further out names it: the URL as this caller writes it, placeholders and all.
    const url = evaluate(direct);
    if (url !== undefined) out.push({ url, chain: next });
  }
  return out;
}

/** The names of the identifiers an expression uses. */
function identifiersIn(expr: ts.Expression): string[] {
  const found: string[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isIdentifier(n)) found.push(n.text);
    ts.forEachChild(n, visit);
  };
  visit(expr);
  return found;
}

function enclosingFunction(node: ts.Node): FunctionNode | undefined {
  let n = node.parent;
  while (!ts.isSourceFile(n)) {
    if (
      ts.isFunctionDeclaration(n) ||
      ts.isArrowFunction(n) ||
      ts.isFunctionExpression(n) ||
      ts.isMethodDeclaration(n)
    )
      return n;
    n = n.parent;
  }
  return undefined;
}
