import { parentPort } from 'node:worker_threads';

// A scan that fails the way the hub's own errors do: with a stable code.
parentPort?.postMessage({ ok: false, code: 'BRAIN_TOO_LARGE', status: 422, message: 'too big' });
