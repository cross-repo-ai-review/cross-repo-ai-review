# Guide: writing an extractor

For someone who wants the hub to understand something it does not yet: a framework, a file format, a way of calling a service. An **extractor** reads the files of one package and says what that package **exposes** to others and what it **consumes** from others. The hub does the rest: it links consumers to providers, compares versions and warns on a pull request that breaks someone.

Read first: [Extensibility and versioning](../architecture/extensibility-and-versioning.md) and [design rationale](../architecture/design-rationale.md#language-packs-dialects-and-versioned-contracts) for why it is built this way, and the "Extractor contract" section of [`CLAUDE.md`](../../CLAUDE.md) for the rules. This guide is the walk-through. Its example is real code, in [`test/extractors/authoring/`](../../test/extractors/authoring/flags-pack.ts), run by `pnpm test`: a test fails if this page stops showing it.

## The pieces

| Piece | What it is | Where |
| --- | --- | --- |
| **Pack** | A folder for one language or file family: what files it claims, how it spots its technologies, its parsers and its extractors. | `src/extractors/languages/<id>/pack.ts` |
| **Extractor** | One manifest and one `extract()` function that returns contracts. A pack has several. | `src/extractors/languages/<id>/extractors/<name>/` |
| **Dialect** | The way one framework version writes things. A new major version is a new dialect, never an edit of an old one. | one file per dialect in the extractor |
| **Session** | State the pack builds once per scan and gives to all its extractors: parsed files, a manifest reader. | `createSession` in the pack |
| **Contract** | One thing exposed or consumed, with a kind, a name, a place in the code and a `signature` (any JSON). | `src/extractors/contracts/contract.ts` |

A new framework in a language that has a pack is a new extractor in that pack. A new file format that belongs to no language goes in the `neutral` pack. A new language is a new pack.

## Rules that are enforced

- **An extractor is pure.** Same input, same output. It never runs repo code: no install, no build, no `require` of a config file. Config files are parsed and evaluated statically.
- **It reads files only through what it is given** (`session.reader`, or `repo` in the context). Importing `fs`, `net`, `http`, `child_process` or `worker_threads` in a pack fails lint, and so does importing from outside `contracts/` and your own folder (`eslint-rules/pack-boundaries.js`).
- **It never crashes a scan.** Unknown syntax, a file it cannot parse, a surprise: record a problem (`{ path, message }`) and return what it has. A file that could not be read fully counts as not fully scanned, and the hub says so.
- **Options from the repo file are untrusted.** `context.options` is the extractor's block of `.cross-repo-ai-review.yml` (`extractors.<name>`), absent when the repo declares none. The config parser checks only the keys that name files, so validate the rest before use.
- **It watches `context.signal`** in long loops. The time budget is 60 seconds by default, and an extractor that runs over is stopped and recorded as a timeout.
- **It returns only valid contracts**, with locations that are files of the repo. The core checks and rejects the rest.
- **Every output change is versioned.** Major: contract names or kinds change. Minor: it finds more. Patch: a wrong output is fixed. Any change invalidates the cached results of the extractor, and scans from different versions are never compared, so an upgrade is never blamed on a pull request. Contract ids never contain the extractor's version.
- **A text found in scanned code is data.** Names and paths you return end up in comments on pull requests; the hub escapes them there, but do not build instructions or markup from them.

## A worked example: feature flags

A repo declares its feature flags in `flags.json`. We want each flag to be a contract, so that a pull request that removes `new-checkout` can be checked against whoever reads it. The whole example is below. It is one file, because it is small; a real pack has a folder per extractor.

```ts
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
```

What each part does:

- **`flagsFile`** is a zod schema for the file. `session.reader.validated(file, 'json', schema)` parses the file once for the whole scan and, when it does not match, records a problem such as "Unexpected structure" and gives back `undefined`. The extractor skips that file and goes on.
- **`defineExtractor`** checks the manifest: a kebab-case `name`, a semantic `version`, the `sdkVersion` the extractor was written for, and `supports`, the framework version ranges it handles, each mapped to a **dialect**. Here there is one. When `flags.json` gets a second format, you add `flags-v2` with its range, a function that reads it, and fixtures. You do not change `flags-v1`.
- **`detect`** says whether the extractor applies to a package. The pack's detection has already narrowed the choice by file name; return `true` unless there is a better test, such as a dependency range.
- **`extract`** loops over the files it was given, sorted so the output is stable, and builds contracts. `kind` is one of the closed list in `CONTRACT_KINDS` (`config-key` fits a flag). `name` is what a consumer will use to refer to it. `signature` is anything that describes it, as JSON: the diff compares signatures, and the parts it knows how to grade (props, parameters, status codes, request and response fields) have their own keys; anything else is compared as a whole.
- **`confidence`** is `high` when it is read from the code and `possible` when it is inferred, dynamic or from a version nobody tested.
- **The pack** says which files are of interest (`matchFileRules` on file names here, so `flags.json` selects `feature-flags`), how to build the session, and lists its extractors. It has no `languages`, no `extensions` and no parser, because this format needs none. A pack for a language adds its extensions and a `ParserAdapter` (see `languages/python` for a parser that runs in another process, and `languages/js` for one in-process).

A **consumer** side is the other half: an extractor can also return `consumes`, each with a `reference` (`specifier` and `name`, as written in the code), its `usages` (where, a snippet, and `details` such as the fields it reads), and the `evidence` that found it. The hub's linker matches a consumed reference to an exposed contract by kind, name and, for HTTP, host and path. For the flags, a JavaScript extractor that finds `flags.get('new-checkout')` would return a `config-key` use with `reference: { specifier: 'flags', name: 'new-checkout' }`.

## Fixtures: write them first

An extractor needs golden fixtures, one folder per dialect:

```text
test/fixtures/<pack>/<extractor>/<dialect>/            the files of a small repo, and expected.json
test/fixtures/<pack>/<extractor>/<dialect>--<label>/   more cases of the same dialect
```

For the example, `test/fixtures/flags/feature-flags/flags-v1/` holds a `flags.json` and an `expected.json` with the contracts you expect. Write the repo and the expectation before the code, then make the code produce it. Cover the ordinary case, a file the extractor must skip, and at least one real-world shape. Every dialect in `supports` needs a fixture, and every old dialect's fixtures must keep passing unchanged when you add a new one.

## The conformance kit

`pnpm test` runs `checkConformance` on every registered pack and extractor. It checks that the output is valid against the schema, that two runs and a run with the files in reverse order give the same output, that the output equals `expected.json`, that truncated, emptied and garbage versions of your files never make the extractor fail or time out, and that every dialect has a fixture. The example's test runs the same kit on the example (`test/extractors/authoring/flags-pack.test.ts`). To see the result of a change to the output, read the diff of `expected.json` in your pull request: that file is the reviewable record of what the extractor now says.

## Registering it

A pack is registered in one place, `src/extractors/core/packs.ts`:

```ts
return new PackRegistry().register(jsPack).register(pythonPack).register(neutralPack).register(flagsPack);
```

Apart from that line, no file outside your pack should change. If one has to, open an issue first: it means the SDK is missing something. A new extractor in an existing pack is added to that pack's `extractors` list instead, and its name is added to the catalog (`KNOWN_EXTRACTOR_NAMES` in `contracts/profile.ts`) so it is listed in order. Names the catalog does not know are still run, after the known ones.

Loading a pack from outside this repository, without a fork, is not designed yet.

## Before you open the pull request

1. `pnpm typecheck`, `pnpm lint`, `pnpm format:check` and `pnpm test` pass.
2. The fixtures and their `expected.json` are in the pull request, and the old dialects' did not change.
3. The extractor's `version` moved as the output did, and the support table in [Extensibility and versioning](../architecture/extensibility-and-versioning.md#supported-versions) lists the new range.
4. The architecture's extractor catalog ([Stack detection and extractors](../architecture/stack-detection-and-extractors.md)) has a row for it, and `CHANGELOG.md` a short entry.
5. The description says what you did **not** test, such as a framework version you had no repo for.
6. If scanning real repositories is how you know it works, say which, and what it found. The project's own test sets (`pnpm eval:mfe`, `pnpm eval:services`, `pnpm eval:python-services`) show how to score an extractor against an answer key written by hand.
