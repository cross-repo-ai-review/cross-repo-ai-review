import { execFileSync } from 'node:child_process';
import type { PyNode } from '../../contracts/python-tree.js';
import type { ParserAdapter } from '../../contracts/sdk.js';
import { PythonSidecar, resolveBinary, TREE_FORMAT, type SidecarOptions } from './sidecar.js';

// The Python parser behind the SDK's interface, run by the host
// because a pack may not start processes. One sidecar process per worker, started when the first
// file is parsed and shared by every scan.

export interface PythonToolchain {
  adapter: ParserAdapter<PyNode | undefined>;
  sidecar: PythonSidecar;
  /** The parser version, `cpython-3.14.8+tree1`, or `unavailable+tree1`. */
  version(): string;
  close(): Promise<void>;
}

/**
 * The parser version: the interpreter and the tree format. It is part of every cache key and of a
 * brain version's record, so a newer Python or a change to the tree rescans what it parsed. It is
 * read from the interpreter itself, once, and answers `unavailable+tree1` when there is none, so a
 * scan without Python is never mistaken for one with.
 */
function probeVersion(bin: string): string {
  const unavailable = `unavailable+tree${String(TREE_FORMAT)}`;
  try {
    const out = execFileSync(
      resolveBinary(bin),
      [
        '-I',
        '-S',
        '-B',
        '-c',
        'import sys;print(sys.implementation.name, "{}.{}.{}".format(*sys.version_info[:3]))',
      ],
      { env: {}, timeout: 10_000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
    return /^[a-z]+ \d+\.\d+\.\d+$/.test(out)
      ? `${out.replace(' ', '-')}+tree${String(TREE_FORMAT)}`
      : unavailable;
  } catch {
    return unavailable;
  }
}

export function createPythonAdapter(options: SidecarOptions = {}): PythonToolchain {
  const sidecar = new PythonSidecar(options);
  let version: string | undefined;
  const read = () => (version ??= probeVersion(options.python ?? 'python3'));
  return {
    sidecar,
    version: read,
    close: () => sidecar.close(),
    adapter: {
      id: 'python',
      get version() {
        return read();
      },
      extensions: ['.py'],
      parse: (file, text) => sidecar.parse(file, text),
    },
  };
}
