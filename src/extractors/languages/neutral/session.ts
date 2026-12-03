import { ManifestReader } from '../../contracts/manifest-reader.js';
import type { RepoFiles } from '../../contracts/repo-files.js';

/** Per-scan state of the neutral pack: one reader, so each file is read and parsed once. */
export interface NeutralSession {
  reader: ManifestReader;
}

export function createNeutralSession(repo: RepoFiles): Promise<NeutralSession> {
  return Promise.resolve({ reader: new ManifestReader(repo) });
}
