import { z } from 'zod';
import type { ValidExtractOutput } from './contract.js';
import type { PackDetection } from './detection.js';
import { PluginDefinitionError } from './errors.js';
import type { FileClassRule } from './file-class.js';
import type { ExtractorName, Language, PackageProfile } from './profile.js';
import type { RepoFiles } from './repo-files.js';

/**
 * The extractor SDK (architecture: Extensibility and versioning;).
 * `SDK_VERSION` is what packs are written against; the core runs every version listed in
 * `SUPPORTED_SDK_VERSIONS` (the current one and the previous one).
 */
export const SDK_VERSION = 1;
export const SUPPORTED_SDK_VERSIONS: readonly number[] = [1];

/** A framework version range handled by one dialect, e.g. `svelte >=5 → runes`. */
export interface VersionSupport {
  framework: string;
  range: string;
  dialect: string;
}

export interface SyntaxIssue {
  line: number;
  column: number;
  message: string;
}

/** A toolchain behind a stable interface, so it can be upgraded or run side by side. */
export interface ParserAdapter<Tree = unknown> {
  readonly id: string;
  /** Part of every cache key: a parser upgrade never reuses old trees. */
  readonly version: string;
  readonly extensions: readonly string[];
  /**
   * Parses one file. A parser that runs in another process (the Python sidecar) answers with a
   * promise, so the answer may be either; a parser in this process may still answer at once.
   */
  parse(file: string, text: string): ParseResult<Tree> | Promise<ParseResult<Tree>>;
}

export interface ParseResult<Tree> {
  tree: Tree;
  issues: SyntaxIssue[];
}

export interface ExtractInput {
  package: PackageProfile;
  /** The package's files that this extractor's pack claims. */
  files: readonly string[];
}

export interface ExtractContext<Session> {
  /** Read-only access to the repo; the only file access an extractor has. */
  repo: RepoFiles;
  /** Shared per-scan state of the pack, such as parsed files and the import resolver. */
  session: Session;
  /** Aborted when the extractor's time budget runs out; long loops must check it. */
  signal: AbortSignal;
  /**
   * The extractor's own block of the repo's `.cross-repo-ai-review.yml` (`extractors.<name>`), read
   * by the scan from the scanned commit. Untrusted: the config parser only checks the keys that name
   * files, so an extractor validates what it reads. Omitted when the repo declares none.
   */
  options?: Readonly<Record<string, unknown>>;
}

/**
 * What an extractor returns, typed by the versioned schemas in `contract.ts`. The core still
 * validates it at run time: a type does not protect against a buggy or hostile plugin.
 */
export type ExtractOutput = ValidExtractOutput;

export interface ExtractorManifest<Session = unknown> {
  readonly name: ExtractorName;
  /** Semantic version of what it outputs; any change invalidates its cache entries. */
  readonly version: string;
  readonly sdkVersion: number;
  readonly supports: readonly VersionSupport[];
  detect(pkg: PackageProfile): boolean;
  extract(input: ExtractInput, context: ExtractContext<Session>): Promise<ExtractOutput>;
}

export interface LanguagePack<Session = unknown> {
  readonly id: string;
  readonly version: string;
  readonly sdkVersion: number;
  readonly languages: readonly Language[];
  /** Extensions this pack claims; several packs may claim the same one. */
  readonly extensions: readonly string[];
  readonly detection: PackDetection;
  readonly parsers: readonly ParserAdapter[];
  /** Test, story and end-to-end conventions of this language; omitted when it has none. */
  readonly fileClasses?: readonly FileClassRule[];
  /**
   * Directories this repo's own configuration says its end-to-end tests run from, repo-relative,
   * read without running anything (Playwright's `testDir`). Omitted when the language has none.
   */
  readonly e2eDirs?: (repo: RepoFiles) => Promise<readonly string[]>;
  readonly extractors: readonly ExtractorManifest<Session>[];
  /** Builds the pack's shared per-scan state; packs without extractors may omit it. */
  createSession?(repo: RepoFiles): Promise<Session>;
}

const NAME = /^[a-z][a-z0-9-]*$/;
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const EXTENSION = /^\.[A-Za-z0-9]+$/;

const sdkVersion = z
  .number()
  .int()
  .refine((v) => SUPPORTED_SDK_VERSIONS.includes(v), {
    message: `sdkVersion must be one of ${SUPPORTED_SDK_VERSIONS.join(', ')}`,
  });

const extractorSchema = z.object({
  name: z.string().regex(NAME, 'name must be lower-case kebab-case'),
  version: z.string().regex(SEMVER, 'version must be a semantic version'),
  sdkVersion,
  supports: z.array(
    z.object({
      framework: z.string().min(1),
      range: z.string().min(1),
      dialect: z.string().regex(NAME, 'dialect must be lower-case kebab-case'),
    }),
  ),
});

const packSchema = z.object({
  id: z.string().regex(NAME, 'id must be lower-case kebab-case'),
  version: z.string().regex(SEMVER, 'version must be a semantic version'),
  sdkVersion,
  languages: z.array(z.string().regex(NAME, 'languages must be lower-case kebab-case')),
  extensions: z.array(z.string().regex(EXTENSION, 'extensions look like ".ts"')),
  parsers: z.array(z.object({ id: z.string().regex(NAME), version: z.string().min(1) })),
});

function issuesOf(error: z.ZodError): string[] {
  return error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`);
}

function duplicates(values: readonly string[]): string[] {
  return [...new Set(values.filter((v, i) => values.indexOf(v) !== i))];
}

/** Validates an extractor manifest; throws `PluginDefinitionError` listing every problem. */
export function defineExtractor<Session>(
  manifest: ExtractorManifest<Session>,
): ExtractorManifest<Session> {
  const parsed = extractorSchema.safeParse(manifest);
  if (!parsed.success)
    throw new PluginDefinitionError(`extractor ${manifest.name}`, issuesOf(parsed.error));
  const keys = manifest.supports.map((s) => `${s.framework} ${s.range}`);
  const repeated = duplicates(keys);
  if (repeated.length > 0) {
    throw new PluginDefinitionError(`extractor ${manifest.name}`, [
      `supports repeats: ${repeated.join(', ')}`,
    ]);
  }
  return Object.freeze(manifest);
}

/** Validates a language pack and all its extractors; throws `PluginDefinitionError`. */
export function defineLanguagePack<Session>(pack: LanguagePack<Session>): LanguagePack<Session> {
  const parsed = packSchema.safeParse(pack);
  const issues = parsed.success ? [] : issuesOf(parsed.error);
  for (const [what, values] of [
    ['extensions', pack.extensions],
    ['extractor names', pack.extractors.map((e) => e.name)],
    ['parser ids', pack.parsers.map((p) => p.id)],
  ] as const) {
    const repeated = duplicates(values);
    if (repeated.length > 0) issues.push(`duplicate ${what}: ${repeated.join(', ')}`);
  }
  if (pack.extractors.length > 0 && pack.createSession === undefined) {
    issues.push('a pack with extractors must provide createSession');
  }
  if (issues.length > 0) throw new PluginDefinitionError(`pack ${pack.id}`, issues);
  pack.extractors.forEach((e) => defineExtractor(e));
  return Object.freeze(pack);
}
