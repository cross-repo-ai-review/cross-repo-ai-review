import { ManifestReader } from '../../contracts/manifest-reader.js';
import type { RepoFiles } from '../../contracts/repo-files.js';
import { bundlerAliases, mergeAliases } from './config/aliases.js';
import { evaluateBundlerConfigs, type BundlerConfig } from './config/bundler-config.js';
import { ImportResolver } from './parse/resolve.js';
import { JsSources } from './parse/sources.js';
import { loadTsconfigAliases } from './parse/tsconfig.js';

/**
 * Per-scan state shared by every JS extractor: each file is parsed once, configs are
 * evaluated once, and imports resolve through tsconfig and bundler aliases.
 */
export interface JsSession {
  sources: JsSources;
  resolver: ImportResolver;
  reader: ManifestReader;
  configs: readonly BundlerConfig[];
}

export async function createJsSession(repo: RepoFiles): Promise<JsSession> {
  const reader = new ManifestReader(repo);
  const sources = new JsSources(repo);
  const tsconfigAliases = await loadTsconfigAliases(repo.files, reader);
  const configs = await evaluateBundlerConfigs(sources, reader);
  // tsconfig paths first: TypeScript and most bundler setups agree, and tsconfig is the spec.
  const resolver = new ImportResolver(
    repo.files,
    mergeAliases(tsconfigAliases, bundlerAliases(configs)),
  );
  return { sources, resolver, reader, configs };
}
