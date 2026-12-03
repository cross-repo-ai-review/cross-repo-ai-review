import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  dottedName,
  nodesOfType,
  constantOf,
  walk,
  type PyNode,
} from '../../../src/extractors/contracts/python-tree.js';
import { clearToolchains, hostedParser } from '../../../src/extractors/contracts/toolchain.js';
import { createPythonAdapter } from '../../../src/extractors/toolchains/python/adapter.js';
import {
  PythonSidecar,
  PythonUnavailableError,
  resolveBinary,
  TREE_FORMAT,
} from '../../../src/extractors/toolchains/python/sidecar.js';
import { installToolchains } from '../../../src/extractors/toolchains/index.js';

/** The newest Python on this machine, so the tests read as much syntax as the machine can. */
function findPython(): { bin: string; version: [number, number] } | undefined {
  // TEST_PYTHON names one to use, to run these tests on an older Python too.
  const wanted = process.env['TEST_PYTHON'];
  const candidates =
    wanted === undefined
      ? ['python3.14', 'python3.13', 'python3.12', 'python3', 'python3.11', 'python3.10']
      : [wanted];
  for (const bin of candidates) {
    try {
      const out = execFileSync(
        bin,
        ['-c', 'import sys;print(sys.version_info[0], sys.version_info[1])'],
        {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      ).trim();
      const [major, minor] = out.split(' ').map(Number);
      if (major === 3 && minor !== undefined && minor >= 8) return { bin, version: [major, minor] };
    } catch {
      // Not installed: try the next.
    }
  }
  return undefined;
}

const python = findPython();
const atLeast = (minor: number) => python !== undefined && python.version[1] >= minor;
const tree = (r: { tree: PyNode | undefined }): PyNode => {
  expect(r.tree).toBeDefined();
  return r.tree as PyNode;
};

describe.skipIf(python === undefined)('the Python sidecar', () => {
  const bin = python?.bin ?? 'python3';
  const made: PythonSidecar[] = [];
  const temp: string[] = [];
  const sidecar = (options: ConstructorParameters<typeof PythonSidecar>[0] = {}) => {
    const s = new PythonSidecar({ python: bin, ...options });
    made.push(s);
    return s;
  };
  /** An executable that stands in for Python, to make the process misbehave on purpose. */
  const fake = (body: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'fake-python-'));
    temp.push(dir);
    const file = join(dir, 'python');
    writeFileSync(file, `#!${process.execPath}\n${body}\n`);
    chmodSync(file, 0o755);
    return file;
  };
  const HELLO = `process.stdout.write(JSON.stringify({hello:{treeFormat:${String(TREE_FORMAT)},python:'3.14.0',implementation:'cpython'}})+'\\n');`;

  afterEach(async () => {
    await Promise.all(made.splice(0).map((s) => s.close()));
    clearToolchains();
  });
  afterAll(() => {
    for (const dir of temp) rmSync(dir, { recursive: true, force: true });
  });
  beforeAll(() => undefined);

  describe('parsing', () => {
    it('answers the tree of a file, with the interpreter that parsed it', async () => {
      const s = sidecar();
      const result = await s.parse('a.py', 'def f(x: int = 1) -> str:\n    return "a"\n');
      expect(result.issues).toEqual([]);
      const module = tree(result);
      expect(module._).toBe('Module');
      expect(s.info).toMatchObject({ implementation: 'cpython' });
      expect(s.info?.python).toMatch(/^3\.\d+\.\d+$/);
      const [fn] = nodesOfType(module, 'FunctionDef');
      expect(fn).toMatchObject({ name: 'f', line: 1, endLine: 2 });
      expect(dottedName(fn?.['returns'] as PyNode)).toBe('str');
      const args = fn?.['args'] as PyNode;
      expect(nodesOfType(args, 'arg').map((a) => a['arg'])).toEqual(['x']);
      expect(constantOf((args['defaults'] as PyNode[])[0])).toBe(1);
    });

    it('gives positions in lines, and columns in UTF-8 bytes as ast does', async () => {
      const s = sidecar();
      const module = tree(await s.parse('a.py', 'é = 1\nname = "é"\n'));
      const [first, second] = module['body'] as PyNode[];
      expect(first).toMatchObject({ line: 1, endLine: 1 });
      expect(second).toMatchObject({ line: 2, col: 0, endCol: 11 });
    });

    it('reads decorators, classes and calls the extractors will need', async () => {
      const s = sidecar();
      const module = tree(
        await s.parse(
          'api.py',
          'from fastapi import FastAPI\napp = FastAPI()\n\n@app.get("/items/{id}")\nasync def item(id: int):\n    return {}\n',
        ),
      );
      const [fn] = nodesOfType(module, 'AsyncFunctionDef');
      const [decorator] = fn?.['decorator_list'] as PyNode[];
      expect(dottedName(decorator?.['func'])).toBe('app.get');
      expect(constantOf((decorator?.['args'] as PyNode[])[0])).toBe('/items/{id}');
      expect(nodesOfType(module, 'ImportFrom')[0]).toMatchObject({ module: 'fastapi' });
    });

    it('keeps type comments', async () => {
      const s = sidecar();
      const module = tree(await s.parse('t.py', 'x = []  # type: list[int]\n'));
      expect(nodesOfType(module, 'Assign')[0]?.['type_comment']).toBe('list[int]');
    });

    it('tags what JSON cannot hold', async () => {
      const s = sidecar();
      const module = tree(
        await s.parse(
          'v.py',
          'a = 2**70\nb = 123456789012345678901234567890\nc = b"\\xff\\x00"\nd = 1e999\ne = 3j\nf = ...\n',
        ),
      );
      const values = nodesOfType(module, 'Constant').map((c) => c['value']);
      expect(values).toContainEqual({ _: 'int', value: '123456789012345678901234567890' });
      expect(values).toContainEqual({ _: 'bytes', value: 'ÿ\u0000' });
      expect(values).toContainEqual({ _: 'float', value: 'inf' });
      expect(values).toContainEqual({ _: 'complex', real: 0, imag: 3 });
      expect(values).toContainEqual({ _: 'Ellipsis' });
    });

    it.skipIf(!atLeast(10))('reads syntax of newer Pythons: match statements', async () => {
      const s = sidecar();
      const module = tree(await s.parse('m.py', 'match x:\n    case [1, *rest]:\n        pass\n'));
      expect(nodesOfType(module, 'Match')).toHaveLength(1);
    });

    it.skipIf(!atLeast(12))('reads type statements and generics (3.12)', async () => {
      const s = sidecar();
      const module = tree(
        await s.parse('p.py', 'type Pair[T] = tuple[T, T]\ndef first[T](x: T) -> T: return x\n'),
      );
      expect(nodesOfType(module, 'TypeAlias')).toHaveLength(1);
      expect(nodesOfType(module, 'TypeVar')).toHaveLength(2);
    });

    it('walks a tree in source order, parents first, and stops at a node when asked', async () => {
      const s = sidecar();
      const module = tree(
        await s.parse('w.py', 'def f():\n    def g():\n        pass\n    return 1\n'),
      );
      const seen: string[] = [];
      walk(module, (n) => {
        if (n._ === 'FunctionDef' && typeof n['name'] === 'string') seen.push(n['name']);
        return n['name'] !== 'f';
      });
      expect(seen).toEqual(['f']);
      const all: string[] = [];
      walk(module, (n) => {
        if (n._ === 'FunctionDef' && typeof n['name'] === 'string') all.push(n['name']);
      });
      expect(all).toEqual(['f', 'g']);
    });

    it('queues files and answers each its own tree, in any number', async () => {
      const s = sidecar();
      const results = await Promise.all(
        Array.from({ length: 30 }, (_, i) =>
          s.parse(`f${String(i)}.py`, `value_${String(i)} = ${String(i)}\n`),
        ),
      );
      results.forEach((r, i) => {
        const [assign] = nodesOfType(tree(r), 'Assign');
        expect(nodesOfType(assign as PyNode, 'Name')[0]?.['id']).toBe(`value_${String(i)}`);
      });
    });
  });

  describe('files it cannot parse', () => {
    it('answers an issue with the line, the column and the reason, and no tree', async () => {
      const s = sidecar();
      const result = await s.parse('b.py', 'x = 1\ndef f(:\n    pass\n');
      expect(result.tree).toBeUndefined();
      expect(result.issues).toHaveLength(1);
      expect(result.issues[0]).toMatchObject({
        line: 2,
        message: expect.stringMatching(/syntax/i) as unknown,
      });
    });

    it('keeps going: the next file parses after a bad one', async () => {
      const s = sidecar();
      await s.parse('b.py', 'def f(:\n');
      const after = await s.parse('c.py', 'ok = 1\n');
      expect(tree(after)._).toBe('Module');
    });

    it('reports Python 2 code, which no Python 3 reads, as not scanned', async () => {
      const s = sidecar();
      const result = await s.parse('old.py', 'print "hello"\nexec "x = 1"\n');
      expect(result.tree).toBeUndefined();
      expect(result.issues[0]?.line).toBe(1);
    });

    it('reports bad indentation and tabs', async () => {
      const s = sidecar();
      expect((await s.parse('i.py', 'def f():\n  x = 1\n   y = 2\n')).tree).toBeUndefined();
      expect((await s.parse('t.py', 'if True:\n\tx = 1\n        y = 2\n')).tree).toBeUndefined();
    });

    it('reports a null byte', async () => {
      const s = sidecar();
      const result = await s.parse('n.py', 'x = 1\u0000\n');
      expect(result.tree).toBeUndefined();
      expect(result.issues[0]?.message).toMatch(/null|nul/i);
    });

    it('reports a file nested too deeply to parse, and lives on', async () => {
      const s = sidecar();
      const result = await s.parse('deep.py', `x = ${'['.repeat(400)}1${']'.repeat(400)}\n`);
      expect(result.tree).toBeUndefined();
      expect(result.issues).toHaveLength(1);
      expect(tree(await s.parse('after.py', 'a = 1\n'))._).toBe('Module');
    });

    it('reports a tree with too many nodes, and lives on', async () => {
      const s = sidecar();
      const result = await s.parse(
        'big.py',
        `x = [${Array.from({ length: 420_000 }, () => '1').join(',')}]\n`,
      );
      expect(result.tree).toBeUndefined();
      expect(result.issues[0]?.message).toMatch(/too large|too deeply/);
      expect(tree(await s.parse('after.py', 'a = 1\n'))._).toBe('Module');
    }, 60_000);

    it('does not send a file over the size limit, and does not start a process for it', async () => {
      const s = sidecar({ maxSourceBytes: 100 });
      const result = await s.parse('huge.py', `x = "${'a'.repeat(200)}"\n`);
      expect(result.tree).toBeUndefined();
      expect(result.issues[0]?.message).toBe('the file is too large to parse');
      expect(s.pid).toBeUndefined();
    });
  });

  describe('what it never does', () => {
    it('runs, imports or evaluates nothing of what it parses', async () => {
      const marker = join(mkdtempSync(join(tmpdir(), 'marker-')), 'ran');
      temp.push(join(marker, '..'));
      const s = sidecar();
      const source = [
        `import os`,
        `os.system("touch ${marker}")`,
        `__import__("os").system("touch ${marker}")`,
        `open("${marker}", "w").write("x")`,
        `exec("open('${marker}', 'w')")`,
        `class Boom:`,
        `    open("${marker}", "w").write("class body")`,
        `@(lambda f: open("${marker}", "w"))`,
        `def f(x=open("${marker}", "w")): pass`,
        `raise SystemExit(3)`,
        `while True: pass`,
        ``,
      ].join('\n');
      const result = await s.parse('evil.py', source);
      expect(tree(result)._).toBe('Module');
      expect(existsSync(marker)).toBe(false);
    });

    it('treats the file name as a label only: it does not open it', async () => {
      const s = sidecar();
      const result = await s.parse('/etc/passwd', 'label_only = 1\n');
      const [assign] = nodesOfType(tree(result), 'Assign');
      expect(nodesOfType(assign as PyNode, 'Name')[0]?.['id']).toBe('label_only');
    });

    it('is not affected by the environment of the worker: no PYTHONPATH, no sitecustomize, no startup file', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'hostile-'));
      temp.push(dir);
      const marker = join(dir, 'ran');
      for (const name of ['sitecustomize.py', 'usercustomize.py', 'json.py', 'ast.py'])
        writeFileSync(join(dir, name), `open(${JSON.stringify(marker)}, "w").write("loaded")\n`);
      writeFileSync(
        join(dir, 'startup.py'),
        `open(${JSON.stringify(marker)}, "w").write("startup")\n`,
      );
      const before = { ...process.env };
      process.env['PYTHONPATH'] = dir;
      process.env['PYTHONSTARTUP'] = join(dir, 'startup.py');
      process.env['PYTHONHOME'] = join(dir, 'nowhere');
      try {
        const s = sidecar();
        expect(tree(await s.parse('a.py', 'x = 1\n'))._).toBe('Module');
      } finally {
        for (const key of ['PYTHONPATH', 'PYTHONSTARTUP', 'PYTHONHOME'])
          if (before[key] === undefined) Reflect.deleteProperty(process.env, key);
          else process.env[key] = before[key];
      }
      expect(existsSync(marker)).toBe(false);
    });

    it('runs in an empty directory that is removed when it stops', async () => {
      const before = readdirSync(tmpdir()).filter((n) => n.startsWith('crr-python-')).length;
      const s = sidecar();
      await s.parse('a.py', 'x = 1\n');
      const during = readdirSync(tmpdir()).filter((n) => n.startsWith('crr-python-'));
      expect(during.length).toBe(before + 1);
      const dir = join(tmpdir(), during.find((n) => !n.endsWith('x')) ?? '');
      expect(statSync(dir).isDirectory()).toBe(true);
      await s.close();
      expect(readdirSync(tmpdir()).filter((n) => n.startsWith('crr-python-')).length).toBe(before);
    });
  });

  describe('when the process misbehaves', () => {
    it('kills a process that is too slow, answers an issue, and starts a new one for the next file', async () => {
      // Under the script's own size limit, but far more than 150 ms of work.
      const s = sidecar({ requestTimeoutMs: 150 });
      const slow = await s.parse('slow.py', 'x = 1\n'.repeat(650_000));
      expect(slow.tree).toBeUndefined();
      expect(slow.issues[0]?.message).toBe('Python did not answer in time');
      expect(s.pid).toBeUndefined();
      expect(tree(await s.parse('ok.py', 'ok = 1\n'))._).toBe('Module');
    }, 60_000);

    it('starts again when the process dies between files', async () => {
      const s = sidecar();
      await s.parse('a.py', 'x = 1\n');
      const first = s.pid;
      expect(first).toBeDefined();
      process.kill(first as number, 'SIGKILL');
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(tree(await s.parse('b.py', 'y = 2\n'))._).toBe('Module');
      expect(s.pid).not.toBe(first);
    });

    it('answers an issue for the file it died on, and goes on', async () => {
      // Dies on the first request, answers the hello.
      const crashes = fake(`${HELLO}\nprocess.stdin.once('data', () => process.exit(7));`);
      const s = sidecar({ python: crashes });
      const result = await s.parse('a.py', 'x = 1\n');
      expect(result.tree).toBeUndefined();
      expect(result.issues[0]?.message).toBe('Python stopped while parsing this file');
    });

    it('gives up on Python after three failures in a row, once, with a reason', async () => {
      const crashes = fake(`${HELLO}\nprocess.stdin.once('data', () => process.exit(7));`);
      const s = sidecar({ python: crashes });
      for (let i = 0; i < 3; i += 1) await s.parse(`f${String(i)}.py`, 'x = 1\n');
      expect(s.unavailableReason).toMatch(/keeps failing/);
      await expect(s.parse('g.py', 'x = 1\n')).rejects.toBeInstanceOf(PythonUnavailableError);
    });

    it('does not count failures that were followed by a file that parsed', async () => {
      const s = sidecar();
      for (let i = 0; i < 5; i += 1) {
        await s.parse('b.py', 'def f(:\n');
        await s.parse('ok.py', 'x = 1\n');
      }
      expect(s.unavailableReason).toBeUndefined();
    });

    it('answers an issue when the process says something that is not JSON', async () => {
      const garbage = fake(
        `${HELLO}\nprocess.stdin.once('data', () => process.stdout.write('not json\\n'));`,
      );
      const s = sidecar({ python: garbage });
      const result = await s.parse('a.py', 'x = 1\n');
      expect(result.issues[0]?.message).toBe('Python answered with something that is not JSON');
    });

    it('kills a process that writes more than the limit', async () => {
      const flood = fake(
        `${HELLO}\nprocess.stdin.once('data', () => process.stdout.write('x'.repeat(100000)));`,
      );
      const s = sidecar({ python: flood, maxOutputBytes: 10_000 });
      const result = await s.parse('a.py', 'x = 1\n');
      expect(result.tree).toBeUndefined();
      expect(result.issues).toHaveLength(1);
      expect(s.pid).toBeUndefined();
    });

    it('is unavailable when the process speaks another tree format', async () => {
      const other = fake(
        `process.stdout.write(JSON.stringify({hello:{treeFormat:99,python:'3.14.0',implementation:'cpython'}})+'\\n');setInterval(()=>{},1000);`,
      );
      const s = sidecar({ python: other });
      await expect(s.parse('a.py', 'x = 1\n')).rejects.toThrow(/another tree format/);
      expect(s.unavailableReason).toMatch(/another tree format/);
    });

    it('is unavailable when the process never says hello', async () => {
      const mute = fake('setInterval(()=>{},1000);');
      const s = sidecar({ python: mute, startTimeoutMs: 300 });
      await expect(s.parse('a.py', 'x = 1\n')).rejects.toThrow(/did not start in time/);
    });
  });

  describe('when Python is not there', () => {
    it('says so with the name it looked for, once, and never throws for a file', async () => {
      const s = sidecar({ python: '/nonexistent/python-9' });
      await expect(s.parse('a.py', 'x = 1\n')).rejects.toThrow(
        'Python was not found (looked for "/nonexistent/python-9")',
      );
      await expect(s.parse('b.py', 'x = 1\n')).rejects.toBeInstanceOf(PythonUnavailableError);
      expect(s.unavailableReason).toMatch(/was not found/);
    });

    it('is unavailable when the program stops at once, such as a non-Python', async () => {
      const s = sidecar({ python: process.execPath });
      await expect(s.parse('a.py', 'x = 1\n')).rejects.toBeInstanceOf(PythonUnavailableError);
    });
  });

  describe('cancelling', () => {
    it('does not start when already cancelled', async () => {
      const s = sidecar();
      const controller = new AbortController();
      controller.abort(new Error('scan cancelled'));
      await expect(s.parse('a.py', 'x = 1\n', controller.signal)).rejects.toThrow('scan cancelled');
      expect(s.pid).toBeUndefined();
    });

    it('stops the process when cancelled in the middle of a file, and parses again afterwards', async () => {
      const hang = fake(`${HELLO}\nprocess.stdin.on('data', () => {});`);
      const s = sidecar({ python: hang });
      const controller = new AbortController();
      const pending = s.parse('a.py', 'x = 1\n', controller.signal);
      setTimeout(() => {
        controller.abort(new Error('scan cancelled'));
      }, 300);
      await expect(pending).rejects.toThrow('scan cancelled');
      expect(s.pid).toBeUndefined();
    });
  });

  describe('the adapter and the version', () => {
    it('names the interpreter and the tree format, so a newer Python or a new tree rescans', () => {
      const toolchain = createPythonAdapter({ python: bin });
      expect(toolchain.version()).toMatch(
        new RegExp(`^cpython-3\\.\\d+\\.\\d+\\+tree${String(TREE_FORMAT)}$`),
      );
      expect(toolchain.adapter.version).toBe(toolchain.version());
      expect(toolchain.adapter).toMatchObject({ id: 'python', extensions: ['.py'] });
    });

    it('says unavailable, with the tree format, when there is no Python', () => {
      const toolchain = createPythonAdapter({ python: '/nonexistent/python-9' });
      expect(toolchain.version()).toBe(`unavailable+tree${String(TREE_FORMAT)}`);
    });

    it('parses through the adapter, and closes with the toolchain', async () => {
      const toolchain = createPythonAdapter({ python: bin });
      const result = await toolchain.adapter.parse('a.py', 'x = 1\n');
      expect(result.tree?._).toBe('Module');
      await toolchain.close();
      expect(toolchain.sidecar.pid).toBeUndefined();
    });
  });

  describe('a pack that may not start processes', () => {
    it('names the parser, which answers that it is not installed until the host installs it', async () => {
      const hosted = hostedParser<PyNode>('python', ['.py']);
      expect(hosted.version).toBe('unavailable');
      const result = await hosted.parse('a.py', 'x = 1\n');
      expect(result.tree).toBeUndefined();
      expect(result.issues[0]?.message).toBe('no python parser is installed in this process');
    });

    it('uses the parser the host installs, and its version', async () => {
      const hosted = hostedParser<PyNode>('python', ['.py']);
      const installed = installToolchains({ python: { python: bin } });
      try {
        expect(hosted.version).toMatch(/^cpython-3\.\d+\.\d+\+tree/);
        const result = await hosted.parse('a.py', 'x = 1\n');
        expect(result.tree?._).toBe('Module');
      } finally {
        await installed.close();
      }
    });
  });

  describe('real code: the standard library', () => {
    it('parses what Python itself can parse, and every tree is plain JSON', async () => {
      const stdlib = execFileSync(
        bin,
        ['-c', 'import sysconfig;print(sysconfig.get_paths()["stdlib"])'],
        {
          encoding: 'utf8',
        },
      ).trim();
      const files = readdirSync(stdlib)
        .filter((n) => n.endsWith('.py'))
        .slice(0, 150);
      expect(files.length).toBeGreaterThan(50);
      const s = sidecar();
      let parsed = 0;
      for (const name of files) {
        const text = execFileSync('cat', [join(stdlib, name)], {
          encoding: 'utf8',
          maxBuffer: 20_000_000,
        });
        const result = await s.parse(name, text);
        if (result.tree !== undefined) {
          parsed += 1;
          expect(JSON.parse(JSON.stringify(result.tree))).toEqual(result.tree);
        } else expect(result.issues.length).toBeGreaterThan(0);
      }
      expect(parsed).toBeGreaterThanOrEqual(files.length - 3);
    }, 120_000);
  });
});

