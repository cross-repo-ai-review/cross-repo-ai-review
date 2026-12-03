import { describe, expect, it } from 'vitest';
import {
  checkPython,
  statementEnd,
  type MypyRunner,
  type PythonCheckInput,
} from '../../../src/review/type-check/mypy.js';

// mypy is not a dependency of the tests: set TEST_MYPY_PYTHON (a Python, or a wrapper that runs the
// worker image's) and TEST_MYPY_PATH (where mypy is installed, `/opt/mypy` in the image) to run them.
const python = process.env.TEST_MYPY_PYTHON;
const runner: MypyRunner = {
  python: python ?? 'python3',
  mypyPath: process.env.TEST_MYPY_PATH ?? '/opt/mypy',
  timeoutMs: 60_000,
  memoryMb: 1_024,
};

const lib = (sig: string) => ({
  'libs/acme/pyproject.toml': '[project]\nname = "acme-utils"\n',
  'libs/acme/src/acme_utils/__init__.py': `def parse(${sig}) -> dict[str, int]:\n    return {}\n`,
});
const input = (
  consumer: Record<string, string>,
  base: string,
  head: string,
  uses: { path: string; line: number }[],
): PythonCheckInput => ({
  consumer: { files: consumer, packageDir: 'svc' },
  provider: { packageDir: 'libs/acme', base: lib(base), head: lib(head) },
  uses,
});
const outcomes = async (i: PythonCheckInput, r: MypyRunner = runner) =>
  (await checkPython(i, r)).map(
    (o) =>
      `${o.path}:${String(o.line)} ${o.outcome}${o.outcome === 'breaks' ? ` ${o.message}` : o.outcome === 'not-checked' ? ` ${o.reason}` : ''}`,
  );

describe.skipIf(python === undefined)('mypy checks of a Python consumer', () => {
  it('confirms a call that no longer type-checks, also over several lines, and clears one that still does', async () => {
    const app = `from acme_utils import parse

a = parse("x", strict=True)
b = parse(
    "y",
)
`;
    expect(
      await outcomes(
        input({ 'svc/app.py': app }, 'text: str, strict: bool = False', 'text: str', [
          { path: 'svc/app.py', line: 3 },
          { path: 'svc/app.py', line: 4 },
        ]),
      ),
    ).toEqual([
      'svc/app.py:3 breaks mypy [call-arg]: Unexpected keyword argument "strict" for "parse"',
      'svc/app.py:4 clean',
    ]);
  }, 120_000);

  it('counts an error on a later line of the same call, where mypy reports an argument', async () => {
    const app = `from acme_utils import parse

c = parse(
    1,
)
`;
    const result = await outcomes(
      input({ 'svc/app.py': app }, 'text: object', 'text: str', [{ path: 'svc/app.py', line: 3 }]),
    );
    expect(result).toEqual([
      'svc/app.py:3 breaks mypy [arg-type]: Argument 1 to "parse" has incompatible type "int"; expected "str"',
    ]);
  }, 120_000);

  it("ignores the consumer's own errors, and never reads the repo's mypy configuration", async () => {
    const app = `from acme_utils import parse

n: int = parse("x")
`;
    const files = {
      'svc/app.py': app,
      // A plugin that would run code if this file were read.
      'svc/mypy.ini': '[mypy]\nplugins = evil_plugin\n',
      'svc/setup.cfg': '[mypy]\nplugins = evil_plugin\n',
    };
    expect(
      await outcomes(
        input(files, 'text: str', 'text: str, extra: int = 0', [{ path: 'svc/app.py', line: 3 }]),
      ),
    ).toEqual(['svc/app.py:3 clean']);
  }, 120_000);

  it('says not checked when mypy is missing, or past its time', async () => {
    const app = 'from acme_utils import parse\nparse("x")\n';
    const i = input({ 'svc/app.py': app }, 'text: str', 'text: int', [
      { path: 'svc/app.py', line: 2 },
    ]);
    expect(await outcomes(i, { ...runner, mypyPath: '/nowhere' })).toEqual([
      'svc/app.py:2 not-checked mypy is not installed',
    ]);
    expect(await outcomes(i, { ...runner, timeoutMs: 1 })).toEqual([
      'svc/app.py:2 not-checked the type-check took longer than 1 s',
    ]);
  }, 120_000);
});

describe('the end of a Python statement', () => {
  it('follows open brackets and backslashes, and not brackets in strings or comments', () => {
    const text = `x = f(\n  1,\n  "(",\n)\ny = 1 + \\\n  2\nz = g()  # (\nw = 3\n`;
    expect([1, 5, 7].map((l) => statementEnd(text, l))).toEqual([4, 6, 7]);
  });
});
