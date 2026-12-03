import { provideToolchain } from '../contracts/toolchain.js';
import { createPythonAdapter, type PythonToolchain } from './python/adapter.js';
import type { SidecarOptions } from './python/sidecar.js';

export interface ToolchainOptions {
  /** The Python to run, from `PYTHON_BIN`. */
  python?: SidecarOptions;
}

export interface InstalledToolchains {
  python: PythonToolchain;
  /** Stops what was started. */
  close(): Promise<void>;
}

/**
 * Installs the parsers that run in a process of their own, for the packs that name them
 * (`hostedParser`). Called once by whatever runs scans: the worker and the local scan tool.
 */
export function installToolchains(options: ToolchainOptions = {}): InstalledToolchains {
  const python = createPythonAdapter(options.python);
  provideToolchain(python.adapter);
  return { python, close: () => python.close() };
}
