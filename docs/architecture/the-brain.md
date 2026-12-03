## The brain

The brain is one JSON document per repo in MongoDB, holding only what that repo's own code proves: what it exposes and what it consumes. The reverse index ("who uses me") is computed centrally from all repos' documents, so a change in one repo only ever rewrites that repo's document.

### What a repo document holds

```json
{
  "schemaVersion": 1,
  "repoId": "mfe-3-common",
  "trackedBranch": "main",
  "commitSha": "a1b2c3d",
  "version": 42,
  "stack": {
    "packages": [{"path": ".", "languages": ["typescript"], "frameworks": ["react@18.3.1"], "bundler": "webpack@5.97.1", "federation": "webpack@5.97.1"}],
    "unsupported": []
  },
  "exposes": [
    {
      "contractId": "mfe-3-common:component:DataTable",
      "kind": "component",
      "name": "DataTable",
      "location": {"path": "src/DataTable.tsx", "line": 12},
      "signature": {"props": {"rows": "Row[]", "columns": "Column[]", "onSort": "(k: string) => void"}},
      "signatureHash": "sha256:...",
      "exposedVia": "module-federation:./DataTable",
      "confidence": "high",
      "dialect": "hooks",
      "packagePath": ".",
      "producedBy": "react@1.2.0"
    }
  ],
  "consumes": [
    {
      "kind": "function",
      "reference": {"specifier": "@org/mfe-1-shell", "name": "registerRoute"},
      "usages": [{"location": {"path": "src/bootstrap.ts", "line": 8}, "snippet": "registerRoute('/table', ...)"}],
      "confidence": "high",
      "evidence": "static-import",
      "packagePath": ".",
      "producedBy": "js-modules@1.0.0"
    }
  ],
  "extractorVersions": {"js-modules": "1.0.0", "react": "1.2.0", "module-federation": "1.0.0"},
  "parserVersions": {"typescript": "6.0.3"},
  "scannedAt": "2026-10-27T10:00:00Z"
}
```

### Contract kinds

Every extractor returns `exposes` and `consumes` in the shape above, for one of these contract kinds. The shapes are versioned schemas in `src/extractors/contracts/contract.ts`. An extractor returns only what it saw. The core adds `contractId`, `signatureHash`, `packagePath` and `producedBy`, and the linker later resolves each consumed `reference` to a provider's contract. Links depend on other repos, so they are kept in the reverse index, never in the repo's own immutable document. Each usage may carry `details`, such as the props a JSX element passes or the fields read from a hook's result. Which extractors produce them for which stack is described in [Stack detection and extractors](stack-detection-and-extractors.md#stack-detection-and-extractors).

| Contract kind (ids) | Exposed by (example) | Consumed by (example) |
| --- | --- | --- |
| Component / function / class export (`component`, `function`, `class`, `type`, `value`) | `export function DataTable(props)`, a Vue `defineProps`, an Angular `@Input()` | `import { DataTable } from '@org/mfe-3'` and `<DataTable onSort={…} />` |
| Module Federation module (`federation-module`) | `exposes: {'./DataTable': ...}` | `remotes: {mfe3: ...}` + `import('mfe3/DataTable')` |
| Package (`package`) | `package.json` name, `pyproject.toml` name | Dependency with a version range |
| HTTP endpoint or API operation (`http-endpoint`, `api-operation`) | Express / NestJS / FastAPI / Django routes, OpenAPI specs, GraphQL schemas, tRPC routers | `fetch`, axios, `requests`, `httpx`, generated clients, GraphQL operations |
| Event / message (`event`) | Producer with topic and payload schema | Consumer subscribing to the topic |
| Database table / column (`db-table`, `db-column`) | Migrations and models (SQL, Prisma, TypeORM, Alembic, Django) | Queries and ORM models in other repos |
| Config / env var / deploy output (`config-key`, `env-var`, `deploy-output`) | Helm values, Terraform outputs, `.env.example` | `process.env.X`, `os.environ['X']`, chart refs |
| Browser shared state (`browser-state`) | A store, `window` global or storage key shared across micro-frontends | Reads of the same store fields, globals or keys |
| Micro-frontend application (`micro-frontend-app`) | A single-spa application or parcel: `mount` and `unmount` exports, named `@org/project` | `registerApplication({ name: '@org/project' })` or `<application name>` in a layout |

