import path from 'node:path';
import {
  formatLabel,
  matchDependencyRules,
  matchFileRules,
  type Detection,
  type DetectionContext,
  type PackageAnalysis,
  type PackDetection,
  type RepoPackage,
} from '../../../contracts/detection.js';
import type { ManifestReader } from '../../../contracts/manifest-reader.js';
import { baseName, directoryOf, globToRegExp, pathIn } from '../../../contracts/paths.js';
import type { ExtractorName, Language, Runtime } from '../../../contracts/profile.js';
import { globListSchema, npmDependencies, packageJsonSchema, workspaceGlobs } from './npm.js';
import { lockfilesFor } from '../lockfiles/index.js';
import { FEDERATION_CONFIG, FEDERATION_MARKER, JS_FILE_RULES, NPM_RULES } from './rules.js';

const UI_EXTRACTORS: ReadonlySet<ExtractorName> = new Set([
  'react',
  'vue',
  'angular',
  'svelte',
  'web-components',
]);
const NODE_EXTRACTORS: ReadonlySet<ExtractorName> = new Set([
  'http-node',
  'trpc',
  'events',
  'db-schema',
]);
const BROWSER_BUNDLERS: ReadonlySet<string> = new Set([
  'vite',
  'webpack',
  'rspack',
  'rsbuild',
  'parcel',
  'angular-cli',
]);

export const JS_LANGUAGE_EXTENSIONS: Readonly<Record<string, Language>> = {
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  // Single-file components hold script blocks; the parser decides JS or TS per block later.
  '.vue': 'javascript',
  '.svelte': 'javascript',
  '.astro': 'javascript',
};

const NPM_LOCKFILES: readonly [string, string][] = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['package-lock.json', 'npm'],
];

/** The JS pack's part of stack detection: npm manifests, workspaces, bundlers, federation. */
export const jsDetection: PackDetection = {
  languageExtractor: 'js-modules',

  /** npm, Yarn, pnpm and Lerna workspace packages (negated globs exclude). */
  async packageDirs({ files, reader }: DetectionContext): Promise<string[]> {
    const globs: string[] = [];
    if (files.has('package.json')) {
      globs.push(
        ...workspaceGlobs(await reader.validated('package.json', 'json', packageJsonSchema)),
      );
    }
    for (const file of ['pnpm-workspace.yaml', 'lerna.json']) {
      if (!files.has(file)) continue;
      const list = await reader.validated(
        file,
        file.endsWith('.yaml') ? 'yaml' : 'json',
        globListSchema,
      );
      globs.push(...(list?.packages ?? []));
    }
    const include = globs.filter((g) => !g.startsWith('!')).map(globToRegExp);
    const exclude = globs.filter((g) => g.startsWith('!')).map((g) => globToRegExp(g.slice(1)));
    return [...files]
      .filter((f) => baseName(f) === 'package.json')
      .map(directoryOf)
      .filter(
        (dir) =>
          dir !== '.' && include.some((r) => r.test(dir)) && !exclude.some((r) => r.test(dir)),
      );
  },

  async analyse(
    pkg: RepoPackage,
    { files, reader }: DetectionContext,
  ): Promise<PackageAnalysis | undefined> {
    const at = (name: string) => pathIn(pkg.dir, name);
    const manifest = files.has(at('package.json'))
      ? await reader.validated(at('package.json'), 'json', packageJsonSchema)
      : undefined;
    const deps =
      manifest === undefined ? new Map<string, string | undefined>() : npmDependencies(manifest);
    const resolver = await lockfilesFor(reader, files).resolverFor(
      pkg.dir,
      manifest?.packageManager,
    );
    const languages = languagesOf(pkg.files, files.has(at('tsconfig.json')));

    const npmDetections = matchDependencyRules(NPM_RULES, deps, (name) => {
      const range = deps.get(name);
      // The version the lockfile installed, else what the manifest asks for.
      return (range === undefined ? undefined : resolver?.versionOf(name, range)) ?? range;
    });
    const detections = [...npmDetections, ...matchFileRules(JS_FILE_RULES, pkg.files)];
    if (manifest === undefined && languages.length === 0 && detections.length === 0)
      return undefined;

    const bundler = pickBundler(detections);
    const federation =
      detections.find((d) => d.kind === 'federation') ??
      (await builtInFederation(pkg.files, reader, bundler));
    if (federation !== undefined && !detections.includes(federation)) detections.push(federation);

    const hasJs = languages.length > 0;
    const applicable = new Set(detections.flatMap((d) => d.extractors));
    if (hasJs)
      for (const e of ['js-modules', 'http-client', 'env-config', 'browser-shared-state'])
        applicable.add(e);
    if (manifest !== undefined) applicable.add('npm-package');
    if (applicable.has('module-federation') || applicable.has('micro-frontend-runtime')) {
      applicable.add('browser-shared-state');
    }

    const packageManager =
      manifest?.packageManager ?? (hasJs ? lockfileManager(pkg.dir, files) : undefined);
    return {
      languages,
      detections,
      applicable: [...applicable],
      runtimes: runtimesOf(detections, npmDetections, applicable, hasJs, bundler),
      ...(packageManager === undefined ? {} : { packageManager }),
      ...(bundler === undefined ? {} : { bundler: formatLabel(bundler) }),
      ...(federation === undefined ? {} : { federation: formatLabel(federation) }),
    };
  },
};

