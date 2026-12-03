import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { accessSync, constants, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPyNode, type PyNode } from '../../contracts/python-tree.js';
import type { SyntaxIssue } from '../../contracts/sdk.js';

/**
 * The tree format the sidecar speaks (`TREE_FORMAT` in `parse_server.py`). It is part of the parser
 * version, so a change to the shape of a tree never reuses a tree cached under the old one.
 */
export const TREE_FORMAT = 1;

const SCRIPT = fileURLToPath(new URL('./parse_server.py', import.meta.url));

export interface SidecarOptions {
  /** The Python to run, `python3` unless the operator says otherwise (`PYTHON_BIN`). */
  python?: string;
  /** How long one file may take before the process is killed. */
  requestTimeoutMs?: number;
  /** How long the process may take to say hello after it starts. */
  startTimeoutMs?: number;
  /** A file bigger than this is not sent. */
  maxSourceBytes?: number;
  /** An answer bigger than this kills the process. */
  maxOutputBytes?: number;
}

export interface PythonParse {
  /** The `Module` node, or `undefined` when the file did not parse (the issues say why). */
  tree: PyNode | undefined;
  issues: SyntaxIssue[];
}

export interface PythonInfo {
  /** The interpreter's version, `3.14.1`. */
  python: string;
  implementation: string;
}

/** Python cannot be used here: not installed, too old for the tree format, or it keeps failing. */
export class PythonUnavailableError extends Error {
  readonly code = 'PYTHON_UNAVAILABLE';
}

/**
 * The program to run, found on the worker's own `PATH`. The process itself gets an empty
 * environment, and with no `PATH` a bare name such as `python3` cannot be looked up, so it is
 * looked up here, before. A name with a directory in it is used as it is.
 */
export function resolveBinary(name: string, searchPath = process.env['PATH'] ?? ''): string {
  if (name.includes('/') || name.includes('\\')) return name;
  for (const dir of searchPath.split(delimiter)) {
    if (dir === '') continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Not in this directory.
    }
  }
  return name;
}

const DEFAULTS = {
  python: 'python3',
  requestTimeoutMs: 20_000,
  startTimeoutMs: 10_000,
  maxSourceBytes: 4 * 1024 * 1024,
  maxOutputBytes: 64 * 1024 * 1024,
} as const;

/** A run of failures in a row, with no file parsed between, after which Python is given up on for this scan. */
const MAX_FAILURES = 3;

type Child = ChildProcessByStdio<Writable, Readable, null>;

interface Running {
  child: Child;
  dir: string;
  info: PythonInfo;
  /** Lines the process has written and nobody has read yet. */
  lines: string[];
  /** Called when a line arrives or the process ends. */
  wake: (() => void) | undefined;
  ended: boolean;
}

const issue = (message: string): PythonParse => ({
  tree: undefined,
  issues: [{ line: 1, column: 0, message }],
});

/**
 * Parses Python files with `ast` in a separate process (architecture: Stack detection and
 * extractors). The process is started when the first file arrives, in an empty directory with an
 * empty environment, as `python -I -S -B`, so nothing of the host or the repo is on its path. Files
 * are sent one at a time. A file that takes too long kills the process, and the next file starts a
 * new one. Nothing here ever throws for a bad file: that is an issue, and the file is not scanned.
 */
export class PythonSidecar {
  private readonly options: Required<SidecarOptions>;
  private running: Running | undefined;
  private starting: Promise<Running> | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private failures = 0;
  private unavailable: string | undefined;

  constructor(options: SidecarOptions = {}) {
    this.options = { ...DEFAULTS, ...options };
  }

  /** Why Python cannot be used, once that is known. */
  get unavailableReason(): string | undefined {
    return this.unavailable;
  }

  /** The id of the running process, for tests and logs. `undefined` when none is running. */
  get pid(): number | undefined {
    return this.running?.ended === false ? this.running.child.pid : undefined;
  }

  /** The interpreter, once a process has said hello. */
  get info(): PythonInfo | undefined {
    return this.running?.info;
  }

  /** Parses one file. Files are queued: the process reads one at a time. */
  parse(file: string, text: string, signal?: AbortSignal): Promise<PythonParse> {
    const result = this.queue.then(() => this.parseNow(file, text, signal));
    // A failure of one file must not stop the files behind it.
    this.queue = result.catch(() => undefined);
    return result;
  }

  /** Stops the process and removes its directory. A later `parse` starts a new one. */
  async close(): Promise<void> {
    const running = this.running;
    this.running = undefined;
    this.starting = undefined;
    if (running !== undefined) await this.stop(running);
  }

  private async parseNow(file: string, text: string, signal?: AbortSignal): Promise<PythonParse> {
    signal?.throwIfAborted();
    if (Buffer.byteLength(text, 'utf8') > this.options.maxSourceBytes)
      return issue('the file is too large to parse');
    let running: Running;
    try {
      running = await this.ensure();
    } catch (error) {
      if (error instanceof PythonUnavailableError) throw error;
      return this.failed(`Python could not be started (${errorText(error)})`);
    }

    const id = this.nextId();
    running.child.stdin.write(`${JSON.stringify({ id, file, source: text })}\n`);
    const answer = await this.readAnswer(running, id, signal);
    if (typeof answer === 'string') {
      await this.stop(running);
      this.running = undefined;
      return this.failed(answer);
    }
    this.failures = 0;
    const tree =
      isPyNode(answer['tree']) && answer['tree']._ === 'Module' ? answer['tree'] : undefined;
    const issues = readIssues(answer['issues']);
    return tree === undefined && issues.length === 0
      ? issue('Python gave no tree and no reason')
      : { tree, issues };
  }

