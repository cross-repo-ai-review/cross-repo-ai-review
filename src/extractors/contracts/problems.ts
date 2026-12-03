/**
 * Something a scan could not read, parse or understand. Scans never stop on bad input:
 * the problem is reported, the file counts as not fully scanned, and the scan continues.
 */
export interface ScanProblem {
  /** Repo-relative path. */
  path: string;
  message: string;
}

/**
 * How much of the code a scan was given it actually read. `files` are the code files extractors
 * were handed; `notFullyRead` are those among them with a recorded problem (a syntax error,
 * unknown syntax) or that an extractor never reached or lost (a file, time or output budget
 * that ran out, a failed run). Both count distinct files, whatever number of extractors read
 * them. The rest of the repo (images, docs, languages with no extractor) is not in `files`.
 */
export interface ScanCoverage {
  files: number;
  notFullyRead: number;
}
