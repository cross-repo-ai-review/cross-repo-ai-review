import path from 'node:path';
import ts from 'typescript';
import { z } from 'zod';
import type { ManifestReader } from '../../../contracts/manifest-reader.js';

export interface PathAlias {
  /** Import pattern with at most one `*`, e.g. `@/*` or `~utils`. */
  pattern: string;
  /** Repo-relative targets with at most one `*`, tried in order. */
  targets: string[];
}

/** Aliases that apply to files under each directory ('.' is the repo root). */
export type AliasesByDir = Map<string, PathAlias[]>;

interface Located<T> {
  value: T;
  /** Directory of the config file that declared the value. */
  dir: string;
}

interface PathOptions {
  baseUrl?: Located<string>;
  paths?: Located<Record<string, string[]>>;
}

const configSchema = z.object({
  extends: z.union([z.string(), z.array(z.string())]).optional(),
  compilerOptions: z
    .object({
      baseUrl: z.string().optional(),
      paths: z.record(z.string(), z.array(z.string())).optional(),
    })
    .optional(),
});

const CONFIG_NAMES = ['tsconfig.json', 'jsconfig.json'];
const MAX_EXTENDS_DEPTH = 10;

/**
 * Reads `paths` and `baseUrl` from every tsconfig.json / jsconfig.json in the repo, following
 * `extends` the way TypeScript does: a child overrides its parent, and `paths` resolve against
 * `baseUrl` if set, otherwise against the config that declared them.
 */
export async function loadTsconfigAliases(
  files: ReadonlySet<string>,
  reader: ManifestReader,
): Promise<AliasesByDir> {
  const aliases: AliasesByDir = new Map();
  // CONFIG_NAMES order makes tsconfig.json win over a jsconfig.json in the same directory.
  const configs = CONFIG_NAMES.flatMap((name) =>
    [...files].filter((f) => path.posix.basename(f) === name).sort(),
  );
  for (const config of configs) {
    const dir = path.posix.dirname(config);
    if (aliases.has(dir)) continue;
    const options = await readPathOptions(config, files, reader, new Set());
    aliases.set(dir, toAliases(options));
  }
  return aliases;
}

async function readPathOptions(
  file: string,
  files: ReadonlySet<string>,
  reader: ManifestReader,
  seen: Set<string>,
): Promise<PathOptions> {
  if (seen.has(file) || seen.size >= MAX_EXTENDS_DEPTH) return {};
  seen.add(file);
  const text = await reader.text(file);
  if (text === undefined) return {};
  // The compiler types this result as `any`; it is narrowed by the schema straight away.
  let result: { config?: unknown; error?: ts.Diagnostic };
  try {
    result = ts.parseConfigFileTextToJson(file, text);
  } catch (error) {
    // A config nested far beyond any real one runs the parser out of stack: it costs this file only.
    if (!(error instanceof RangeError)) throw error;
    reader.problems.push({ path: file, message: 'Skipped: nested too deeply to read' });
    return {};
  }
  const parsed = configSchema.safeParse(result.config);
  if (result.error !== undefined || !parsed.success) {
    reader.problems.push({ path: file, message: 'Could not read compiler options' });
    return {};
  }
  const dir = path.posix.dirname(file);
  const parents =
    typeof parsed.data.extends === 'string' ? [parsed.data.extends] : (parsed.data.extends ?? []);
  let merged: PathOptions = {};
  for (const parent of parents) {
    // Package bases (e.g. `@tsconfig/node24`) are not installed during scans and never hold
    // project paths, so only configs inside the repo are followed.
    if (!parent.startsWith('.')) continue;
    const parentFile = withJsonExtension(path.posix.normalize(path.posix.join(dir, parent)));
    if (files.has(parentFile))
      merged = { ...merged, ...(await readPathOptions(parentFile, files, reader, seen)) };
  }
  const own = parsed.data.compilerOptions;
  return {
    ...merged,
    ...(own?.baseUrl === undefined ? {} : { baseUrl: { value: own.baseUrl, dir } }),
    ...(own?.paths === undefined ? {} : { paths: { value: own.paths, dir } }),
  };
}

function toAliases({ baseUrl, paths }: PathOptions): PathAlias[] {
  const base = baseUrl === undefined ? paths?.dir : path.posix.join(baseUrl.dir, baseUrl.value);
  if (base === undefined) return [];
  const aliases = Object.entries(paths?.value ?? {}).map(([pattern, targets]) => ({
    pattern,
    targets: targets.map((t) => path.posix.normalize(path.posix.join(base, t))).filter(insideRepo),
  }));
  // A baseUrl alone makes bare imports resolve against it before falling back to packages.
  if (baseUrl !== undefined)
    aliases.push({ pattern: '*', targets: [path.posix.join(base, '*')].filter(insideRepo) });
  return aliases;
}

function withJsonExtension(file: string): string {
  return file.endsWith('.json') ? file : `${file}.json`;
}

function insideRepo(file: string): boolean {
  return file !== '..' && !file.startsWith('../') && !path.posix.isAbsolute(file);
}