Adding a language later means adding a language pack (for example Go or Java), not changing the engine; adding a framework version means adding a dialect. See [Extensibility and versioning](extensibility-and-versioning.md#extensibility-and-versioning).

### Central indexes built from the documents

- **Reverse index:** `contractId → [consumer repo, usage locations, version range]`. This is what the PR review reads.
- **Transitive index:** consumers of consumers, for wrapper and re-export chains (MFE 6 uses a wrapper in MFE 5 that wraps MFE 3). Stored as edges on the reverse index: each consumer's `wraps` lists the contracts its repo exposes (same package) from a file where the uses are. Files that do not ship (tests, stories, end-to-end suites) never wrap. A change to a contract can reach whoever uses what it wraps, and the scan cannot tell whether the wrapper passes the change through, so a transitive hit is *at risk*, never *breaks now*. Readers walk the edges with a depth limit and a cycle guard (two-way federation makes cycles normal).
- **Contract history:** previous `signatureHash` per contract, so a PR's change can be compared with what consumers were built against.

### Brain API and MCP server

The brain is also exposed read-only through a REST API and an MCP server. The AI tools a company already uses (Cursor, Claude Code and other MCP-capable agents) can then ask "who uses `DataTable` with `onSort`?" while a developer is still coding, before any PR exists. Same visibility rules as Who uses this in the admin UI. The hub's internal API, used by the admin UI, arrives in phase 1; the public read-only brain API and the MCP server are planned for phase 4.

The first call, from M1, is `GET /api/v1/consumers`. It takes a reference as a developer writes it in an import (`specifier=host/ui&name=Button`, or `@acme/ui/icons` and `Star`), or a `contractId`. The reference is resolved with the linker's rules against the latest brain versions: a federation module is named by its container `name`, and an npm package by its package name and subpath. The call returns the contract and its consumers from the reverse index, one per repo package, each with the file and line of every use and the extractors that found it. Results are paginated by cursor. A reference that no tracked repo provides, or that its provider no longer exposes, returns `404 CONTRACT_NOT_FOUND`.

With `transitive=true` (and an optional `maxDepth`, default 3, at most 5) the response also has a `transitive` block: the consumers of consumers found by walking the transitive index's edges, each with its `depth` (the contract's own consumers are 1, so these start at 2) and `via` (the contract ids from the one asked about to the one that consumer uses). It is read from the same snapshot of the index as the direct consumers, visits each contract once, which ends the loops two-way federation makes, and is bounded (200 contracts, 500 consumers); `truncated` says when a limit other than the depth stopped it. It is not paged and it is best effort: wrappers split across files inside one repo are not followed yet, so an empty list does not mean nothing is further away.

`GET /api/v1/repos/{repoId}/impact?base=&head=` joins the [contract diff](stack-detection-and-extractors.md#contract-diff) of two brain versions of a provider with the reverse index. It returns an overall verdict, counts of affected call sites, and every change with its field-level changes, before and after signatures, and the consumer uses it hits, each with a verdict and reasons. `base` defaults to the provider version the reverse index was built from, and `head` to the latest version. Versions made by different extractor or parser versions come back as `comparable: false` with the mismatches. Both calls also return `coverage` and `warnings`, described under [Coverage of the answer](stack-detection-and-extractors.md#coverage-of-the-answer). The spec is generated into `openapi.json`.

### Hub API (admin UI)

The admin UI reads and changes the hub through `/api/v1`. These endpoints are for the UI and the hub's admin, not for developers' tools, so they need the admin token; the brain queries above do not. Built in M2 (`src/api/hub/`, `src/services/hub.ts`, `src/services/admin.ts`). Reads:

| Endpoint | Returns |
| --- | --- |
| `GET /repos` | Every registered repo by id (all hosts): URL, branch, `enabled`, review prompt URL or `null`, and where its brain stands (`unscanned`, `fresh`, `updating` or `stale`, with the current version and commit) |
| `GET /repos/{repoId}` | The above plus when the current version was scanned, what it exposes, consumes and could not read, the detected stack per package, and the repo's 10 latest scans |
| `GET /repos/{repoId}/versions` | Brain versions newest first, with commit, scan time, counts and extractor and parser versions; proposed versions that were never made current are included and `current` marks the one readers use |
| `GET /suggestions/repos` | Setup's list of repos to add: each Module Federation remote that tracked repos declare but no tracked repo provides, with where it is declared (repo, file, line), the entry URLs given for it, and `candidates`, registered repos whose id matches the container name (ignoring case, `-`, `_` and `.`) with why each is not providing it yet (`disabled`, `not-scanned`, `different-container`). Sorted by container and paged. It says what is missing and where to look, not which git repository to add: an entry URL is where a remote is deployed, and container names often differ from repo names (the test set's `catalog` is the container `remote`), so `candidates` is often empty |
| `GET /scans` | Scan jobs, newest change first, filtered by `repoId` or `status` (`status=dead` is "needs attention") |
| `GET /audit` | The audit log, newest first, filtered by `actor`, `action` or `targetId` |

