import {
  constantOf,
  isPyNode,
  nodesOfType,
  type PyNode,
} from '../../../../contracts/python-tree.js';
import type { ConsumedContract } from '../../../../contracts/contract.js';
import { defineExtractor, SDK_VERSION } from '../../../../contracts/sdk.js';
import type { UsageDetails } from '../../../../contracts/usage-details.js';
import { collectImports, qualified, type PyImport } from '../../imports.js';
import type { PythonSession } from '../../session.js';

const MAX_USAGES_PER_VARIABLE = 50;

/**
 * `env-config`, consumer side for Python: the environment variables the code reads,
 * `os.environ["X"]` (required), `os.environ.get("X")` and `os.getenv("X")` (optional, unless
 * the read is a subscript), also through `from os import environ, getenv`. pydantic-settings
 * and Django settings come later.
 */
export const pythonEnvConfig = defineExtractor<PythonSession>({
  name: 'env-config',
  version: '1.0.0',
  sdkVersion: SDK_VERSION,
  supports: [{ framework: 'python-env', range: '*', dialect: 'py-env' }],
  detect: () => true,
  async extract(input, { session, signal }) {
    const byName = new Map<string, ConsumedContract>();
    for (const file of [...input.files].filter((f) => f.endsWith('.py')).sort()) {
      if (signal.aborted) break;
      const tree = await session.sources.get(file);
      if (tree === undefined) continue;
      const source = (await session.sources.text(file))?.split('\n') ?? [];
      for (const read of findEnvReads(tree)) {
        const line = read.node.line ?? 1;
        const usage = {
          location: { path: file, line },
          snippet: (source[line - 1] ?? '').trim().slice(0, 200),
          details: { required: read.required } satisfies UsageDetails,
        };
        const existing = byName.get(read.name);
        if (existing === undefined) {
          byName.set(read.name, {
            kind: 'env-var',
            reference: { specifier: 'env', name: read.name },
            usages: [usage],
            confidence: 'high',
            evidence: 'env-read',
            dialect: 'py-env',
          });
        } else if (existing.usages.length < MAX_USAGES_PER_VARIABLE) {
          existing.usages.push(usage);
        }
      }
    }
    const consumes = [...byName.values()].sort((a, b) =>
      a.reference.name.localeCompare(b.reference.name),
    );
    return { exposes: [], consumes, problems: [] };
  },
});

function findEnvReads(module: PyNode): { name: string; node: PyNode; required: boolean }[] {
  const imports: ReadonlyMap<string, PyImport> = collectImports(module);
  const reads: { name: string; node: PyNode; required: boolean }[] = [];
  const literal = (node: unknown): string | undefined => {
    const value = constantOf(isPyNode(node) ? node : undefined);
    return typeof value === 'string' ? value : undefined;
  };
  for (const node of nodesOfType(module, 'Subscript', 'Call')) {
    if (node._ === 'Subscript') {
      const name =
        qualified(node['value'], imports) === 'os.environ' ? literal(node['slice']) : undefined;
      if (
        name !== undefined &&
        node['ctx'] !== undefined &&
        isPyNode(node['ctx']) &&
        node['ctx']._ === 'Load'
      )
        reads.push({ name, node, required: true });
      continue;
    }
    const callee = qualified(node['func'], imports);
    if (callee !== 'os.getenv' && callee !== 'os.environ.get') continue;
    const name = Array.isArray(node['args']) ? literal(node['args'][0]) : undefined;
    if (name !== undefined) reads.push({ name, node, required: false });
  }
  return reads;
}
