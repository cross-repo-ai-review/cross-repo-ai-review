import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TypeCheckOutcome } from './typescript.js';

/**
 * Type-checks a Python consumer's *at risk* uses with mypy against a provider before and after a
 * PR. The files are written
 * to a private temporary directory and mypy runs twice, once with the provider's base on its
 * path and once with its head, in a child process:
 * - with the hub's own configuration, never the repo's (a repo's `mypy.ini` or `pyproject.toml`
 *   can name plugins, which are code), and no site packages;
 * - as `python -I -S -B`, with mypy imported from its own directory and an empty environment;
 * - with an address-space and CPU limit set inside the process, and killed past the time limit.
 * An error counts when it is inside the use and new at the head. Nothing of the repo is run:
 * mypy only reads the files.
 */
export interface PythonCheckInput {
  consumer: { files: Readonly<Record<string, string>>; packageDir: string };
  provider: {
    packageDir: string;
    base: Readonly<Record<string, string>>;
    head: Readonly<Record<string, string>>;
  };
  uses: readonly { path: string; line: number }[];
}

export interface MypyRunner {
  /** The Python that runs mypy. */
  python: string;
  /** The directory mypy is installed in (`pip install --target`). */
  mypyPath: string;
  timeoutMs: number;
  memoryMb: number;
}

const PYTHON = /\.pyi?$/;
const MAX_MESSAGE = 300;
// Sets the limits, then runs mypy from its own directory with the arguments after the first three.
const BOOT = `import resource, sys
mem, cpu, where = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3]
for which, value in ((resource.RLIMIT_AS, mem), (resource.RLIMIT_CPU, cpu)):
    try:
        resource.setrlimit(which, (value, value))
    except (ValueError, OSError):
        pass
sys.path.insert(0, where)
sys.argv = ['mypy'] + sys.argv[4:]
from mypy.__main__ import console_entry
console_entry()
`;

interface MypyError {
  file: string;
  line: number;
  key: string;
  message: string;
}

type Side = { ok: true; errors: MypyError[] } | { ok: false; reason: string };

