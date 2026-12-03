/**
 * Code that does not ship is tagged, not dropped (architecture: Stack detection and
 * extractors). A break in a test, a story or an end-to-end suite is reported as *breaks tests*,
 * below a production break.
 */
export const FILE_CLASSES = ['production', 'test', 'story', 'e2e'] as const;
export type FileClass = (typeof FILE_CLASSES)[number];

export type NonProductionClass = Exclude<FileClass, 'production'>;

/** A language pack's claim that files matching `pattern` are of class `fileClass`. */
export interface FileClassRule {
  readonly fileClass: NonProductionClass;
  /** Tested against the repo-relative POSIX path. */
  readonly pattern: RegExp;
}

// When several rules match, the most specific class wins: a Playwright `*.spec.ts` under
// `e2e/` is an end-to-end suite, not a unit test.
const PRECEDENCE: readonly NonProductionClass[] = ['e2e', 'story', 'test'];

/** How many files of a repo fall in each class; stored on a brain version (architecture: Data model). */
export type FileClassCounts = Record<FileClass, number>;

/**
 * Pure: the same path, rules and directories always give the same class; no file access.
 * `e2eDirs` are directories a repo's own config says its end-to-end tests run from (Playwright's
 * `testDir`), repo-relative without a trailing slash: everything under one is end-to-end.
 */
export function classifyFile(
  path: string,
  rules: readonly FileClassRule[],
  e2eDirs: readonly string[] = [],
): FileClass {
  if (e2eDirs.some((dir) => path === dir || path.startsWith(`${dir}/`))) return 'e2e';
  const matched = new Set(rules.filter((r) => r.pattern.test(path)).map((r) => r.fileClass));
  return PRECEDENCE.find((c) => matched.has(c)) ?? 'production';
}

export function countFileClasses(
  files: Iterable<string>,
  rules: readonly FileClassRule[],
  e2eDirs: readonly string[] = [],
): FileClassCounts {
  const counts: FileClassCounts = { production: 0, test: 0, story: 0, e2e: 0 };
  for (const file of files) counts[classifyFile(file, rules, e2eDirs)] += 1;
  return counts;
}
