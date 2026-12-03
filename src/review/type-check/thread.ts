import { parentPort, workerData } from 'node:worker_threads';
import { checkTypes, type TypeCheckInput } from './typescript.js';

// Runs one TypeScript check in a thread of its own (see `run.ts`).
if (parentPort === null) throw new Error('thread.js must run as a worker thread');
parentPort.postMessage(checkTypes(workerData as TypeCheckInput));
