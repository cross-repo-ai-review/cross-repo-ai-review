# Design choices and why

The table lists the choices that shape the product. The sections below it give the reasoning for the twelve larger ones: what was chosen, what it was chosen over, and where it is described in the architecture.

| Topic | Decision |
| --- | --- |
| Sign-in | Accounts held by the hub, not single sign-on (10 November 2026, [design rationale](#local-accounts)). An admin adds people by email; the hub emails a temporary password, and a password must be chosen at the first sign-in. A fresh install has `admin` / `admin`, also forced to change. Email settings are entered in the UI and kept encrypted. OpenID Connect is removed; other sign-in methods can be contributed. |
| Git host | GitHub for v1. The Git layer is an adapter, so GitLab, Bitbucket and Azure DevOps can follow. |
| Write path | GitHub App recommended (read code, write comments and checks). A fine-grained token or a CI step per repo remain options (see Merge gate). |
| Where the hub runs | On-premises. The hub is always self-hosted. |
| Model | Bring your own (see Model providers). Claude through the Anthropic API is the reference provider during development, with Ollama on a local GPU as the second tested option. The best model and GPU for an organisation is chosen by benchmarking on the golden set. |
| Code leaving the network | Revised 27 October 2026. The first decision was self-hosted models only. Now the model can be local or external; adding an external provider needs an admin's acknowledgement, and repos can be marked local-only. |
| Secrets | Encrypted in MongoDB, with the master key outside it (31 October 2026, your decision over my suggestion of env or file only). AES-256-GCM, the name authenticated, a key ring with previous keys for rotation; KMS and Vault later behind the same interface. |
| Scan queue | BullMQ on the existing Redis; `scan_jobs` in MongoDB is the record of truth (31 October 2026). A scan is identified by repo, full commit id and type. Failed scans are marked `dead` in `scan_jobs` and kept in the queue for 7 days, instead of a separate dead-letter queue, because the UI reads Mongo. Both scan types run the full scan until the file cache exists. |
| Repo registry | Repo ids are 1 to 100 letters, digits, `.`, `_` or `-` (31 October 2026), because they are part of contract ids and may become directory names. Every registry value an admin types is validated in the registry service before it is stored; the store only persists. The git host is an adapter id on the repo (`host`), and the hosts a clone may use are an operator allow-list (`ALLOWED_GIT_HOSTS`). |
| Reverse index buckets | One `reverse_index` document per contract and consumer repo, always (31 October 2026). A popular contract cannot outgrow a document, and an update rewrites only the buckets of the repo that changed. Migration `0004` drops the old per-contract documents, which are derived data, and leaves a rebuild pending. |
| Brain version storage | Always a header plus batches, never a single large document (31 October 2026). One storage shape means every test and every scan exercises the large-brain path. The header is inserted last and names its batches by `writeId`, which makes a save safe against crashes and against a writer whose lock expired. |
| Review prompt | Optional, set by the admin per repo (30 October 2026). Setup asks whether the repo has one and, if so, for its URL: a file in the repo, read from the tracked branch, or any external `https` URL. Without one, the repo review is skipped and the summary says so; the cross-repo check is unaffected. |
| Tracked branch | The user's choice per repo (`dev`, `stage`, `main` or any other). Setup help text recommends the branch that matches production. |
| Languages in v1 | JavaScript, TypeScript, Node.js and Python. |
| Repos and PRs per day | Not fixed. They are inputs to the cost estimator. |
| Config ownership | Each repo team owns its `.cross-repo-ai-review.yml` and gating policy. The platform team owns the platform default and the hub hard limits. |
| Consumer notices | A Slack or Microsoft Teams channel per team. No issues are opened. |
| Consumer type-checks | TypeScript (compiler API) and mypy confirm *at risk* uses as verified breaks, on by default; never the repo's own tooling, never downward ([design rationale](#type-checking-consumers)). |

## Language packs, dialects and versioned contracts

*Described in [Extensibility and versioning](extensibility-and-versioning.md).*

Languages and framework versions keep growing, and a repo can be half-way through a migration. So each language is a self-contained **pack** (`src/extractors/languages/<id>/`) with one manifest, and the core knows no language. Formats that belong to no language (OpenAPI, SQL, `.env`, GraphQL) live in a `neutral` pack. ESLint enforces the boundaries: a pack imports only `contracts/` and itself, and reads files only through its context.

A framework major version is a **dialect** in its own file, chosen by the version range and overridden by the syntax actually present. Parsers sit behind a `ParserAdapter`, and the adapter's id and version are part of every cache key. Everything stored carries a `schemaVersion` and every extractor its own version, so a PR is compared with the brain only when both came from the same extractor versions (otherwise the base commit is rescanned first). Every extractor passes one conformance kit: valid output, determinism, no crash on fuzzed input, no read outside the repo, no code execution, time and memory budgets.

Rejected: one extractor per framework version (duplicated logic, two extractors disagreeing on one repo), branching on the version inside one file (files grow, old behaviour changes by accident), and running each framework's own compiler or build (it needs repo code to run, which the security model forbids). A parser that needs a process of its own, such as Python's, is run by the host and only named by the pack.

## Linking components by tag

*Described in [Stack detection and extractors](stack-detection-and-extractors.md#linking-consumers-to-providers).*

Angular components and custom elements are used by tag (`<acme-card>`), and the tag is registered in the provider's repo, so a scan of the consumer alone cannot tell which class it is. Guessing the class from its name missed every use reached through an `NgModule`, a side-effect import or a script tag. Instead, consumer extractors report the tag as a consumed contract with the reserved specifier prefix `selector:`, and the linker resolves it through a selector index built from what providers already store. Two repos registering one tag is a real conflict and is reported, not hidden. No stored schema changed.

## Local accounts

*Described in [Security](security.md) and [Admin UI](admin-ui.md).*

The project is installed by anyone, including teams with no identity provider, so the hub has its own accounts and single sign-on was removed from the core. An admin adds a person by email and role (`viewer`, `auditor`, `admin`); the hub emails a temporary password that must be replaced at first sign-in. A fresh install has one known credential, `admin` / `admin`, which can do nothing but change its own password. Passwords are hashed with scrypt, sign-in is throttled per username and per address with one error for every failure, sessions are server-side, and the last admin cannot be lost. Mail goes through a `MailTransport` interface, so other transports can be contributed. Not built: self-service password reset, two-factor authentication, importing people.

## Settings in the UI, with defaults

*Described in [Configuration](configuration.md).*

An admin can change every operational setting in the UI, and every setting has a default. Each has three layers, strongest first: a custom value set in the UI, the deployment's environment variable, and the built-in default. One registry in the code is the source of validation, the API, the form and the settings reference (`docs/admin/settings.md`). Only changes are stored, so a better default in a later release reaches everyone who did not change that setting. Each change is audited with before and after values. Secrets are never settings, and a setting cannot weaken a safety rule: hard limits cannot be overridden by a repo. Things the hub needs before it can read its database (`MONGODB_URI`, `REDIS_URL`, the encryption key, `PUBLIC_URL`) stay outside the UI. A repo can differ through its `.cross-repo-ai-review.yml` or an admin's override, in the order hard limits, admin override, repo file, platform value.

## Blocking mode

*Described in [Merge gate, comments and notices](merge-gate-comments-and-notices.md#advisory-and-blocking-modes).*

Reviews are advisory by default. A repo can opt in to a review that fails its check. One pure function turns the verdict and the repo's gate into the check's conclusion, so the check, the summary and the Reviews screen cannot disagree. Blocking fails only on grounds from the scan: a model's note can lower or raise nothing, and the one model finding that can count needs the second check to confirm it. A required check that stays pending would stop every merge in an outage, so blocking **fails open** after a timeout by default (`gate.timeoutMinutes`, `gate.onTimeout`). A label can override a failing check, but only when the person who added it has write access, looked up with the App's own token; the audit log records who. The hub cannot see whether a repo marks the check as required, so the Repo config screen says so. Advisory repos record `wouldBlock` on every run, so a team can judge from real runs when to switch.

## Mail sign-in with OAuth2

*Described in [Security](security.md) and the [setup guide](../admin/email-oauth2.md).*

Microsoft is switching off password login for SMTP, and many companies forbid app passwords, so the hub has an `smtp-oauth2` transport next to plain SMTP. Microsoft 365 uses the client-credentials grant; Google uses a service account or, for a personal account, a refresh token. The server is fixed per provider (`smtp.office365.com`, `smtp.gmail.com`, STARTTLS), so the settings cannot point the hub at an internal address. The client secret and the private key are encrypted and write-only like the SMTP password, tokens live only in memory, and failures say what to fix without echoing the provider's text. A small token client with no new dependency does the exchange. **Only the Google refresh-token method has been tried on a real account; Microsoft 365 has never been tested against a real tenant.**

## One comment per review

*Described in [Merge gate, comments and notices](merge-gate-comments-and-notices.md) and [PR review flow](pr-review-flow-end-to-end.md).*

Many comments on a pull request are daunting, and a shape change (a response field, a status code) is usually anchored on a handler whose changed lines are in another file, so inline comments often cannot be placed at all. So **the summary comment is the review**: one per pull request, found by its marker, edited in place, always posted. It holds the issue list, each issue Open, New (found in review N), Fixed (with the commit) or Reopened, compared by fingerprint, with fixed issues folded rather than deleted. A review that could not judge something (an AI step failed) says nothing about the issues only that step could find. Inline comments are a setting (`review.inlineComments`, on by default, at most ten per review, most severe first); turning them off places none and keeps earlier ones up to date.

## Recommended review prompts

*Described in [Configuration](configuration.md#review-prompt-optional) and [Review agent](review-agent.md).*

Most repos have no review prompt, so the repo review is skipped. The hub builds a recommended one on request from reviewed Markdown **blocks**, each for one concern of one technology, selected by the repo's detected stack and combined under one length limit (the prompt takes room from the diff). The hub never writes to a repo: an admin reads the text, adds it through a normal pull request, and the repo's developers edit it. It is shown as plain text with Copy and Download. Generation by a model was built and removed; see [Generation by a model](review-agent.md#generation-by-a-model-an-idea-for-the-community) for the design and lessons, left for contributors.

## Notice channels per repo

*Described in [Merge gate, comments and notices](merge-gate-comments-and-notices.md).*

A repo has at most one channel, a Slack or Teams webhook set by an admin on that repo. There is no hub-wide list and no bot with the run of a workspace. The address is a secret: encrypted, never returned or logged. It must be the service's own (`https`, a host on a short allow-list, no redirects), so a typo or a hostile value cannot make the hub call an internal address. After a review, each repo that the PR **breaks now** and that has a channel gets one message, once per head commit; *at risk* is never sent, since that would fill channels with maybes. A failure is counted and retried on the next review of the head, and never fails or delays the review. Text from repos is shortened, stripped and escaped so it cannot mention anyone or make a link. Slack has been tried on a real workspace; Teams never.

## Type-checking consumers

*Described in [Review agent](review-agent.md) and [Security](security.md).*

A use the scan can only call *at risk* is often fine, and a compiler can tell. For uses of typed contracts in TypeScript, JavaScript and Python, the review checks the consumer against the provider's types before and after the PR. An error inside the use that is absent before the PR makes it a **verified** break, with the compiler's message as the reason. No error leaves it *at risk*, because the check sees only part of the consumer's world: the result only ever moves upward. TypeScript runs through the compiler API in a worker thread with the provider's source in memory and every other import as `any`, so no install, build or repo code runs; mypy runs in a child process with the hub's own configuration (never the repo's, which could load plugins), `--no-site-packages`, and CPU, memory and time limits. A budget bounds the work (10 consumer packages, 50 files each, 60 seconds each, 5 minutes in all). It is on by default, with a setting to turn it off. A compiler message quotes consumer code, so it is cut to one line and escaped. Rejected: running the consumer's own `tsc` or `mypy` (needs an install, which runs repo code) and downgrading on a clean check.

## Searching for removed names

*Measured in [ShopLab benchmark](benchmark-shoplab.md#the-name-search).*

A review reports a break only when an extractor recorded the use, the linker joined it, and an impact rule judged it hit. Uses no extractor models are invisible. The benchmark's grep baseline finds most of them (95% of PRs) but at 7% precision. So each scan records the names of a repo's text files in a `name_index` collection, and a review looks up the names a PR takes away in the other repos. It uses distinctive names only, names the repo offers others, and files that also name the PR's repo. Each hit is an **unlinked reference**. When graded, the search doubled the share of breaking PRs flagged (20% to 40%) but only 1 of its 8 places was a real break, and precision, quiet rate and verdict accuracy all fell. So unlinked references are **information only**: they are listed under *May also be affected* and never change the verdict, the counts or the check. Our own evaluation sets, which kept 100% precision, did not predict this; a hand-built set can flatter a method.

## The consumer review

*Described in [Review agent](review-agent.md) and measured in [ShopLab benchmark](benchmark-shoplab.md#the-consumer-review).*

None of the deterministic steps reads code that an extractor did not link first. A reviewer who knows the organisation opens the code of the services that call the changed repo and reads it against the diff. So a model does that, with code in control at every step:

- **Code chooses what it reads.** Files of other repos, at the versions the review pinned, ranked by linked use of a changed contract, names the PR takes away, any linked use of the repo, and anchors; ties broken by how much of the diff they share. At most 8 files, cut to windows of 40 lines.
- **Code checks every answer.** A finding is kept only if its file and line were shown, its quoted text comes from that line (a part of the line is enough if it holds a name and is at least 12 characters or half the line), and a second look supports it. Places the scan already reports are not repeated.
- **It can raise a verdict to *at risk*, never to *breaks*, and never blocks a merge** in any gate mode.
- **Consent is per consumer repo.** A repo marked local-only goes only to a local provider; if none may take it, its files are not read and the summary names it. The comment never quotes another repo's code. The step is on by default whenever a `reasoning` model is set up, with a platform switch.

Two things were tried and dropped. Checking one claim per verifier call looked better on one real PR with small models, but on the benchmark with Sonnet it lowered site recall in every paired run (median -7 points) at 16% more tokens, so the batch of up to 10 stays. Wider parsing (five extractor PRs) changed nothing on either benchmark set.

