import { z } from 'zod';
import type { ExposedContract } from '../../../src/extractors/contracts/contract.js';
import {
  matchFileRules,
  type FileRule,
  type PackageAnalysis,
  type RepoPackage,
} from '../../../src/extractors/contracts/detection.js';
import { ManifestReader } from '../../../src/extractors/contracts/manifest-reader.js';
import { baseName } from '../../../src/extractors/contracts/paths.js';
import {
  defineExtractor,
  defineLanguagePack,
  SDK_VERSION,
} from '../../../src/extractors/contracts/sdk.js';

/** Per-scan state of the pack: one reader, so each file is read and parsed once. */
interface FlagsSession {
  reader: ManifestReader;
}

/** What `flags.json` looks like in the first dialect, `flags-v1`. */
const flagsFile = z.object({
  flags: z.record(
    z.string().min(1).max(200),
    z.object({
      type: z.enum(['boolean', 'string', 'number']),
      default: z.union([z.boolean(), z.string(), z.number()]).optional(),
    }),
  ),
});

/** The line a flag is written on, or 1 when it cannot be found. */
function lineOf(text: string, name: string): number {
  const at = text.split('\n').findIndex((line) => line.includes(`"${name}"`));
  return at === -1 ? 1 : at + 1;
}

/** `feature-flags`: every flag a repo declares in `flags.json`, as one `config-key` contract. */
export const featureFlags = defineExtractor<FlagsSession>({
  name: 'feature-flags',
  version: '1.0.0',
  sdkVersion: SDK_VERSION,
  supports: [{ framework: 'flags-json', range: '*', dialect: 'flags-v1' }],
  detect: () => true,
  async extract(input, { session, signal }) {
    const exposes: ExposedContract[] = [];
    for (const file of [...input.files].sort()) {
      if (signal.aborted) break;
      if (baseName(file) !== 'flags.json') continue;
      const parsed = await session.reader.validated(file, 'json', flagsFile);
      const text = await session.reader.text(file);
      if (parsed === undefined || text === undefined) continue;
      for (const [name, flag] of Object.entries(parsed.flags).sort(([a], [b]) =>
        a.localeCompare(b),
      )) {
        exposes.push({
          kind: 'config-key',
          name: `flag:${name}`,
          location: { path: file, line: lineOf(text, name) },
          signature: {
            type: flag.type,
            ...(flag.default !== undefined && { default: flag.default }),
          },
          confidence: 'high',
          dialect: 'flags-v1',
        });
      }
    }
    return {
      exposes,
      consumes: [],
      problems: session.reader.problems.filter((p) => input.files.includes(p.path)),
    };
  },
});

const FLAG_FILE_RULES: readonly FileRule[] = [
  { pattern: /^flags\.json$/, label: 'flags-json', kind: 'signal', extractors: ['feature-flags'] },
];

/** A language pack with no language: it only names the files its extractor reads. */
export const flagsPack = defineLanguagePack<FlagsSession>({
  id: 'flags',
  version: '1.0.0',
  sdkVersion: SDK_VERSION,
  languages: [],
  extensions: [],
  parsers: [],
  extractors: [featureFlags],
  createSession: (repo) => Promise.resolve({ reader: new ManifestReader(repo) }),
  detection: {
    analyse(pkg: RepoPackage): Promise<PackageAnalysis | undefined> {
      const detections = matchFileRules(FLAG_FILE_RULES, pkg.files);
      if (detections.length === 0) return Promise.resolve(undefined);
      return Promise.resolve({
        languages: [],
        detections,
        applicable: [...new Set(detections.flatMap((d) => d.extractors))],
        runtimes: [],
      });
    },
  },
});
