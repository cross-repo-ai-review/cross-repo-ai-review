import type { FileClass } from '../extractors/contracts/file-class.js';
import { classifyFile } from '../extractors/contracts/file-class.js';
import { sharedRegistry } from '../extractors/core/packs.js';

/** Which class a file of a tracked repo is in: its repo and its repo-relative path. */
export type RepoClassifier = (repoId: string, path: string) => FileClass;

/**
 * The classifier for a set of tracked repos: the packs' path rules, plus the end-to-end test
 * directories each repo's own configuration names (`e2eDirs` on its brain version). One place,
 * so the index, impact and the tools classify files the same way.
 */
export function repoClassifier(
  repos: Iterable<{ repoId: string; e2eDirs?: readonly string[] | undefined }>,
): RepoClassifier {
  const dirs = new Map<string, readonly string[]>();
  for (const repo of repos) if (repo.e2eDirs !== undefined) dirs.set(repo.repoId, repo.e2eDirs);
  const rules = sharedRegistry().fileClassRules();
  return (repoId, path) => classifyFile(path, rules, dirs.get(repoId));
}
