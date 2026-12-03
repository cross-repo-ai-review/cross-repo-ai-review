import { isPyNode, type PyNode } from '../../contracts/python-tree.js';
import type { ScanProblem } from '../../contracts/problems.js';
import type { RepoFiles } from '../../contracts/repo-files.js';
import type { ParserAdapter } from '../../contracts/sdk.js';

// Larger files are almost always generated, not code anyone wrote routes in.
const MAX_SOURCE_BYTES = 1024 * 1024;

/**
 * The Python files of one repo, each read and parsed at most once per scan by the pack's parser
 * (the host's sidecar). A file that cannot be parsed, or a missing parser, is a recorded problem.
 */
export class PythonSources {
  readonly problems: ScanProblem[] = [];
  readonly files: ReadonlySet<string>;
  private readonly parsed = new Map<string, Promise<PyNode | undefined>>();
  private readonly texts = new Map<string, string>();

  constructor(
    private readonly repo: RepoFiles,
    private readonly parser: ParserAdapter,
  ) {
    this.files = repo.files;
  }

  get(file: string): Promise<PyNode | undefined> {
    let pending = this.parsed.get(file);
    if (pending === undefined) {
      pending = this.load(file);
      this.parsed.set(file, pending);
    }
    return pending;
  }

  /** The text of a file already read by `get`, for snippets. */
  text(file: string): Promise<string | undefined> {
    return this.get(file).then(() => this.texts.get(file));
  }

  private async load(file: string): Promise<PyNode | undefined> {
    const read = await this.repo.read(file, MAX_SOURCE_BYTES);
    if (!read.ok) {
      this.problems.push({
        path: file,
        message:
          read.reason === 'too-large'
            ? 'Skipped: larger than 1 MB, likely generated'
            : `Could not read file: ${read.message}`,
      });
      return undefined;
    }
    this.texts.set(file, read.text);
    const result = await this.parser.parse(file, read.text);
    const tree = isPyNode(result.tree) ? result.tree : undefined;
    const issue = result.issues[0];
    if (issue !== undefined)
      this.problems.push({
        path: file,
        message: `Syntax: ${issue.message} (line ${String(issue.line)})`,
      });
    return tree;
  }
}
