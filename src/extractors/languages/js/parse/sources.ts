import type { ScanProblem } from '../../../contracts/problems.js';
import type { RepoFiles } from '../../../contracts/repo-files.js';
import { isJsFile, parseJsFile, type ParsedJsFile } from './parse.js';
import { isSvelteFile, parseSvelteFile, type ParsedSvelteFile } from './svelte.js';
import { isVueFile, parseVueFile, type ParsedVueFile } from './vue.js';

// Larger files are almost always bundles or generated code, not contracts anyone wrote.
export const MAX_SOURCE_BYTES = 1024 * 1024;

/**
 * The JS/TS files of one checked-out repo, each read and parsed at most once per scan and
 * shared by every extractor (architecture: Language parsers). Reads only through `RepoFiles`.
 */
export class JsSources {
  readonly problems: ScanProblem[] = [];
  readonly files: ReadonlySet<string>;
  private readonly parsed = new Map<string, Promise<ParsedJsFile | undefined>>();
  private readonly parsedVue = new Map<string, Promise<ParsedVueFile | undefined>>();
  private readonly parsedSvelte = new Map<string, Promise<ParsedSvelteFile | undefined>>();

  constructor(private readonly repo: RepoFiles) {
    this.files = repo.files;
  }

  /** Returns the parsed file, or `undefined` (with a recorded problem) if it cannot be used. */
  get(file: string): Promise<ParsedJsFile | undefined> {
    let pending = this.parsed.get(file);
    if (pending === undefined) {
      pending = this.load(file);
      this.parsed.set(file, pending);
    }
    return pending;
  }

  /** A single-file component split into its script blocks and template, parsed at most once. */
  getVue(file: string): Promise<ParsedVueFile | undefined> {
    let pending = this.parsedVue.get(file);
    if (pending === undefined) {
      pending = this.loadVue(file);
      this.parsedVue.set(file, pending);
    }
    return pending;
  }

  /** A Svelte component split into its scripts and template, parsed at most once. */
  getSvelte(file: string): Promise<ParsedSvelteFile | undefined> {
    let pending = this.parsedSvelte.get(file);
    if (pending === undefined) {
      pending = this.loadSvelte(file);
      this.parsedSvelte.set(file, pending);
    }
    return pending;
  }

  /** Every `.vue` file in the repo, in path order. */
  vueFiles(): string[] {
    return [...this.files].filter(isVueFile).sort();
  }

  /** Every JS/TS file in the repo, in path order. */
  jsFiles(): string[] {
    return [...this.files].filter(isJsFile).sort();
  }

  /**
   * Parses one file, and turns a parser that runs out of stack into a problem for that file. A
   * hostile file (a few thousand nested brackets) must cost only itself: it used to stop the whole
   * pack from starting, so the repo was scanned as if it had no JavaScript at all.
   */
  private parse<T>(file: string, parse: () => T): T | undefined {
    try {
      return parse();
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      this.problems.push({ path: file, message: 'Skipped: nested too deeply to read' });
      return undefined;
    }
  }

  private async loadVue(file: string): Promise<ParsedVueFile | undefined> {
    if (!this.files.has(file) || !isVueFile(file)) {
      this.problems.push({ path: file, message: 'Not a Vue component in this repo' });
      return undefined;
    }
    const result = await this.repo.read(file, MAX_SOURCE_BYTES);
    if (!result.ok) {
      this.problems.push({
        path: file,
        message:
          result.reason === 'too-large'
            ? 'Skipped: larger than 1 MB, likely generated'
            : `Could not read file: ${result.message}`,
      });
      return undefined;
    }
    const parsed = this.parse(file, () => parseVueFile(file, result.text));
    if (parsed === undefined) return undefined;
    const syntax = syntaxProblem(file, parsed.syntaxIssues);
    if (syntax !== undefined) this.problems.push(syntax);
    return parsed;
  }

  private async loadSvelte(file: string): Promise<ParsedSvelteFile | undefined> {
    if (!this.files.has(file) || !isSvelteFile(file)) {
      this.problems.push({ path: file, message: 'Not a Svelte component in this repo' });
      return undefined;
    }
    const result = await this.repo.read(file, MAX_SOURCE_BYTES);
    if (!result.ok) {
      this.problems.push({
        path: file,
        message:
          result.reason === 'too-large'
            ? 'Skipped: larger than 1 MB, likely generated'
            : `Could not read file: ${result.message}`,
      });
      return undefined;
    }
    const parsed = this.parse(file, () => parseSvelteFile(file, result.text));
    if (parsed === undefined) return undefined;
    const syntax = syntaxProblem(file, parsed.syntaxIssues);
    if (syntax !== undefined) this.problems.push(syntax);
    return parsed;
  }

  private async load(file: string): Promise<ParsedJsFile | undefined> {
    if (!this.files.has(file) || !isJsFile(file)) {
      this.problems.push({
        path: file,
        message: 'Not a JavaScript or TypeScript file in this repo',
      });
      return undefined;
    }
    const result = await this.repo.read(file, MAX_SOURCE_BYTES);
    if (!result.ok) {
      this.problems.push({
        path: file,
        message:
          result.reason === 'too-large'
            ? 'Skipped: larger than 1 MB, likely generated'
            : `Could not read file: ${result.message}`,
      });
      return undefined;
    }
    const parsed = this.parse(file, () => parseJsFile(file, result.text));
    if (parsed === undefined) return undefined;
    const syntax = syntaxProblem(file, parsed.syntaxIssues);
    if (syntax !== undefined) this.problems.push(syntax);
    return parsed;
  }
}

/**
 * One problem for a file with syntax errors: the first, and how many more. A file that is not
 * really JavaScript (a test baseline named `.js`) can have thousands, and each was stored with
 * every brain version (the monorepo load check: 381,000 for one repo). The Python pack reports
 * the first error only, too.
 */
export function syntaxProblem(
  path: string,
  issues: readonly { line: number; column: number; message: string }[],
  lineOffset = 0,
): { path: string; message: string } | undefined {
  const [first] = issues;
  if (first === undefined) return undefined;
  const more = issues.length - 1;
  return {
    path,
    message: `Syntax error at ${String(first.line + lineOffset)}:${String(first.column)}: ${first.message}${more > 0 ? ` (and ${String(more)} more in this file)` : ''}`,
  };
}
