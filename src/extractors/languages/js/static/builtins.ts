import path from 'node:path';
import type { EnvVars } from './env.js';
import { literal, opaque, type StaticValue } from './values.js';

const PATH_MODULES: ReadonlySet<string> = new Set([
  'path',
  'node:path',
  'path/posix',
  'node:path/posix',
]);
const URL_MODULES: ReadonlySet<string> = new Set(['url', 'node:url']);

export interface BuiltinCall {
  /** Callee split on dots, e.g. ['path', 'resolve'] or ['resolve']. */
  parts: readonly string[];
  /** Package the first part was imported from. */
  importedFrom: string | undefined;
  args: readonly StaticValue[];
  line: number;
}

export interface BuiltinContext {
  /** Repo-relative directory of the config file. */
  dir: string;
  mode: string;
  env: EnvVars;
}

/**
 * The handful of library calls that configs use to build values, evaluated without running
 * them. Returns `undefined` for anything else, which the evaluator keeps as a `call` value.
 */
export function evaluateBuiltin(call: BuiltinCall, ctx: BuiltinContext): StaticValue | undefined {
  const method = call.parts[call.parts.length - 1];
  const fromPath = call.importedFrom !== undefined && PATH_MODULES.has(call.importedFrom);
  if (fromPath && (method === 'resolve' || method === 'join'))
    return joinPaths(call.args, call.line);
  if (call.parts.join('.') === 'process.cwd') return { type: 'path', path: ctx.dir };
  if (
    method === 'fileURLToPath' &&
    call.importedFrom !== undefined &&
    URL_MODULES.has(call.importedFrom)
  ) {
    const [url] = call.args;
    return url?.type === 'path' ? url : opaque('URL is not a file in this repo', call.line);
  }
  if (method === 'loadEnv' && call.importedFrom === 'vite')
    return viteLoadEnv(call.args, ctx, call.line);
  return undefined;
}

/** `new URL('./src', import.meta.url)`: a path relative to the config file. */
export function urlRelativeToConfig(
  relative: StaticValue | undefined,
  ctx: BuiltinContext,
  line: number,
): StaticValue {
  const value = relative?.type === 'literal' ? relative.value : undefined;
  if (typeof value !== 'string') return opaque('URL path is not a string literal', line);
  return repoPath(path.posix.join(ctx.dir, value), line);
}

function joinPaths(args: readonly StaticValue[], line: number): StaticValue {
  let current: string | undefined;
  for (const arg of args) {
    if (arg.type === 'path') current = arg.path;
    else if (arg.type === 'literal' && typeof arg.value === 'string') {
      // An absolute literal points at the build machine, never at the repo.
      if (path.posix.isAbsolute(arg.value)) return opaque('absolute path outside the repo', line);
      current = current === undefined ? arg.value : path.posix.join(current, arg.value);
    } else return opaque('path built from a runtime value', line);
  }
  return current === undefined ? opaque('empty path', line) : repoPath(current, line);
}

function repoPath(file: string, line: number): StaticValue {
  const normalised = path.posix.normalize(file);
  if (normalised === '..' || normalised.startsWith('../'))
    return opaque('path outside the repo', line);
  return { type: 'path', path: normalised === '' ? '.' : normalised };
}

/** Vite's `loadEnv(mode, dir, prefixes = 'VITE_')`, answered from the repo's `.env` files. */
function viteLoadEnv(args: readonly StaticValue[], ctx: BuiltinContext, line: number): StaticValue {
  const [mode, , prefixArg] = args;
  if (mode?.type !== 'literal' || mode.value !== ctx.mode)
    return opaque('loadEnv for an unknown mode', line);
  const prefixes = prefixList(prefixArg);
  if (prefixes === undefined) return opaque('loadEnv prefixes are not literal', line);
  const entries = new Map<string, StaticValue>();
  for (const [key, value] of ctx.env) {
    if (key !== 'NODE_ENV' && prefixes.some((p) => key.startsWith(p)))
      entries.set(key, literal(value));
  }
  // Variables can also come from the build machine's environment, so missing keys stay unknown.
  return { type: 'object', entries, open: true };
}

function prefixList(arg: StaticValue | undefined): string[] | undefined {
  if (arg === undefined) return ['VITE_'];
  if (arg.type === 'literal' && typeof arg.value === 'string') return [arg.value];
  if (arg.type !== 'array') return undefined;
  const prefixes = arg.items.map((i) =>
    i.type === 'literal' && typeof i.value === 'string' ? i.value : undefined,
  );
  return prefixes.every((p) => p !== undefined) ? prefixes : undefined;
}
