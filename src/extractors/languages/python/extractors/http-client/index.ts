import type { ConsumedContract } from '../../../../contracts/contract.js';
import { defineExtractor, SDK_VERSION } from '../../../../contracts/sdk.js';
import type { UsageDetails } from '../../../../contracts/usage-details.js';
import type { PythonSession } from '../../session.js';
import { findPythonHttpCalls } from './calls.js';

const MAX_USAGES_PER_CONTRACT = 50;

/**
 * `http-client` for Python: the HTTP calls a package makes through `requests`, `httpx` and
 * `aiohttp`, directly or through a session or client (with its `base_url`), as `http-endpoint`
 * uses. The reference is the method and the URL template as written (`{env:CATALOG_URL}/items/{id}`),
 * read through f-strings, `+`, constants and `os.environ` / `os.getenv`. The linker matches it to
 * a provider's route. A URL with no literal part is skipped, and one that starts with an unknown
 * value is `possible`.
 */
export const pythonHttpClient = defineExtractor<PythonSession>({
  name: 'http-client',
  version: '1.1.0',
  sdkVersion: SDK_VERSION,
  supports: [{ framework: 'python-http-clients', range: '*', dialect: 'py-clients' }],
  detect: () => true,
  async extract(input, { session, signal }) {
    const byKey = new Map<string, ConsumedContract>();
    for (const file of [...input.files].filter((f) => f.endsWith('.py')).sort()) {
      if (signal.aborted) break;
      const tree = await session.sources.get(file);
      if (tree === undefined) continue;
      const source = await session.sources.text(file);
      const lines = (node: { line?: number }) =>
        (source?.split('\n')[(node.line ?? 1) - 1] ?? '').trim().slice(0, 200);
      for (const call of findPythonHttpCalls(tree, lines)) {
        const key = `${call.method} ${call.url.text}`;
        const usage = {
          location: { path: file, line: call.line },
          snippet: call.snippet,
          details: { client: call.client, ...call.details } satisfies UsageDetails,
        };
        const existing = byKey.get(key);
        if (existing === undefined) {
          byKey.set(key, {
            kind: 'http-endpoint',
            reference: { specifier: call.url.text, name: call.method },
            usages: [usage],
            confidence: call.url.anchored && call.method !== 'ANY' ? 'high' : 'possible',
            evidence: 'http-call',
            dialect: 'py-clients',
          });
        } else if (existing.usages.length < MAX_USAGES_PER_CONTRACT) {
          existing.usages.push(usage);
        }
      }
    }
    const consumes = [...byKey.values()].sort(
      (a, b) =>
        a.reference.specifier.localeCompare(b.reference.specifier) ||
        a.reference.name.localeCompare(b.reference.name),
    );
    return { exposes: [], consumes, problems: [] };
  },
});
