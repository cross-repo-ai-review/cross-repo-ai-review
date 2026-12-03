## Extensibility and versioning

The set of languages will grow, every supported framework and toolchain will release new major versions, and older versions stay in use for years, sometimes in the same repo. The design has to add the new without breaking the old, and without editing the engine each time. The decision and the alternatives considered are recorded in [design rationale](design-rationale.md#language-packs-dialects-and-versioned-contracts).

### Language packs

Each language is a self-contained **pack**. The core pipeline (detect, route files, parse once, extract, validate, link) knows no language; it loads packs through a registry.

```text
src/extractors/
  core/            pipeline, pack registry, file routing, budgets, cache keys   (no language code)
  contracts/       versioned contract schemas (zod), contract ids, the extractor SDK
  detect/          detection engine; the rules come from the packs
  languages/
    js/            pack.ts · detection/ · parse/ · static/ · config/ · extractors/{modules, react, vue, …}/
    python/        pack.ts · detection/ · parse/ · extractors/{modules, http, …}/
    neutral/       pack.ts · rules.ts · extractors/{openapi, sql, env-config, graphql}/   (file formats, no language)
```

A pack is described by one manifest:

```ts
export default defineLanguagePack({
  id: 'js',
  version: '1.0.0',
  sdkVersion: 1,
  languages: ['javascript', 'typescript'],
  extensions: ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.vue', '.svelte', '.astro'],
  detection: jsDetection,         // workspaces, dependency, config-file and lockfile rules
  parsers: [typescriptAdapter],   // behind the ParserAdapter interface
  extractors: [jsModules, react, moduleFederation, npmPackage /* … */],
});
```

- **Detection.** Each pack answers two questions for stack detection: which directories are packages in its ecosystem (npm workspaces, Python projects), and what it finds in each package (languages, frameworks, bundler, applicable extractors). The engine merges the answers in registration order. An extension no registered pack claims, such as `.go` today, is reported as unsupported; registering a Go pack removes it from that list without any other change.
- **Routing.** A file goes to the packs that claim its extension, plus the `neutral` pack for the formats it understands. Each pack parses it once, and all of the pack's extractors share the tree.
- **Boundaries, enforced in CI.** A pack imports only from `contracts/` and its own folder. The core reaches packs only through the registry. An extractor gets read-only file access through its `context` and may not import the file system, network or child-process modules. ESLint import restrictions fail the build on any violation.
- **Shared contract kinds.** A kind that exists in several languages (`http-client`, `db-schema`, `events`) has one name and one output type in `contracts/`, and one implementation per pack. The linker and the review never need to know which language produced a contract.
- **Growing into packages.** Packs are folders today. Because of the boundaries, a pack can move into its own workspace package, with its own release cycle or outside maintainers, without code changes.

### Framework versions: dialects

An extractor declares the framework versions it supports and maps each range to a **dialect**, each in its own file:

```ts
export const svelte = defineExtractor({
  name: 'svelte',
  version: '2.1.0',
  sdkVersion: 1,
  supports: [
    { framework: 'svelte', range: '>=3 <5', dialect: 'legacy' },  // export let, on:click
    { framework: 'svelte', range: '>=5', dialect: 'runes' },     // $props(), onclick
  ],
  detect: (profile) => profile.frameworks.some((f) => f.startsWith('svelte@')),
  extract: (files, context) => runDialects(files, context),
});
```

How a dialect is chosen:

1. The framework version from the stack profile (the lockfile version, else the lowest version the declared range allows) selects the candidate dialect.
2. **Syntax decides per file.** Each dialect has a cheap check for its own markers (for example `$props(` for Svelte runes), so a repo halfway through a migration is read correctly file by file.
3. **A newer major than any dialect** (React 20 before it is supported) runs on the newest dialect. Ranges therefore end at the newest tested major (`>=19.0.0 <20.0.0`, never an open `>=19.0.0`), and a prerelease counts as its release (`19.0.0-rc.1` is React 19). Its results are marked `possible`, and coverage reports "react 20: untested version". **An older one** runs on the oldest dialect with the same marking. Neither crashes, and neither is claimed as supported.
4. **Adding a major version** means a new dialect file and its golden fixtures. Existing dialects and their fixtures are not touched, so older versions cannot regress unnoticed.
5. **No version still in use is dropped.** Every major version in the [supported versions](#supported-versions) table is covered by a dialect. A dialect is removed only when no scanned repo uses it any more, and after an announcement in `CHANGELOG.md` one minor release ahead.

### Supported versions

**Every major version in real use today is supported, from the minimum stated below.** New major versions are added as dialects when they are released. A version is dropped only when no scanned repo uses it any more, and only after a changelog notice. The support table generated from the extractor manifests (`docs/support.md`) must cover every row; CI fails if a row has no dialect and fixtures.

| Area | Supported from (dialects) |
| --- | --- |
| JavaScript and TypeScript syntax | Every ECMAScript edition and TypeScript 3.x onward, including legacy (`experimentalDecorators`) and standard decorators; ES modules and CommonJS |
| React | 15+ (class components, `createReactClass`, PropTypes), 16.8+ (hooks), 19 (`ref` as a prop); Preact 8+; React Native 0.60+ |
| Vue and Nuxt | Vue 2.6+ (Options API; Vue 2.7 `<script setup>`), Vue 3.x; Nuxt 2, 3 and 4 |
| Angular | 2+ (`@Component`, `@Input` and `@Output`, `NgModule`), 14+ (standalone components), 17.1+ (signal `input()`, `output()`, `model()`) |
| Svelte and SvelteKit | Svelte 3 and 4 (legacy syntax), 5 (runes); SvelteKit 1 and 2 |
| Meta-frameworks | Next.js 12+ (pages router), 13.4+ (app router); Remix 1 and 2; React Router 6 and 7; Astro 2+ |
| Web components | Custom elements, Lit 2 and 3, Stencil 2+ |
| Module Federation and micro-frontends | webpack 5 `ModuleFederationPlugin`, Module Federation 2 (`@module-federation/enhanced`, manifests), `@module-federation/vite`, `@originjs/vite-plugin-federation`, `@module-federation/nextjs-mf`, Rsbuild plugin, Native Federation; single-spa 5+, import maps |
| Bundler configs | Vite 2+, webpack 4 and 5 (webpack 4 has no federation, but its aliases are read), Rspack 1+, Rsbuild 1+ |
| Node.js HTTP frameworks | Express 4 and 5, Fastify 3+, Koa 2, Hapi 20+, NestJS 8+, Hono 3+; tRPC 10+ |
| File-based route frameworks | Next.js 9+ (app and pages routers), Nuxt 3+ and Nitro, Remix 1+ and React Router, SvelteKit 1+, Astro 2+, Vercel and Netlify functions |
| JavaScript data access | Prisma 2+, TypeORM 0.2 and 0.3, Sequelize 5+, Knex, Drizzle, MikroORM 5+, Mongoose 5+; raw SQL through pg, mysql2, better-sqlite3 |
| Python syntax | All Python 3 code. The few constructs that later releases removed, such as `async` used as a variable name before Python 3.7, are reported as not scanned |
| Python web frameworks | Django 3.2+ and Django REST Framework 3, Flask 1 to 3, FastAPI, Starlette, Litestar 2, aiohttp 3, Sanic 21+ |
| Python data and models | Pydantic v1 and v2, SQLAlchemy 1.3, 1.4 and 2.0, Alembic, Django ORM; psycopg 2 and 3, asyncpg |
| Messaging | Every client named in the `events` extractor, at the major versions in current use; payload schemas from AsyncAPI 2 and 3, Avro and JSON Schema |
| Package manifests and lockfiles | npm lockfile v1 to v3, Yarn classic (1.x) and Yarn 2 and later, pnpm lockfile 5.3 to 9, Bun 1.2+ (`bun.lock`; the old binary `bun.lockb` cannot be read and is reported); PEP 621 and Poetry `pyproject.toml`, requirements files, Pipfile, `poetry.lock`, `uv.lock` |

**Detected but not supported in v1:** AngularJS 1.x (the `angular` npm package, end of life since 2022) and Python 2. Both are recognised by stack detection and reported as unsupported in coverage, so their repos are never mistaken for fully scanned. Either can be added later as its own extractor or pack.

### Toolchain versions: parser adapters

Parsers (the TypeScript compiler, the Python grammar, the Vue, Svelte and Angular compilers) sit behind a `ParserAdapter` interface with an id and a version. `parse` may answer with a promise, for a parser that runs in a process of its own. A pack may not start processes, so such a parser is run by the host (`src/extractors/toolchains/`) and the pack names it with `hostedParser(id, extensions)`; the host installs it at start-up. That version is part of every cache key. To upgrade a toolchain, for example TypeScript 6 to 7, a second adapter is added and both run over the fixture corpus in CI. The extractors' outputs are compared, and the default switches only when they agree or the differences are understood and released as an extractor version.

### Backward compatibility of our own data

| What | Rule |
| --- | --- |
| Stored documents (brain versions, contracts, findings, review runs) | Every document carries a `schemaVersion`. Changes within a major version only add fields. Readers accept the previous version for one release. Every change ships with a scripted, idempotent migration in `src/db/migrations`. |
| Extractor output | Each extractor has its own semantic version. A **major** change may change contract ids or kinds. A **minor** change finds more, for example a new dialect or pattern. A **patch** fixes wrong output. Any change invalidates that extractor's cache entries, and affected repos are rescanned in stages (see Incremental update). |
| Contract ids | Built from the provider repo, package, kind and exported name, normalised. They never include an extractor version or file hash, so a rescan never renames a contract. |
| Diffs across upgrades | A PR is diffed against the brain only when both were produced by the same extractor and parser versions (`extractorVersions`, `parserVersions` on the brain version). Otherwise the base commit is rescanned first, which is cheap because files are cached. Without this, every extractor upgrade would look like a breaking change in every PR. |
| Consumers scanned by an older extractor | Their usages still link while the extractor's major version matches. After a major change they are marked `possible` and queued for a rescan. |
| Extractor SDK | Versioned by `sdkVersion`. The core supports the current and the previous one, so a pack written for SDK 1 keeps working after SDK 2 ships. |

### Conformance and production standards

Every pack and every extractor must pass the same **conformance kit** in CI before it ships:

- Output validates against the contract schemas in `contracts/`.
- **Deterministic:** the same files give byte-identical output twice, in any file order.
- **Robust:** malformed, truncated and fuzzed files produce recorded problems, never a crash or an unbounded loop.
- **Contained:** no reads outside the repo, no network, no process spawning, no execution of repo code.
- **Within budget:** each extractor runs with a time, file-count and output-size budget per repo. Going over yields partial results that are flagged, never a failed scan.
- **Covered:** golden fixtures exist for every supported dialect and framework major version.

The kit lives in `src/extractors/core/conformance.ts` and runs for every registered extractor in `test/conformance/`. Fixture cases sit in `test/fixtures/<pack>/<extractor>/<dialect>[--label]/`, with an optional `expected.json` as the golden output. Robustness is checked by rerunning each case with every pack file truncated, emptied and replaced by deterministic garbage. The kit itself is tested against extractors built to fail each check.

**Limit of in-process budgets.** When time runs out, the extractor's results are discarded and its `signal` is aborted. An extractor that never yields to the event loop cannot be stopped from inside the process, so extractors must check the signal in long loops. The scan worker therefore runs every scan in a thread of its own (`src/services/isolated-scan.ts`) with a heap limit, `SCAN_EXTRACT_MEMORY_MB` (default 2048, per concurrent scan). When the job's time runs out, the worker shuts down or the brain lock is lost, the thread is terminated, even if it never yields; a scan that exceeds the heap fails with `SCAN_OUT_OF_MEMORY` and goes straight to `dead` (the same repo needs the same memory), and any other crash of the thread is `SCAN_WORKER_CRASHED` and is retried. The worker's event loop is never blocked, so brain lock heartbeats and its other scans carry on. The limits are per scan, not per extractor.

At run time:

- **Failures stay contained.** One extractor that throws is recorded as a problem with its name and version, and the others still run.
- **Visible.** Every run records, per extractor and version, the files read, the duration, the problems, and the mix of `high` and `possible` results, as metrics and on the scan record.
- **A published support table.** It lists packs × extractors × supported framework versions and is generated from the manifests into `docs/support.md`; CI fails if it is out of date.

### Adding support, step by step

| To add | Steps |
| --- | --- |
| A framework's new major version | 1. Write fixtures for the new syntax with the expected contracts. 2. Add a dialect file and its range in `supports`. 3. Bump the extractor's minor version. 4. Regenerate the support table. Existing dialect fixtures must still pass unchanged. |
| A framework in an existing language | 1. Add detection rules to the pack. 2. Create the extractor folder with its manifest, a dialect per supported major version, and fixtures. 3. Register it in the pack manifest. 4. Pass the conformance kit. |
| A new language | 1. Create `languages/<id>/` with `pack.ts`, detection rules, a parser adapter and its extractors. 2. Register the pack. 3. Pass the conformance kit. No file outside the new folder changes, apart from the registry entry. |