export async function checkPython(
  input: PythonCheckInput,
  runner: MypyRunner,
): Promise<TypeCheckOutcome[]> {
  const present = (u: { path: string }) => input.consumer.files[u.path] !== undefined;
  const uses = input.uses.filter((u) => PYTHON.test(u.path) && present(u));
  const skipped = input.uses.flatMap((u): TypeCheckOutcome[] =>
    !PYTHON.test(u.path)
      ? [{ ...u, outcome: 'not-checked', reason: 'not a Python file' }]
      : present(u)
        ? []
        : [{ ...u, outcome: 'not-checked', reason: "the file is not in the consumer's checkout" }],
  );
  if (uses.length === 0) return skipped;

  const dir = await mkdtemp(path.join(tmpdir(), 'cross-repo-mypy-'));
  try {
    const consumerRoot = path.join(dir, 'consumer');
    await put(consumerRoot, input.consumer.packageDir, input.consumer.files);
    const targets = [...new Set(uses.map((u) => rel(input.consumer.packageDir, u.path)))];
    const run = async (side: 'base' | 'head'): Promise<Side> => {
      const providerRoot = path.join(dir, side);
      await put(providerRoot, input.provider.packageDir, input.provider[side]);
      const ini = path.join(dir, `${side}.ini`);
      await writeFile(ini, config(providerRoot, consumerRoot));
      return mypy(runner, ini, consumerRoot, targets, dir);
    };
    const base = await run('base');
    const head = base.ok ? await run('head') : base;
    if (!head.ok || !base.ok) {
      const reason = head.ok ? (base.ok ? '' : base.reason) : head.reason;
      return [
        ...skipped,
        ...uses.map((u): TypeCheckOutcome => ({ ...u, outcome: 'not-checked', reason })),
      ];
    }
    return [
      ...skipped,
      ...uses.map((u): TypeCheckOutcome => {
        const text = input.consumer.files[u.path] ?? '';
        const last = statementEnd(text, u.line);
        const file = rel(input.consumer.packageDir, u.path);
        const inside = (e: MypyError) => e.file === file && e.line >= u.line && e.line <= last;
        const before = new Set(base.errors.filter(inside).map((e) => e.key));
        const fresh = head.errors.filter(inside).find((e) => !before.has(e.key));
        return fresh === undefined
          ? { ...u, outcome: 'clean' }
          : { ...u, outcome: 'breaks', message: fresh.message };
      }),
    ];
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const rel = (packageDir: string, p: string) => path.posix.relative(packageDir, p);

async function put(root: string, packageDir: string, files: Readonly<Record<string, string>>) {
  for (const [p, text] of Object.entries(files)) {
    if (!PYTHON.test(p)) continue;
    const r = rel(packageDir, p);
    if (r.startsWith('..') || path.isAbsolute(r)) continue;
    const target = path.join(root, r);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, text);
  }
  await mkdir(root, { recursive: true });
}

/** The hub's configuration: what to read, and nothing a repo could add (no plugins). */
function config(provider: string, consumer: string): string {
  const paths = [provider, path.join(provider, 'src'), consumer, path.join(consumer, 'src')];
  return [
    '[mypy]',
    `mypy_path = ${paths.join(':')}`,
    'ignore_missing_imports = True',
    'follow_imports = silent',
    'no_site_packages = True',
    'namespace_packages = True',
    'explicit_package_bases = True',
    'show_error_codes = True',
    // Every check is a fresh directory, so a cache saves nothing; mypy 2's default one also needs
    // SQLite, which the worker image does not carry.
    'incremental = False',
    'sqlite_cache = False',
    'cache_dir = /dev/null',
    '',
  ].join('\n');
}

function mypy(
  runner: MypyRunner,
  ini: string,
  cwd: string,
  targets: readonly string[],
  dir: string,
): Promise<Side> {
  const args = [
    '-I',
    '-S',
    '-B',
    '-c',
    BOOT,
    String(runner.memoryMb * 1024 * 1024),
    String(Math.max(1, Math.ceil(runner.timeoutMs / 1000))),
    runner.mypyPath,
    '--config-file',
    ini,
    '--output',
    'json',
    '--no-error-summary',
    '--hide-error-context',
    ...targets,
  ];
  return new Promise((resolve) => {
    const child = spawn(runner.python, args, {
      cwd,
      env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: dir, LANG: 'C.UTF-8' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    const cap = 5_000_000;
    child.stdout.on('data', (d: Buffer) => {
      if (out.length < cap) out += d.toString('utf8');
    });
    child.stderr.on('data', (d: Buffer) => {
      if (err.length < cap) err += d.toString('utf8');
    });
    let done = false;
    const finish = (side: Side) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(side);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish({
        ok: false,
        reason: `the type-check took longer than ${String(Math.max(1, Math.ceil(runner.timeoutMs / 1000)))} s`,
      });
    }, runner.timeoutMs);
    child.on('error', () => {
      finish({ ok: false, reason: 'mypy could not be started' });
    });
    child.on('close', (code) => {
      if (/No module named ['"]?mypy/.test(err))
        finish({ ok: false, reason: 'mypy is not installed' });
      else if (code !== 0 && code !== 1)
        finish({ ok: false, reason: 'the type-check stopped with an error' });
      else finish({ ok: true, errors: parse(out, [cwd, dir]) });
    });
  });
}

/** mypy's JSON lines: one object per error, with the file relative to where it ran. */
function parse(out: string, roots: readonly string[]): MypyError[] {
  return out.split('\n').flatMap((line) => {
    if (!line.startsWith('{')) return [];
    try {
      const e = JSON.parse(line) as Record<string, unknown>;
      if (e.severity !== 'error' || typeof e.file !== 'string' || typeof e.line !== 'number')
        return [];
      let text = typeof e.message === 'string' ? e.message : '';
      for (const r of roots) text = text.replaceAll(`${r}/`, '').replaceAll(r, '');
      text = text.replace(/\s+/g, ' ').trim();
      const code = typeof e.code === 'string' ? e.code : 'error';
      return [
        {
          file: e.file.replace(/^\.\//, ''),
          line: e.line,
          key: `${code} ${text}`,
          message: `mypy [${code}]: ${text}`.slice(0, MAX_MESSAGE),
        },
      ];
    } catch {
      return [];
    }
  });
}

/** The last line of the statement that starts on `line`: open brackets and backslashes carry it on. */
export function statementEnd(text: string, line: number): number {
  const lines = text.split('\n');
  let depth = 0;
  let quote: string | undefined;
  for (let i = line - 1; i < lines.length; i += 1) {
    const l = lines[i] ?? '';
    for (let j = 0; j < l.length; j += 1) {
      const c = l[j];
      if (quote !== undefined) {
        if (c === '\\') j += 1;
        else if (c === quote) quote = undefined;
        continue;
      }
      if (c === '#') break;
      if (c === '"' || c === "'") quote = c;
      else if (c === '(' || c === '[' || c === '{') depth += 1;
      else if (c === ')' || c === ']' || c === '}') depth = Math.max(0, depth - 1);
    }
    quote = undefined;
    if (depth === 0 && !l.trimEnd().endsWith('\\')) return i + 1;
  }
  return lines.length;
}
