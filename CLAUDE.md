# CLAUDE.md

Rules for developing Cross-Repo AI Review with Claude Code or any other contributor. Read this file first, then [`docs/architecture/index.md`](docs/architecture/index.md) (what we are building) and [`ROADMAP.md`](ROADMAP.md) (what to build next).

This project lives in two repos:

| Repo | Contents | Sections of this file that apply |
| --- | --- | --- |
| `cross-repo-ai-review` (backend, this repo) | Hub API, workers, extractors, AI providers, deploy files, docs | 1, 2, 3, 5, 6 |
| `cross-repo-ai-review-ui` | Admin UI | 1, 2, 4, 5, 6 |

When the UI repo is created, copy this file into it and delete the sections that do not apply.

---

## 1. Principles (both repos)

1. **Deterministic first, AI second.** Contract changes and consumer lists come from parsers and the database, never from a model. The model explains, judges ambiguous cases and writes fixes. If the AI is down, deterministic findings still ship.
2. **Never write to a user's repo.** No pushes, merges or files in scanned repos. The only outputs are PR comments and check results.
3. **Advisory by default.** Blocking is opt-in per repo and must fail open after the configured timeout.
4. **The agent returns data, not actions.** Findings are JSON validated against a schema. The hub renders comments from templates. Text found in scanned code is untrusted input and is never treated as instructions.
5. **Code never leaves the network without consent.** Every model provider is marked `local` or `external`. External use needs the admin acknowledgement and respects repos marked local-only.
6. **The brain is versioned and immutable.** Reviews read a pinned committed version and never a half-written one.
7. **Small, reviewable changes.** One concern per PR, under about 400 changed lines where possible. No drive-by refactors.
8. **Say what you did not verify.** If a test, build or check was not run, say so in the PR. Never claim it passed.

## 2. Shared code standards

### Versions: our own stack vs the code we scan

Two separate rules that point in opposite directions. Never mix them up.

| | Our own stack (this tool) | The code we scan |
| --- | --- | --- |
| **Applies to** | Everything we build and run Cross-Repo AI Review with: Node.js, TypeScript, pnpm, our npm dependencies, the Python that runs the parser sidecar, Docker base images, GitHub Actions, MongoDB, Redis | Users' repos: their languages, frameworks, libraries and the versions they use |
| **Rule** | **Use the latest stable versions** (for Node, the current Active LTS) and upgrade promptly | **Support every version still in real use**, from the minimums in the architecture's "Supported versions" table |
| **Exception** | Stay on an older version only when the latest breaks a core tool (today: TypeScript 6, because the TypeScript 7 compiler API is not stable). Record the pin and the reason in the PR and in [`ROADMAP.md`](ROADMAP.md), and revisit it | Drop a version only when no scanned repo uses it any more, after a changelog notice |
| **Tracked in** | Dependabot (weekly) and [`ROADMAP.md`](ROADMAP.md) | "Supported versions" and "Extensibility and versioning" in the architecture |

Example: the worker image runs the newest CPython release (our stack, latest), and that parser still reads code written for Python 3.6 (scanned code, every version in use).

### Code

