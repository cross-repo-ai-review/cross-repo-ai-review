import type { BrainVersionDoc } from '../../src/brain/documents.js';
import { buildLinkReports } from '../../src/brain/link-report.js';
import { linkRepos, type LinkInput } from '../../src/brain/linker.js';
import { memoryRepo } from '../../src/extractors/core/memory-repo.js';
import { defaultRegistry } from '../../src/extractors/core/packs.js';
import { runExtractors } from '../../src/extractors/core/pipeline.js';
import { detectRepoStack } from '../../src/extractors/detect/detect.js';

/** Detects the stack of an in-memory repo and runs every available extractor on it. */
export async function scanFiles(repoId: string, files: Record<string, string>) {
  const repo = memoryRepo(new Map(Object.entries(files)));
  const registry = defaultRegistry();
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: registry.availableExtractors(),
    registry,
  });
  const result = await runExtractors({ repoId, repo, profile, registry });
  return { profile, result };
}

/** A scanned repo as a stored brain version (version 1), for tests that need not use a store. */
export async function versionOf(
  repoId: string,
  files: Record<string, string>,
): Promise<BrainVersionDoc> {
  const { profile, result } = await scanFiles(repoId, files);
  return {
    schemaVersion: 1,
    repoId,
    version: 1,
    commitSha: 'main',
    stack: profile,
    exposes: result.exposes,
    consumes: result.consumes,
    problems: result.problems,
    extractorVersions: result.extractorVersions,
    parserVersions: result.parserVersions,
    contentHash: '',
    scannedAt: new Date(0),
  };
}

/** The link reports the index would hold for these repos, so tests read what production reads. */
export function reportsOf(docs: readonly (LinkInput & { version: number })[]) {
  const reports = buildLinkReports(
    docs,
    linkRepos(docs),
    docs.map((d) => d.repoId),
  );
  return Object.fromEntries(reports.map((r) => [r.repoId, r]));
}

const viteConfig = (federation: string) => `import { defineConfig } from 'vite';
import { federation } from '@module-federation/vite';
export default defineConfig({ plugins: [federation(${federation})] });
`;

const manifest = (name: string) =>
  JSON.stringify({
    name,
    private: true,
    dependencies: { react: '19.1.0' },
    devDependencies: { '@module-federation/vite': '1.23.3', vite: '7.1.0' },
  });

/**
 * A host whose federation `name` is `shell`, exposing `./ui` with the given components. It
 * declares `remotes` (federation names of the remotes it loads), whether or not they are tracked.
 */
export function mfeHost(
  components: readonly string[],
  remotes: readonly string[] = [],
): Record<string, string> {
  const declared = remotes
    .map((r) => `${r}: { type: 'module', name: '${r}', entry: 'http://localhost/${r}.js' }`)
    .join(', ');
  return {
    'package.json': manifest('host'),
    'vite.config.js': viteConfig(
      `{ name: 'shell', exposes: { './ui': './src/ui.jsx' }${declared === '' ? '' : `, remotes: { ${declared} }`} }`,
    ),
    'src/ui.jsx': components
      .map((c) => `export function ${c}({ label }) { return <button>{label}</button>; }\n`)
      .join(''),
  };
}

/**
 * A remote that loads `shell` under the alias `host` and renders the given components. With
 * `exposed` it also exposes `./App`, so other repos can load it by its federation name.
 */
export function mfeRemote(
  name: string,
  components: readonly string[],
  exposed = false,
): Record<string, string> {
  return {
    'package.json': manifest(name),
    'vite.config.js': viteConfig(
      `{ name: '${name}', ${exposed ? `exposes: { './App': './src/App.jsx' }, ` : ''}remotes: { host: { type: 'module', name: 'shell', entry: 'http://localhost:5173/remoteEntry.js' } } }`,
    ),
    'src/App.jsx': `import { ${components.join(', ')} } from 'host/ui';
export function App() { return <>${components.map((c) => `<${c} label="x" />`).join('')}</>; }
`,
  };
}
