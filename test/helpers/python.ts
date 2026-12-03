import { execFileSync } from 'node:child_process';

/** The newest Python 3.8 or later on this machine, or `undefined`. `TEST_PYTHON` names one to use. */
export function findPython(): { bin: string; version: [number, number] } | undefined {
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
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
      ).trim();
      const [major, minor] = out.split(' ').map(Number);
      if (major === 3 && minor !== undefined && minor >= 8) return { bin, version: [major, minor] };
    } catch {
      // Not installed: try the next.
    }
  }
  return undefined;
}