- **Language:** TypeScript with `strict: true`, on the current Node Active LTS (see Versions above). No `any` without a comment explaining why. Prefer `unknown` and narrow it.
- **Package manager:** pnpm. Commit the lockfile. Pin exact versions of direct dependencies.
- **Formatting and lint:** Prettier and ESLint run in CI and in a pre-commit hook. No lint warnings in merged code.
- **Naming:** `camelCase` variables and functions, `PascalCase` types and React components, `kebab-case` file names, `UPPER_SNAKE_CASE` constants and environment variables.
- **Functions:** small, one job, no hidden global state. Return early instead of nesting deeply. Files over about 300 lines are a signal to split.
- **Comments:** explain why, not what. Link the architecture doc section for non-obvious design (for example "see Brain lock and versioning").
- **Errors:** throw typed errors with a stable `code`. Never swallow an error silently. Never show stack traces to users.
- **Dependencies:** add one only if it saves real effort, is maintained, and has a licence compatible with MIT. Record the reason in the PR.
- **No secrets in code, tests, logs or fixtures.** `.env.example` documents every variable; `.env` is git-ignored.
- **Commits:** [Conventional Commits](https://www.conventionalcommits.org) (`feat:`, `fix:`, `docs:`, `test:`, `refactor:`, `chore:`). Branch names `feat/...`, `fix/...`. Squash merge.
- **Docs move with code.** A change to behaviour, config or API updates the README, architecture doc or OpenAPI in the same PR.

## 3. Backend rules (Node.js, Express, MongoDB)

### Layout

```text
src/
  api/           Express routes, one folder per resource; thin handlers only
  services/      Business logic; no Express types here
  brain/         Brain store, lock, versions, indexes
  extractors/    Scanning engine (see Extractor contract and "Extensibility and versioning")
    core/          Pipeline, pack registry, file routing, budgets, cache keys; no language code
    contracts/     Versioned contract schemas, contract ids, the extractor SDK
    detect/        Stack detection engine; rules come from the packs
    languages/     One pack per language: js/, python/, neutral/ (file formats)
  review/        Orchestrator, roles, verifier, comment templates
  providers/     Model provider adapters (local, API, agent CLI)
  git/           Clone untrusted repositories safely (URL checks, hardening, limits)
  github/        GitHub client, webhooks, checks
  jobs/          BullMQ queues and workers
  db/            Mongo client, collection types, migrations
  config/        Environment parsing and defaults (zod)
  lib/           Small shared helpers
test/            Mirrors src/; fixtures in test/fixtures
```

Dependency direction: `api` → `services` → `brain` / `providers` / `github` → `db`. Lower layers never import higher ones.

### API

- REST under `/api/v1`. The **OpenAPI spec is generated from the zod schemas** and published as a build artefact. The UI depends on it, so a breaking change needs a version bump and a changelog entry.
- Validate every request body, query and params with zod before use. Validate every response in tests.
- One error shape: `{ "error": { "code": "...", "message": "...", "requestId": "..." } }` with correct HTTP status codes.
- List endpoints are paginated (cursor based). No unbounded queries.
- Webhooks verify the signature before parsing the body and answer fast; the work happens in a queue.
- Routes are thin: parse, call a service, return. No database calls inside route handlers.
- Use async handlers with a single error-handling middleware. Add Helmet, rate limiting and a body size limit.

### MongoDB

- Collection and field names follow the architecture's data model. Change the doc first if the model changes.
- Every query path has an index. Add unique indexes where the architecture says so (for example `reverse_index (contractId, consumerRepo)`, `brain_versions (repoId, version)`, `review_runs (repo, pr, headSha)`).
- Brain lock changes use one atomic `findOneAndUpdate` with a condition on `lockOwner`. Never read, decide and then write.
- Brain versions are insert-only. Large brains use header plus `brain_entries` to stay under the 16 MB document limit.
- Run Mongo as a **replica set** in dev and tests, so transactions and change behaviour match production.
- Schema changes are scripted, idempotent migrations in `src/db/migrations`.
- Keep all secrets (tokens, provider keys) encrypted at rest and never log them.

### Jobs

- Queue work with BullMQ. Jobs are **idempotent**: running twice has the same result as once.
- Unique job keys follow the architecture (`repoId + sha + type` for scans, `repo + pr + headSha` for reviews).
- Every job has a timeout, bounded retries with backoff, and a dead-letter state visible in the UI.
- Long jobs heartbeat the brain lock every 30 seconds.

### Extractor contract

Read "Stack detection and extractors" and "Extensibility and versioning" in the architecture, before changing anything here.

- **Never assume a stack.** Stack detection runs first and decides which extractors apply. New extractors are added to the architecture's catalog first.
- **Languages are packs.** Each language lives in `src/extractors/languages/<id>/` with one `pack.ts` manifest: extensions, detection rules, parser adapters, extractors. The core never imports a pack directly, only through the registry. A pack imports only from `contracts/` and its own folder. Adding a language must not change files outside its pack, apart from the registry entry.
- **An extractor is declared with a manifest:** `name`, its own semver `version`, `sdkVersion`, the framework ranges it `supports` (each mapped to a dialect), `detect(profile)` and `extract(files, context) → { exposes, consumes, problems }`. It is pure: same input, same output.
- **Support every version in the architecture's "Supported versions" table.** Never drop a dialect while a scanned repo still uses it, and only after a changelog notice.
- **Framework versions are dialects**, one file each. A new major version adds a dialect and fixtures; never edit an existing dialect to support a new version. Choose the dialect per file from the syntax present, using the declared version only as a hint. A version newer or older than every dialect gets the nearest dialect, `possible` confidence and an "untested version" coverage note.
- **Version every output change.** Major: contract ids or kinds change. Minor: more is found (new dialect or pattern). Patch: wrong output fixed. Any change invalidates the extractor's cache. Contract ids never contain an extractor version.
- **Never execute repo code:** no install, build or `require` of a config file. Config files are parsed and evaluated statically. Extractors use only the read-only file access in their `context`; importing `fs`, `net`, `http`, `child_process` or `worker_threads` in an extractor fails lint.
- **Use real parsers behind a `ParserAdapter`** (TypeScript compiler API, Vue, Svelte and Angular compilers, Python `ast`), shared so each file is parsed once. The adapter version is part of every cache key. The model is used only for ambiguous cases and marks results `confidence: possible`.
- **Check `context.signal` in long loops**, so the time budget can stop the extractor; return only schema-valid contracts whose locations are files in the repo (the core rejects anything else).
- **Never crash a scan.** Unknown syntax, unsupported APIs and budget overruns become recorded problems and partial results; the file counts as not fully scanned.
- **Every extractor ships with golden fixtures** in `test/fixtures/<pack>/<extractor>/<dialect>[--label]/` (with an optional `expected.json`), at least one per supported framework major version, and passes the **conformance kit** (schema-valid, deterministic, robust to malformed input, contained, within budget).

### Model providers

- Providers implement one interface: `complete(request) → structured result`, plus `testConnection()`.
- Output is parsed and validated against a schema. On a schema failure retry once, then fall back to deterministic findings.
- Tools given to the model are **read-only**. Count tokens and duration per call for the cost estimator.
- Providers never see code unless the repo and provider policy allow it.

### Logging, config, security

- Structured JSON logs with pino and a `requestId` / `jobId` on every line. Never log code content, tokens or provider keys.
- All configuration comes from environment variables parsed once at start-up with zod. The app refuses to start on invalid config.
- Run as a non-root user in containers. Set a read-only filesystem except for a temp dir. Clean up clones after scans.
- Treat repo content, PR text and model output as untrusted. Escape everything rendered into a comment.

### Backend tests

- **Vitest** for unit and integration tests, **supertest** for the API, a real MongoDB replica set (for example `mongodb-memory-server`) for database tests. Mock only the network edges: GitHub and model providers.
- Required tests: brain lock (two workers racing, expired lock, heartbeat), versioning (pinned reads during an update), idempotent jobs, webhook signature checks, each extractor's golden tests per dialect, the conformance kit for every pack and extractor, and reading documents of the previous `schemaVersion`.
- Review quality is checked on a **golden set** of PRs with known breaks. The catch rate and false-block rate are tracked in CI from phase 2 onward.
- Coverage is a guide, not a goal. Business logic in `brain/`, `review/` and `extractors/` should stay above about 80%.

## 4. UI rules (React, Tailwind)

### Stack and layout

- React with TypeScript and Vite, React Router, **TanStack Query** for server state, a small store (Zustand) only for true client state.
- **API client generated from the backend's OpenAPI spec** (for example `openapi-typescript`). Never hand-write request or response types.
- Tailwind CSS only. No CSS-in-JS. Component styling lives in the component; repeated patterns become a component, not a long class string copied around.

```text
src/
  app/          Routes, providers, layout shell
  features/     One folder per feature (setup, scans, reviews, uses, audit, analytics, settings)
  components/   Shared presentational components
  api/          Generated client and query hooks
  lib/          Helpers
```

### Responsive design

- **Phone support is best effort, never at the cost of code or product quality.** Make a screen work on a phone where that is cheap. Where a view only works well on a large screen (a wide diagram, say), show "best viewed on a desktop" on small screens and keep the same information in a list, or leave the phone out if even that is hard. Do not add complicated code only to fit a view on a phone. Whatever the view, the page must not scroll sideways and must pass the `axe` check at every width (the Playwright flows check both).
- **Mobile first.** Write the base styles for a phone, then add `sm:`, `md:`, `lg:`, `xl:` for larger screens.
- Test every screen at 360, 768, 1024 and 1440 px wide. No horizontal page scroll at any width.
- Tap targets are at least 44 px. Text is at least 16 px on inputs to prevent mobile zoom.
- Tables turn into stacked cards or scroll inside their own container on small screens.
- Navigation collapses into a drawer on small screens. Use `rem`, flex and grid, not fixed pixel widths.
- Support light and dark theme through Tailwind's `dark:` variants and design tokens in the Tailwind config.

### Copy and layout

- **Titles and field labels are in Title Case.** Page titles, section headings, drawer and dialog titles, empty-state and error-state titles, and the label of every form field and its legend: "GitHub Connection", "Could Not Load the Repos", "Tracked Branch", "Does This Repo Have a Review Prompt?". Capitalise every word except short articles, prepositions and conjunctions (a, an, the, and, or, of, in, on, to, for, per, at, by) that are not first or last; a word that already has a capital inside it (GitHub, URL) is kept as written. Use `titleCase()` from `src/lib/title-case.ts`; the shared field components (`TextField`, `SelectField`, `SearchBox`) already apply it to their labels, and `src/test/title-case-rule.test.tsx` fails when a screen's heading or label is not in Title Case. Buttons, hints, messages, table column headers and sentences stay in sentence case ("Add person", "Last login").
- **A link that leaves the tool opens in a new tab.** A link to a page that is not part of this tool (Google Cloud Console, Microsoft's guides, GitHub, a provider's docs, the admin guides in the backend repo) opens in a new tab, so the person keeps their place and their half-filled form. On a screen it is an `<a href target="_blank" rel="noopener noreferrer">`, and a link inside the tool is React Router's `Link` and stays in the same tab, so every `<a>` in a screen is an outside link. `src/test/external-links.test.ts` fails on an `<a>` that lacks `target="_blank"` or a `rel` with `noopener` or `noreferrer`. In the Markdown docs a plain link is used: GitHub removes `target` from links in Markdown, so a doc cannot ask for a new tab, and the reader opens it in one (a middle click or Ctrl or Cmd click).
- **Use the full width.** Page content fills the width beside the sidebar. Descriptions, sections and tables have no `max-w-*`; only the fields of a form are capped (`max-w-xl`) so an input does not stretch across the screen, and the centred login card.
- **A table's toolbar** sits above it: the search field on the left and the Add button on the right of the same row.
- **No semicolons in sentences.** Write a comma, or two sentences. This is for every text a person can read: headings, hints, labels, messages, toasts and dialog text. Code, types and comments may use them. `src/test/no-semicolons-in-text.test.ts` reads the source and fails on a semicolon inside a string, a template or JSX text, and `src/test/copy-rules.test.tsx` checks the rendered screens.
- **The buttons of a drawer or a modal are at its bottom right**, Cancel on the left of the main action. Use `DialogActions` (forms in a drawer) or `ConfirmDialog` (a question), never buttons placed in the middle of the content. The same test file fails when a button of a dialog is anywhere else. A drawer's main action is named for what it does ("Add person", "Submit" when it only applies a change).
- **What an action did is shown as a toast** in the bottom left corner (`useToast()`): green for success, red for a failure, blue for a note, with an optional button or link. This covers every success and every refusal of the hub, from a drawer or a table. A field that is wrong is still shown at the field, before anything is sent.
- **A table row has one `Actions` menu** (`ActionsMenu`) with Edit, the other actions, and a destructive one (Delete) below a line. **A row with a single action shows that action as a button**, not a menu with one item. An account or a repo is **Disabled** and **Enabled**, never "switched off".
- **An action that waits shows a loader.** A button, a row `Actions` menu or a confirmation that waits for the hub is disabled while it waits, so it cannot be pressed twice, and shows a spinner until the action succeeds or fails. Use `Button` (with `busy`), `ActionsMenu` (`busy`) and `ConfirmDialog` (`busy`), and `ErrorState` (`busy`) for "Try again". A screen that waits for a scan keeps asking the hub every few seconds while one is waiting or running, and stops when none is.

### Accessibility and UX

- Semantic HTML first, ARIA only when needed. Everything works with a keyboard and has a visible focus ring.
- Colour is never the only signal; the verdicts (*breaks now*, *breaks on upgrade*, *at risk*, *safe*) also use text and an icon. Contrast meets WCAG AA.
- Every data view has loading, empty and error states. Destructive or gate-changing actions (turning on blocking, overriding) ask for confirmation and show who and when.
- Forms validate with zod on the client and show the server's error `code` message. Secrets are never shown after saving.

### Components and state

- Function components and hooks only. Keep components small; move data fetching into hooks under `features/*/hooks`.
- No data fetching in `useEffect` when TanStack Query can do it. Memoise only when you have measured a problem.
- The UI stores no secrets and no tokens in `localStorage`. Auth is a short-lived session cookie issued by the backend.

### UI tests

- **Vitest and React Testing Library** for components and hooks; **MSW** to mock the API from the OpenAPI spec; **Playwright** for the main flows (setup, add repo, view a review) at a phone and a desktop width.
- Add an accessibility check (`axe`) to the Playwright flows.

## 5. Definition of done

A change is done only when all of these are true:

- [ ] It does what the issue says and nothing more.
- [ ] Types check, lint and format pass, and there are no new warnings.
- [ ] Tests for the new behaviour and for the failure paths are added, and the full suite passes.
- [ ] No secrets, tokens or customer code are in the diff, logs or fixtures.
- [ ] Inputs are validated and errors are typed; no unhandled promise or empty `catch`.
- [ ] Database queries are indexed and bounded; jobs are idempotent.
- [ ] Docs updated (README, architecture, OpenAPI, `.env.example`) where behaviour or config changed.
- [ ] **Backend:** the OpenAPI spec is regenerated and any breaking change is called out.
- [ ] **UI:** checked at 360, 768, 1024 and 1440 px, in light and dark theme, with keyboard only.
- [ ] The PR description says what changed, why, how it was tested, and what was **not** tested.

## 6. Working with Claude Code

- Start every session by reading this file. Then read only the part of the architecture that the task needs (see "Token habits" below). Work on one roadmap item or issue at a time and name it in the PR.
- If the architecture and the code disagree, stop and ask which is right. Do not silently pick one.
- Propose the plan for anything touching the brain lock, the data model, the security model or the public API before writing code.
- Run the type check, lint and tests before saying a task is finished, and report the actual results.
- Do not add dependencies, change CI, or change the licence without asking.
- Do not invent API fields, config keys or collection names. Use the ones in the architecture doc or update the doc first.
- Never run destructive commands (dropping databases, force pushes, deleting branches) without explicit approval.
- **One pull request at a time.** Raise a single PR, then wait until the user has merged it before starting the next task. Do not open several PRs at once and do not stack branches on an unmerged one. Start the next task from an up-to-date `main`.

### Token habits

Context is the main cost of a session. These rules keep it small.

- **Read sections, not documents.** Never read `docs/architecture/` files or `CHANGELOG.md` whole. Run `grep -n '^## ' <file>` first, then `Read` with `offset` and `limit` for the section the task needs. Start architecture reading from `docs/architecture/index.md`.
- **Changelog entries.** Read the first 15 lines under `[Unreleased]` and add the entry there.
- **Do not read twice.** A file already read in this session is not read again unless it changed.
- **Search before you read.** Use `grep` or `rg` with a narrow pattern to find the file and line; do not open files to look for something.
- **Broad searches go to an Explore subagent**, so file dumps stay out of the main context. Ask it for a conclusion, not for contents.
- **Trim command output.** Run tests, lint and typecheck so that only failures reach the context, for example `pnpm test --reporter=dot 2>&1 | tail -40`. While fixing, re-run the failing file alone. Run the full suite once before finishing and report its real result.
- **Never read generated or vendored files:** `node_modules`, `dist`, `coverage`, `pnpm-lock.yaml`, `openapi.json` (regenerate it with the script instead).
- **Keep docs cheap to read.** New architecture text goes in the matching file under `docs/architecture/`. A CHANGELOG bullet is a few short sentences, not a paragraph.
- **Session hygiene.** Run `/clear` after each PR is opened (the one-PR rule gives a natural boundary) and `/compact` when a task runs long. Check `/context` when a session feels slow.
- **Memory stays small.** Memory notes hold decisions that are written down nowhere else. History that the CHANGELOG or the architecture docs already record does not belong in memory.
- **No extra MCP servers or plugins** for this repo without asking: each one adds its tool descriptions to every turn.
