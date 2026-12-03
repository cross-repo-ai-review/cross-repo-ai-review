import path from 'node:path';
import { parseEnv } from 'node:util';
import type { ManifestReader } from '../../../contracts/manifest-reader.js';

export type EnvVars = ReadonlyMap<string, string>;

/**
 * Reads the `.env` files a bundler would load for `mode`, from `dir`, in Vite's order: later
 * files override earlier ones. `${NAME}` references are expanded as Vite does.
 */
export async function loadEnvFiles(
  dir: string,
  mode: string,
  files: ReadonlySet<string>,
  reader: ManifestReader,
): Promise<EnvVars> {
  const vars = new Map<string, string>([['NODE_ENV', mode]]);
  for (const name of ['.env', '.env.local', `.env.${mode}`, `.env.${mode}.local`]) {
    const file = dir === '.' ? name : path.posix.join(dir, name);
    if (!files.has(file)) continue;
    const text = await reader.text(file);
    if (text === undefined) continue;
    for (const [key, value] of Object.entries(parseEnv(text))) {
      if (value !== undefined) vars.set(key, value);
    }
  }
  for (const [key, value] of vars) vars.set(key, expand(value, vars));
  return vars;
}

function expand(value: string, vars: ReadonlyMap<string, string>): string {
  return value.replace(/\$\{(\w+)\}|\$(\w+)/g, (match, braced?: string, bare?: string) => {
    const name = braced ?? bare ?? '';
    return vars.get(name) ?? match;
  });
}