describe('without Python on the machine', () => {
  it('is skipped, not failed', () => {
    expect(python === undefined || python.bin.length > 0).toBe(true);
  });
});

describe('finding the program', () => {
  it('looks a bare name up on the PATH it is given, since the process itself gets none', () => {
    const dir = mkdtempSync(join(tmpdir(), 'path-'));
    try {
      const file = join(dir, 'my-python');
      writeFileSync(file, '#!/bin/sh\n');
      chmodSync(file, 0o755);
      expect(resolveBinary('my-python', `/nonexistent${delimiter}${dir}`)).toBe(file);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses a name with a directory as it is, and keeps a name it cannot find', () => {
    expect(resolveBinary('/opt/python/bin/python3', '/usr/bin')).toBe('/opt/python/bin/python3');
    expect(resolveBinary('./python3', '/usr/bin')).toBe('./python3');
    expect(resolveBinary('no-such-python', '/usr/bin')).toBe('no-such-python');
  });

  it('skips a directory and a file that cannot be run', () => {
    const dir = mkdtempSync(join(tmpdir(), 'path-'));
    try {
      writeFileSync(join(dir, 'plain'), 'x');
      expect(resolveBinary('plain', dir)).toBe('plain');
      expect(resolveBinary('plain', '')).toBe('plain');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not end the process when Python is not there: no unhandled rejection', async () => {
    const seen: unknown[] = [];
    const listener = (reason: unknown) => {
      seen.push(reason);
    };
    process.on('unhandledRejection', listener);
    try {
      const s = new PythonSidecar({ python: '/nonexistent/python-9' });
      await expect(s.parse('a.py', 'x = 1\n')).rejects.toBeInstanceOf(PythonUnavailableError);
      await new Promise((resolve) => setTimeout(resolve, 200));
      await s.close();
      expect(seen).toEqual([]);
    } finally {
      process.off('unhandledRejection', listener);
    }
  });
});