  private requests = 0;
  private nextId(): number {
    this.requests += 1;
    return this.requests;
  }

  /** Counts a failure, and gives up on Python after a few in a row, so a broken install costs one scan a few seconds. */
  private failed(message: string): PythonParse {
    this.failures += 1;
    if (this.failures >= MAX_FAILURES) this.unavailable = `Python keeps failing (${message})`;
    return issue(message);
  }

  /** The next answer for `id`, or a message when the process timed out, died, wrote too much, or was cancelled. */
  private async readAnswer(
    running: Running,
    id: number,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown> | string> {
    const deadline = Date.now() + this.options.requestTimeoutMs;
    for (;;) {
      if (signal?.aborted === true) {
        await this.stop(running);
        this.running = undefined;
        signal.throwIfAborted();
      }
      const line = running.lines.shift();
      if (line !== undefined) {
        const parsed = parseLine(line);
        if (parsed === undefined) return 'Python answered with something that is not JSON';
        if (parsed['id'] === id) return parsed;
        continue;
      }
      if (running.ended) return 'Python stopped while parsing this file';
      const left = deadline - Date.now();
      if (left <= 0) return 'Python did not answer in time';
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(left, 100));
        running.wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
  }

  private async ensure(): Promise<Running> {
    if (this.unavailable !== undefined) throw new PythonUnavailableError(this.unavailable);
    if (this.running !== undefined && !this.running.ended) return this.running;
    this.starting ??= this.start().finally(() => {
      this.starting = undefined;
    });
    this.running = await this.starting;
    return this.running;
  }

  private async start(): Promise<Running> {
    const dir = await mkdtemp(join(tmpdir(), 'crr-python-'));
    let child: Child;
    try {
      // `-I` isolates from the environment, the user site and the current directory, `-S` leaves out
      // site packages, `-B` writes no bytecode. The environment is empty on purpose.
      child = spawn(resolveBinary(this.options.python), ['-I', '-S', '-B', SCRIPT], {
        cwd: dir,
        env: {},
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
      });
    } catch (error) {
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
    const running: Running = {
      child,
      dir,
      info: { python: 'unknown', implementation: 'unknown' },
      lines: [],
      wake: undefined,
      ended: false,
    };
    let buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      if (buffer.length > this.options.maxOutputBytes) {
        // A bigger answer than any real tree: stop reading and stop the process.
        buffer = '';
        child.kill('SIGKILL');
        return;
      }
      let end = buffer.indexOf('\n');
      while (end >= 0) {
        running.lines.push(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        end = buffer.indexOf('\n');
      }
      running.wake?.();
    });
    const finish = () => {
      running.ended = true;
      running.wake?.();
    };
    child.on('exit', finish);
    child.stdin.on('error', () => undefined);
    const spawnFailure = new Promise<never>((_, reject) => {
      child.on('error', (error: NodeJS.ErrnoException) => {
        finish();
        reject(
          error.code === 'ENOENT'
            ? new PythonUnavailableError(
                `Python was not found (looked for "${this.options.python}")`,
              )
            : error,
        );
      });
    });

    // The race below may be decided by the hello first; a failure to spawn that comes later must not
    // be an unhandled rejection, which would end the worker.
    spawnFailure.catch(() => undefined);
    try {
      const hello = await Promise.race([this.hello(running), spawnFailure]);
      running.info = hello;
      return running;
    } catch (error) {
      await this.stop(running);
      if (error instanceof PythonUnavailableError) this.unavailable = error.message;
      throw error;
    }
  }

  /** Reads the first line: which Python this is and the tree format it speaks. */
  private async hello(running: Running): Promise<PythonInfo> {
    const deadline = Date.now() + this.options.startTimeoutMs;
    for (;;) {
      const line = running.lines.shift();
      if (line !== undefined) {
        const hello = (parseLine(line) ?? {})['hello'] as Record<string, unknown> | undefined;
        if (typeof hello?.['python'] !== 'string' || typeof hello['implementation'] !== 'string')
          throw new PythonUnavailableError('Python did not say hello as the sidecar should');
        if (hello['treeFormat'] !== TREE_FORMAT)
          throw new PythonUnavailableError('The Python sidecar speaks another tree format');
        return { python: hello['python'], implementation: hello['implementation'] };
      }
      if (running.ended) throw new PythonUnavailableError('Python stopped when it was started');
      if (Date.now() > deadline) throw new PythonUnavailableError('Python did not start in time');
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 50);
        running.wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
  }

  private async stop(running: Running): Promise<void> {
    if (!running.ended) {
      running.child.stdin.end();
      running.child.kill('SIGKILL');
    }
    await rm(running.dir, { recursive: true, force: true });
  }
}

function parseLine(line: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function readIssues(value: unknown): SyntaxIssue[] {
  if (!Array.isArray(value)) return [];
  const out: SyntaxIssue[] = [];
  for (const item of value.slice(0, 20)) {
    if (typeof item !== 'object' || item === null) continue;
    const { line, column, message } = item as Record<string, unknown>;
    out.push({
      line: typeof line === 'number' ? line : 1,
      column: typeof column === 'number' ? column : 0,
      message: typeof message === 'string' ? message.slice(0, 300) : 'a syntax error',
    });
  }
  return out;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
