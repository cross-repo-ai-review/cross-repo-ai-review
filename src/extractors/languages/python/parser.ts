import type { PyNode } from '../../contracts/python-tree.js';
import { hostedParser } from '../../contracts/toolchain.js';

/** The host's `ast` sidecar, named here so the pack and its session use the same parser. */
export const pythonParser = hostedParser<PyNode>('python', ['.py']);
