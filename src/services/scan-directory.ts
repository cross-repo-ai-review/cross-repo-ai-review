import type { StackProfile } from '../extractors/contracts/profile.js';
import { sharedRegistry } from '../extractors/core/packs.js';
import type { PipelineResult } from '../extractors/core/pipeline-types.js';
import { runExtractors } from '../extractors/core/pipeline.js';
import { openRepo } from '../extractors/core/repo-files.js';
import { buildNameIndex } from '../extractors/core/names.js';
import { classifyFile } from '../extractors/contracts/file-class.js';
import { detectRepoStack } from '../extractors/detect/detect.js';
import { identityFromConfig } from '../config/repo-identity.js';
import { MAX_REPO_CONFIG_BYTES, parseRepoConfig, REPO_CONFIG_FILE } from '../config/repo-file.js';

export interface ScannedDirectory {
  profile: StackProfile;
  result: PipelineResult;
}

/** Detects the stack of a checked-out repo and runs the extractors that apply to it. */
export async function scanDirectory(repoId: string, dir: string): Promise<ScannedDirectory> {
  const repo = await openRepo(dir);
  const registry = sharedRegistry();
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: registry.availableExtractors(),
    registry,
  });
  // A missing, unreadable or invalid config file is not a failed scan: it just declares nothing.
  const file = repo.files.has(REPO_CONFIG_FILE)
    ? await repo.read(REPO_CONFIG_FILE, MAX_REPO_CONFIG_BYTES)
    : undefined;
  const parsed = file?.ok === true ? parseRepoConfig(file.text) : undefined;
  const extractorOptions = parsed?.ok === true ? parsed.config.extractors : undefined;
  const result = await runExtractors({
    repoId,
    repo,
    profile,
    registry,
    ...(extractorOptions === undefined ? {} : { extractorOptions }),
  });
  const identity = file?.ok === true ? identityFromConfig(file.text) : undefined;
  // The names of the repo's own shipped files, for the name search.
  const rules = registry.fileClassRules();
  const names = await buildNameIndex(repo, (p) => classifyFile(p, rules, result.e2eDirs));
  return {
    profile,
    result: { ...result, names, ...(identity === undefined ? {} : { identity }) },
  };
}