Changes an admin makes (also `/api/v1`, also behind the admin token; API 0.5.0):

| Endpoint | Does |
| --- | --- |
| `POST /repos` | Registers a repo (`repoId`, `gitUrl`, `trackedBranch`, optional `host` and `reviewPromptUrl`). `201` with the repo and a `Location`; `409 REPO_EXISTS` if the id is taken |
| `PATCH /repos/{repoId}` | Changes `gitUrl`, `trackedBranch`, `enabled`, `localOnly` (no code of the repo is ever sent to an external model provider) or `reviewPromptUrl` (`null` removes it). The id and host cannot change. Disabling stops scans and change detection and keeps the brain |
| `POST /repos/{repoId}/scans` | Queues a scan of `sha` (default: the head of the tracked branch, asked of the git host), `type` (default `incremental`), `force` to run again one that succeeded or died. `202` when queued, `200` with `accepted: false` when that scan is running or already succeeded or died (`force` runs it again; a scan still waiting in the queue is put on the queue again, a no-op, and answers `202`); `409 REPO_DISABLED` for a disabled repo |

- **There is no delete.** A repo is switched off with `enabled: false`, never removed, so no brain data is lost through the API.
- **The same checks as the CLI.** A new or changed URL goes through the registry exactly as before: an allowed git host, no credentials, the host adapter's own rules (`https://github.com/<owner>/<repo>`), a branch git cannot read as an option, and a review prompt URL that is public https. A patch is all or nothing.
- **Every change is audited, before it runs.** The request body is checked for shape first (`strict`: an unknown field such as a typo is a `400`, so a mistake is never silently ignored). Then an audit entry is written as `started`; if that write fails the change does not run. The change runs, and the entry is settled `succeeded`, or `failed` with the error code only. A refusal by policy (a URL that is not allowed, a repo that already exists) is therefore recorded as a failed attempt. Requests refused before they could change anything (a malformed body, a repo that is not registered, a scan of a disabled repo) are not recorded. `details` holds the change: the new repo, or each changed field as `from` and `to`, or the commit, type and `force` of a scan. An optional `reason` in the body is kept with the entry. If a change succeeded but its entry could not be settled, the caller still gets success and the entry stays `started`, with an error in the log.
- **Who.** Entries name the actor `admin-token` until sessions name people, with the request id and the caller's address.

