import path from 'node:path';
import type { ManifestReader } from '../../../contracts/manifest-reader.js';
import { loadEnvFiles } from '../static/env.js';
import { StaticEvaluator } from '../static/evaluate.js';
import { callValue } from '../static/operators.js';
import { literal, objectOf, opaque, type StaticValue } from '../static/values.js';
import type { JsSources } from '../parse/sources.js';

export type BundlerTool =
  'vite' | 'webpack' | 'rspack' | 'rsbuild' | 'next' | 'native' | 'runtime' | 'manifest';

/** Remote entries and other settings differ by mode, so every config is read once per mode. */
export const CONFIG_MODES = ['development', 'production'] as const;
export type ConfigMode = (typeof CONFIG_MODES)[number];

export interface BundlerConfig {
  /** Repo-relative path of the config file. */
  file: string;
  tool: BundlerTool;
  mode: ConfigMode;
  /** What the file exports for this mode, evaluated without running it. */
  value: StaticValue;
  /**
   * Federation plugin calls found anywhere in the file, also inside functions, evaluated in
   * place. Next.js adds `NextFederationPlugin` in a `webpack(config)` hook, and the Module
   * Federation runtime is called from application code.
   */
  pluginCalls: StaticValue[];
}

// Plugin constructors and factories whose options object is a federation config.
const FEDERATION_CALLEE =
  /(^|\.)(federation|ModuleFederationPlugin|NextFederationPlugin|pluginModuleFederation|withNativeFederation)$/;
// The Module Federation runtime, called from application code instead of a bundler config.
const RUNTIME_PACKAGE =
  /^(?:@module-federation\/(?:runtime|enhanced\/runtime)|@angular-architects\/native-federation(?:\/.*)?|@softarc\/native-federation(?:-runtime)?(?:\/.*)?)$/;
const RUNTIME_CALLEE = /^(init|createInstance|registerRemotes|initFederation)$/;
/** Native Federation's remotes manifest, which the app loads with `initFederation('…')`. */
const MANIFEST_FILE = /^federation\.manifest(\.[\w-]+)?\.json$/;
const NATIVE_RUNTIME_TEXT = /@angular-architects\/native-federation|@softarc\/native-federation/;

/** A call into the Module Federation runtime that declares remotes (`init`, `registerRemotes`). */
export function isRuntimeCall(callee: string, importedFrom: string | undefined): boolean {
  return (
    importedFrom !== undefined && RUNTIME_PACKAGE.test(importedFrom) && RUNTIME_CALLEE.test(callee)
  );
}

/** `singleSpaDefaults({ orgName, projectName })` of a single-spa application's webpack config. */
export function isSingleSpaConfigCall(callee: string): boolean {
  return /(^|\.)singleSpaDefaults$/.test(callee);
}

/** Whether a call is a federation plugin or a runtime call that declares remotes. */
export function isFederationCall(callee: string, importedFrom: string | undefined): boolean {
  return FEDERATION_CALLEE.test(callee) || isRuntimeCall(callee, importedFrom);
}

const CONFIG_FILE = /^(vite|webpack|rspack|rsbuild|next|federation)\.config\.[cm]?[jt]s$/;

/** Finds every Vite, webpack, Rspack and Rsbuild config in the repo and evaluates it per mode. */
export async function evaluateBundlerConfigs(
  sources: JsSources,
  reader: ManifestReader,
): Promise<BundlerConfig[]> {
  const configs: BundlerConfig[] = [];
  for (const file of sources.jsFiles()) {
    const parsed = await sources.get(file);
    if (parsed === undefined) continue;
    const match = CONFIG_FILE.exec(path.posix.basename(file))?.[1];
    const named = (match === 'federation' ? 'native' : match) as BundlerTool | undefined;
    // Application code that calls the Module Federation runtime is read like a config.
    const tool =
      named ??
      (/@module-federation\/(?:enhanced\/)?runtime/.test(parsed.sourceFile.text) ||
      NATIVE_RUNTIME_TEXT.test(parsed.sourceFile.text)
        ? 'runtime'
        : undefined);
    if (tool === undefined) continue;
    const dir = path.posix.dirname(file);
    for (const mode of CONFIG_MODES) {
      const env = await loadEnvFiles(dir, mode, sources.files, reader);
      const evaluator = new StaticEvaluator(parsed.sourceFile, { dir, mode, env });
      const value = tool === 'runtime' ? opaque('application code', 1) : evaluator.exported();
      configs.push({
        file,
        tool,
        mode,
        value,
        pluginCalls: evaluator.pluginCalls(
          (callee, from) => isFederationCall(callee, from) || isSingleSpaConfigCall(callee),
        ),
      });
    }
  }
  for (const file of [...sources.files].sort()) {
    if (!MANIFEST_FILE.test(path.posix.basename(file))) continue;
    const remotes = await readManifest(file, reader);
    if (remotes === undefined) continue;
    // The manifest is what `initFederation('federation.manifest.json')` loads: its remotes.
    const call = callValue(
      'initFederation',
      '@angular-architects/native-federation',
      false,
      [remotes],
      1,
    );
    for (const mode of CONFIG_MODES)
      configs.push({
        file,
        tool: 'manifest',
        mode,
        value: opaque('manifest', 1),
        pluginCalls: [call],
      });
  }
  return configs;
}

/** `{ "mfe1": "http://localhost:3000/remoteEntry.json" }` as a static object; anything else is skipped. */
async function readManifest(
  file: string,
  reader: ManifestReader,
): Promise<StaticValue | undefined> {
  const text = await reader.text(file);
  if (text === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
  const entries: Record<string, StaticValue> = {};
  for (const [name, url] of Object.entries(parsed)) {
    if (typeof url === 'string') entries[name] = literal(url);
  }
  return objectOf(entries);
}
