import { read, type Live } from '../lib/live-value.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { AppError } from '../lib/errors.js';
import { ScanAbortedError, ScanOutOfMemoryError, ScanWorkerCrashedError } from './scan-errors.js';
import type { ScanTree } from './scan.js';
import type { ScanThreadMessage } from './scan-thread.js';

export interface IsolatedScanOptions {
  /** Heap the scan thread may use before it is stopped. Read for each scan, so a change applies to the next one. */
  memoryMb: Live<number>;
  /** The thread's entry module; tests point it at one that misbehaves. */
  entry?: URL;
}

/**
 * Scans in a thread of its own (architecture: Limit of in-process budgets). A parser that never
 * yields to the event loop cannot be interrupted from inside, so the scan runs where it can be
 * stopped from outside: when the signal aborts (the job's time ran out, the worker is shutting
 * down, the brain lock was lost) the thread is terminated, and a thread that runs past its heap
 * limit dies alone. Either way the worker keeps its event loop, so brain lock heartbeats and
 * other scans carry on. The repo is only read by the thread; nothing is shared with the worker.
 */
export function isolatedScanTree({ memoryMb, entry }: IsolatedScanOptions): ScanTree {
  // Compiled, the entry is a sibling .js file; from source (tests, `tsx`) it is the .ts file,
  // which the thread needs the tsx loader to run.
  const extension = path.extname(fileURLToPath(import.meta.url));
  const module = entry ?? new URL(`./scan-thread${extension}`, import.meta.url);
  const execArgv = extension === '.ts' ? ['--import', 'tsx'] : [];

  return (repoId, dir, signal) => {
    const heapMb = read(memoryMb);
    return new Promise((resolve, reject) => {
      if (signal?.aborted === true) {
        reject(new ScanAbortedError());
        return;
      }
      const thread = new Worker(module, {
        workerData: { repoId, dir },
        resourceLimits: { maxOldGenerationSizeMb: heapMb },
        execArgv,
      });
      let done = false;
      const finish = (settle: () => void): void => {
        if (done) return;
        done = true;
        signal?.removeEventListener('abort', onAbort);
        void thread.terminate();
        settle();
      };
      const onAbort = (): void => {
        finish(() => {
          reject(new ScanAbortedError());
        });
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      thread.once('message', (message: ScanThreadMessage) => {
        finish(() => {
          if (message.ok) resolve(message.value);
          else if (message.code !== undefined)
            reject(new AppError(message.code, message.message, message.status));
          else reject(new ScanWorkerCrashedError(message.message));
        });
      });
      thread.once('error', (error: Error & { code?: string }) => {
        finish(() => {
          reject(
            error.code === 'ERR_WORKER_OUT_OF_MEMORY'
              ? new ScanOutOfMemoryError(heapMb)
              : new ScanWorkerCrashedError(error.message),
          );
        });
      });
      thread.once('exit', (code) => {
        finish(() => {
          reject(new ScanWorkerCrashedError(`it exited with code ${code}`));
        });
      });
    });
  };
}
