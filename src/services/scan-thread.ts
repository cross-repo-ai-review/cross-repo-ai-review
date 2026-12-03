import { parentPort, workerData } from 'node:worker_threads';
import { AppError } from '../lib/errors.js';
import { scanDirectory } from './scan-directory.js';

/** What the scan thread sends back: the scan, or why there is none. */
export type ScanThreadMessage =
  | { ok: true; value: Awaited<ReturnType<typeof scanDirectory>> }
  | { ok: false; code: string | undefined; status: number | undefined; message: string };

// Runs one scan in a thread of its own (see `isolatedScanTree`).
if (parentPort === null) throw new Error('scan-thread.js must run as a worker thread');
const { repoId, dir } = workerData as { repoId: string; dir: string };
try {
  parentPort.postMessage({ ok: true, value: await scanDirectory(repoId, dir) });
} catch (error) {
  const message: ScanThreadMessage = {
    ok: false,
    code: error instanceof AppError ? error.code : undefined,
    status: error instanceof AppError ? error.status : undefined,
    message: error instanceof Error ? error.message : String(error),
  };
  parentPort.postMessage(message);
}
