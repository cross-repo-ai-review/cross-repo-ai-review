import type { ExposedContract } from '../../../src/extractors/contracts/contract.js';
import {
  defineLanguagePack,
  SDK_VERSION,
  type ExtractContext,
  type ExtractInput,
  type ExtractOutput,
  type ExtractorManifest,
  type LanguagePack,
} from '../../../src/extractors/contracts/sdk.js';

/** A fake `.fake` language for testing the pipeline and the conformance kit. */
export function fakeExtractor(
  name: string,
  extract: (
    input: ExtractInput,
    context: ExtractContext<unknown>,
  ) => Promise<ExtractOutput> | ExtractOutput,
  supports: ExtractorManifest['supports'] = [{ framework: 'fake', range: '>=1', dialect: 'v1' }],
): ExtractorManifest {
  return {
    name,
    version: '1.0.0',
    sdkVersion: SDK_VERSION,
    supports,
    detect: () => true,
    extract: (input, context) => Promise.resolve().then(() => extract(input, context)),
  };
}

export function fakePack(
  extractors: ExtractorManifest[],
  createSession: () => Promise<unknown> = () => Promise.resolve({}),
): LanguagePack {
  return defineLanguagePack({
    id: 'fake',
    version: '1.0.0',
    sdkVersion: SDK_VERSION,
    languages: ['fake'],
    extensions: ['.fake'],
    parsers: [
      {
        id: 'fake-parser',
        version: '2.0.0',
        extensions: ['.fake'],
        parse: () => ({ tree: null, issues: [] }),
      },
    ],
    extractors,
    createSession,
    detection: {
      languageExtractor: 'fake-modules',
      analyse: (pkg) =>
        Promise.resolve(
          pkg.files.some((f) => f.endsWith('.fake'))
            ? {
                languages: ['fake'],
                detections: [],
                applicable: extractors.map((e) => e.name),
                runtimes: [],
              }
            : undefined,
        ),
    },
  });
}

/** One exported function per `.fake` file, named after the file. */
export async function exportsPerFile(
  input: ExtractInput,
  context: ExtractContext<unknown>,
): Promise<ExtractOutput> {
  const exposes: ExposedContract[] = [];
  for (const file of [...input.files].sort()) {
    const read = await context.repo.read(file, 10_000);
    if (!read.ok) continue;
    const name = read.text.trim().split(/\s+/)[0];
    if (name !== undefined && /^\w+$/.test(name)) {
      exposes.push({
        kind: 'function',
        name,
        location: { path: file, line: 1 },
        signature: { params: [] },
        confidence: 'high',
      });
    }
  }
  return { exposes, consumes: [], problems: [] };
}