- **Paging.** Every list takes `limit` (1 to 200, default 50) and an opaque `cursor`, and returns `nextCursor` (`null` on the last page). A cursor holds the sort key of the last item, so pages have no gaps or repeats while items are added, even for items written in the same millisecond. A cursor the hub did not make is `400 INVALID_CURSOR`.
- **Auth.** Every admin route accepts one of two credentials (`src/api/middleware/access.ts`):
  - **The admin token.** `ADMIN_TOKEN` (32 to 512 printable characters) sent as `Authorization: Bearer <token>` acts as the **admin** role and is recorded in the audit log as `admin-token`. It needs no CSRF token (a script has no browser cookie for another site to ride on). It is for scripts and for when sign-in is down; leave the setting out to have no such credential. The compare is over SHA-256 digests in constant time.
  - **A session.** The cookie of a person signed in with a local account ([design rationale](design-rationale.md#local-accounts)) acts as their role, and the audit log records them as `user:alice@acme.com`. A change made this way (anything but a read) must also carry the session's CSRF token in `X-CSRF-Token` and an `Origin` equal to `PUBLIC_URL` (`403 CSRF_REJECTED` otherwise).
  - **Which wins.** A request that carries both uses the bearer token. A bearer token that is wrong is refused (`401`) and never falls back to the cookie.
  - **Roles.** `viewer` reads repos, versions and scans. `auditor` also reads the audit log. `admin` also changes repos, queues scans, manages people and sets up email. A role that may not do something gets `403 FORBIDDEN`; the role is checked before the CSRF token, so a viewer is told what they may not do. `GET /audit` lists who did what from which address, so it is for the admin and auditor roles only. The role is a field of the user (see Users below). A role is fixed for the session; changing it, or disabling the account, ends that person's sessions at once.
  - **Forced password change.** A session of someone who must still choose a password may call only `GET /me`, `POST /me/password` and `POST /auth/sign-out`; every other route answers `403 PASSWORD_CHANGE_REQUIRED`, before the role check.
  - **Not signed in.** No credentials at all is `401 UNAUTHORIZED` with `WWW-Authenticate: Bearer`. Sign-in is always available (a fresh hub creates the default `admin` account), so the routes never run open and `503 ADMIN_NOT_CONFIGURED` no longer exists.
  - **Throttling.** A caller that sends 20 wrong bearer tokens in a minute is throttled (`429`) until the minute passes. Only requests that carry an `Authorization` header and fail are counted: right tokens, sessions, refusals by role and requests with no credentials at all are not, so a browser that is merely signed out is never locked out. The token is never logged, and a refusal logs only the caller's address.
  - **Same origin.** The UI is served from `PUBLIC_URL` (behind the same reverse proxy), so no CORS is configured; a page on another origin cannot read these endpoints.
  - The guard is applied per route, and `/consumers` and `/repos/{repoId}/impact` carry it too (API 0.16.0): they return repo names, files, lines and signatures, so they need a role that may read (any signed-in role, or the admin token). Before 0.16.0 they were open.

Model providers (API 0.17.0; reads any signed-in role, changes the admin role, each change audited under the person; the key is accepted once and never returned or logged):

| Endpoint | Does |
| --- | --- |
| `GET /analytics` | any role | What the agent caught and what became of it, from the nightly rollup. Filters `from`, `to`, `repo`, `kind`, `confidence`, `stage`, `outcome`. Totals, by stage, per week, per repo, agent quality, and `dataAsOf` (see Analytics) |
| `GET /providers`, `GET /providers/{name}` | The providers by name (`limit`, `cursor`). Each shows `hasCredential`, never the key, and for an `external` one who acknowledged and when |
| `POST /providers` | Adds one (connection fields, optional `credential`, `acknowledgeExternal`). `201` with a `Location`; `422 PROVIDER_EXTERNAL_NOT_ACKNOWLEDGED` for an external provider without the acknowledgement; `409 PROVIDER_EXISTS` for a name in use |
| `PATCH /providers/{name}` | Only `enabled`. Other settings cannot change: remove it and add it again, and acknowledge again |
| `DELETE /providers/{name}` | Removes it and its key; `409 PROVIDER_IN_USE` while a role uses it |
| `POST /providers/{name}/test` | Runs the connection test (key, model, JSON round trip, tokens per second). A failing provider is a `200` with `ok: false` |
| `GET /provider-roles`, `PUT /provider-roles` | Which provider serves `reasoning`, `summary`, `extraction` and `fallback`; `PUT` replaces the whole mapping (a role left out or `null` is cleared) and every provider named must exist |

Audit actions: `provider.add`, `provider.enable`, `provider.disable`, `provider.remove`, `provider.test`, `provider.roles`. Their details name what changed (type, model, location, whether a key was given, roles from and to), never a key.

Sign-in, users and email settings ([design rationale](design-rationale.md#local-accounts); API 0.18.0, breaking; sign-in, sign-out, `/me` and the password change are built (M2b B, `src/auth/`, `src/users/`); the email settings endpoints (M2b C, API 0.19.0) and the users endpoints (M2b D, API 0.20.0) are built too). They replace the OpenID Connect sign-in and the `/access/auditors` endpoints of API 0.6.0 to 0.8.0.

| Endpoint | Role | Does |
| --- | --- | --- |
| `POST /auth/sign-in` | none | `username` and `password`. `200` sets the session cookie and returns the same body as `GET /me`, including `mustChangePassword`; `400 VALIDATION_FAILED`; `401 INVALID_CREDENTIALS` for any wrong, unknown or disabled account; `403 CSRF_REJECTED` for a browser request from another origin; `429 TOO_MANY_ATTEMPTS` with `Retry-After` |
| `POST /auth/sign-out` | any | Ends the session; `204` |
| `GET /me` | any | The person, role, CSRF token, `expiresAt` and `mustChangePassword` |
| `POST /me/password` | any | `currentPassword` and `newPassword`; `200` with the same body as `GET /me` (the new CSRF token). Ends all the person's sessions, clears `mustChangePassword` and sets a new cookie. `400 PASSWORD_TOO_WEAK` with the reason; `403 CURRENT_PASSWORD_WRONG` (never 401, which clients read as a session that ended); `429 TOO_MANY_ATTEMPTS` |
| `GET /users`, `GET /users/{id}` | admin | People with role, enabled, `mustChangePassword`, last sign-in, who added them and when. Never a hash |
| `POST /users` | admin | `email`, `role`, optional `name`. Generates a temporary password and emails it. `201` with a `Location`; `409 USER_EXISTS`; `409 USER_LIMIT`; `409 EMAIL_NOT_CONFIGURED` when no email settings are saved; `502 EMAIL_SEND_FAILED`. The email is sent before the account is stored, so when it fails nothing exists. The password is never in the response, the audit log or the stored account |
| `PATCH /users/{id}` | admin | `role` and `enabled` only. Ends the person's sessions when the role changes or the account is switched off. `409 LAST_ADMIN` when it would leave no enabled admin; `409 CANNOT_CHANGE_OWN_ACCOUNT` for your own account |
| `POST /users/{id}/reset-password` | admin | New temporary password by email, "must change" set, sessions ended. The email is sent first, so when it fails nothing changes (the old password keeps working). `409 USER_DISABLED`, `409 USER_HAS_NO_EMAIL` (the default `admin`), `409 CANNOT_CHANGE_OWN_ACCOUNT`; the email errors as adding |
| `GET /settings/platform` | any | The settings of the hub in groups, each with its value in use, its default, where the value comes from (`custom`, `deployment` or `default`), its limits and whether a change applies after a restart, and what only the deployment can change, read-only and without any secret ([design rationale](design-rationale.md#settings-in-the-ui-with-defaults)) |
| `PATCH /settings/platform` | admin | `changes`: setting key to new value, `null` to remove the custom value. Every value is checked against the limits of its setting and nothing changes if one is refused. Returns the settings after |
| `GET /settings/email` | admin | The saved settings with `hasPassword`; `404 EMAIL_NOT_CONFIGURED` when none |
| `PUT /settings/email` | admin | `transport` (`smtp`), `host`, `port`, `security` (`starttls`, `tls`, or `none` for a server on the hub's own machine), `username` (`null` for no login), optional `password`, `fromAddress`, optional `fromName`. Replaces the settings; a password left out keeps the saved one, a login needs one (`400`), and `503 SECRETS_KEY_MISSING` when a password is given and the hub has no encryption key |
| `DELETE /settings/email` | admin | Removes the settings and the saved password; `204`, or `404` when none |
| `POST /settings/email/test` | admin | Sends a test message to `to`. `200` with `ok` and, on failure, a `code` and short `message` (`MAIL_AUTH_FAILED`, `MAIL_CONNECTION_FAILED`, `MAIL_TIMEOUT`, `MAIL_TLS_FAILED`, `MAIL_REJECTED`, `MAIL_HOST_NOT_ALLOWED`); a failing server is not an HTTP error. `409 EMAIL_NOT_CONFIGURED` when nothing is saved |

- **No delete.** A person is switched off with `enabled: false`, never removed, so the audit log's names keep meaning something. Adding the same address again is `409 USER_EXISTS`; switch them back on instead.
- **The default account.** `admin` is created on a fresh hub and is listed like anyone else. An admin may disable it once another admin exists. It has no email address until one is added to its record by an admin.
- **Audited.** `auth.signin` (a refused attempt is the same action with outcome `failed`), `auth.signout`, `user.password-change`, `user.add`, `user.update`, `user.reset-password`, `user.delete`, `system.poll`, `settings.update`, `repo.config-update`, `review.override` (the override label added at a head, allowed or refused, by `github:LOGIN`) and `review.override-removed`, `settings.email-update`, `settings.email-remove`, `settings.email-test`, `settings.github-app-update`, `settings.github-app-remove` and `settings.github-app-test`. Details name the user and what changed, never a password.
- **Limits.** At most 1000 people; `409 USER_LIMIT`.
