import { ManifestReader } from '../../contracts/manifest-reader.js';
import type { RepoFiles } from '../../contracts/repo-files.js';
import { PythonSources } from './sources.js';
import { pythonParser } from './parser.js';

/** Per-scan state of the Python pack: every file parsed once and shared by its extractors. */
export interface PythonSession {
  sources: PythonSources;
  /** Manifests and lockfiles: small text files read and parsed once, with problems recorded. */
  reader: ManifestReader;
}

export function createPythonSession(repo: RepoFiles): Promise<PythonSession> {
  return Promise.resolve({
    sources: new PythonSources(repo, pythonParser),
    reader: new ManifestReader(repo),
  });
}