function languagesOf(files: readonly string[], hasTsconfig: boolean): Language[] {
  const found = new Set<Language>(hasTsconfig ? ['typescript'] : []);
  for (const file of files) {
    const language = JS_LANGUAGE_EXTENSIONS[path.posix.extname(file)];
    if (language !== undefined) found.add(language);
  }
  return [...found].sort();
}

/** Prefers a bundler named in the manifest (it has a version) over one known only from a config file. */
function pickBundler(detections: readonly Detection[]): Detection | undefined {
  const bundlers = detections.filter((d) => d.kind === 'bundler');
  return [...bundlers].sort(
    (a, b) =>
      Number(b.version !== undefined) - Number(a.version !== undefined) || b.priority - a.priority,
  )[0];
}

/** Webpack, Rspack and Rsbuild ship Module Federation built in; only the config text reveals it. */
async function builtInFederation(
  files: readonly string[],
  reader: ManifestReader,
  bundler: Detection | undefined,
): Promise<Detection | undefined> {
  for (const file of files.filter((f) => FEDERATION_CONFIG.test(baseName(f)))) {
    const text = await reader.text(file);
    if (text !== undefined && FEDERATION_MARKER.test(text)) {
      const label = bundler?.label ?? baseName(file).split('.')[0] ?? 'webpack';
      return {
        label,
        version: bundler?.version,
        kind: 'federation',
        extractors: ['module-federation'],
        priority: 0,
      };
    }
  }
  return undefined;
}

function runtimesOf(
  detections: readonly Detection[],
  npmDetections: readonly Detection[],
  applicable: ReadonlySet<ExtractorName>,
  hasJs: boolean,
  bundler: Detection | undefined,
): Runtime[] {
  const runtimes = new Set<Runtime>();
  const browser =
    [...applicable].some((e) => UI_EXTRACTORS.has(e)) ||
    detections.some((d) => d.kind === 'federation') ||
    (bundler !== undefined && BROWSER_BUNDLERS.has(bundler.label));
  if (browser) runtimes.add('browser');
  // Only npm dependencies say "Node": Python services share the event and database extractors.
  const nodeService = npmDetections.some((d) => d.extractors.some((e) => NODE_EXTRACTORS.has(e)));
  if (nodeService || (hasJs && !browser)) runtimes.add('node');
  return [...runtimes].sort();
}

/** A lockfile counts only for its own ecosystem, so a Python package in a JS monorepo is not "npm". */
function lockfileManager(dir: string, files: ReadonlySet<string>): string | undefined {
  return NPM_LOCKFILES.find(([file]) => files.has(pathIn(dir, file)) || files.has(file))?.[1];
}
