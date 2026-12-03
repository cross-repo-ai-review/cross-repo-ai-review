import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { TypeCheckInput, TypeCheckOutcome } from './typescript.js';

export interface TypeCheckLimits {
  /** How long one check may take. */
  timeoutMs: number;
  /** The thread's heap. */
  memoryMb: number;
}

export const DEFAULT_TYPE_CHECK_LIMITS: TypeCheckLimits = { timeoutMs: 60_000, memoryMb: 1_024 };

/**
 * Runs a TypeScript check in a thread of its own,
 * so a file that makes the checker spin or eat memory is stopped from outside: past the time
 * limit the thread is terminated, past its heap it dies alone. Either way every use is
 * `not-checked` with the reason, and the review goes on. Never rejects.
 */
export function runTypeCheck(
  input: TypeCheckInput,
  limits: TypeCheckLimits = DEFAULT_TYPE_CHECK_LIMITS,
  entry?: URL,
): Promise<TypeCheckOutcome[]> {
  // Compiled, the entry is a sibling .js file; from source (tests, `tsx`) it is the .ts file.
  const extension = path.extname(fileURLToPath(import.meta.url));
  const module = entry ?? new URL(`./thread${extension}`, import.meta.url);
  const execArgv = extension === '.ts' ? ['--import', 'tsx'] : [];
  const unchecked = (reason: string): TypeCheckOutcome[] =>
    input.uses.map((u) => ({ path: u.path, line: u.line, outcome: 'not-checked', reason }));

  return new Promise((resolve) => {
    const thread = new Worker(module, {
      workerData: input,
      resourceLimits: { maxOldGenerationSizeMb: limits.memoryMb },
      execArgv,
    });
    let done = false;
    const finish = (value: TypeCheckOutcome[]): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      void thread.terminate();
      resolve(value);
    };
    const timer = setTimeout(() => {
      finish(
        unchecked(
          `the type-check took longer than ${String(Math.max(1, Math.ceil(limits.timeoutMs / 1000)))} s`,
        ),
      );
    }, limits.timeoutMs);
    thread.once('message', (message: TypeCheckOutcome[]) => {
      finish(message);
    });
    thread.once('error', (error: Error & { code?: string }) => {
      finish(
        unchecked(
          error.code === 'ERR_WORKER_OUT_OF_MEMORY'
            ? `the type-check needed more than ${String(limits.memoryMb)} MB`
            : 'the type-check stopped with an error',
        ),
      );
    });
    thread.once('exit', () => {
      finish(unchecked('the type-check stopped with an error'));
    });
  });
}
