import type { ReadResult, RepoFiles } from '../contracts/repo-files.js';

/**
 * A repo held in memory. The conformance kit uses it to feed extractors corrupted copies of
 * fixtures without touching the disk; it obeys the same rules as a checked-out repo.
 */
export function memoryRepo(
  contents: ReadonlyMap<string, string>,
  order?: readonly string[],
): RepoFiles {
  const files: ReadonlySet<string> = new Set(order ?? [...contents.keys()].sort());
  return {
    files,
    read(file: string, maxBytes: number): Promise<ReadResult> {
      const text = files.has(file) ? contents.get(file) : undefined;
      if (text === undefined) {
        return Promise.resolve({
          ok: false,
          reason: 'missing',
          message: 'not a file in this repo',
        });
      }
      if (Buffer.byteLength(text, 'utf8') > maxBytes) {
        return Promise.resolve({
          ok: false,
          reason: 'too-large',
          message: `larger than ${maxBytes} bytes`,
        });
      }
      return Promise.resolve({ ok: true, text });
    },
  };
}
