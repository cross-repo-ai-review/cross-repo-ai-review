<p align="center">
  <img src="docs/assets/banner.png" alt="Cross-Repo AI Review: the intelligence that connects and secures your ecosystem" width="720" />
</p>

# Cross-Repo AI Review

**An AI pull-request reviewer that knows who else uses your code.**

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Status: alpha](https://img.shields.io/badge/status-alpha-orange.svg)

Your pull request passes lint, unit tests and review, because nothing inside its repo is broken. Then a front end, a service or a script in _another_ repo, which uses what you just changed, breaks in production. Cross-Repo AI Review keeps a map of what every repo exposes and what it uses from the others, and on each pull request tells you **what breaks, where (repo, file, line), and how to fix it**, before you merge.

> **Alpha (`v0.1.0-alpha.1`).** It runs end to end and the results below are measured, but it is early: verdicts are advisory, and no pilot has been run on real repositories over weeks. Use advisory mode first. [What is next](ROADMAP.md).

## What makes it different

- **It sees across repos.** Most AI reviewers see the repo the PR is in. This one scans your whole organisation into a versioned **brain** and finds every consumer of a changed component, function, API route, event, table, config key or environment variable.
- **Findings come from code, not from a model.** Parsers and the brain decide what changed and who uses it. A model is optional, and it can never change a verdict by itself. If it is down, the findings still ship.
- **Every finding shows its evidence.** File, line and the exact code. A quote the model cites is checked against the real file, and anything that does not match is dropped. On the hold-out benchmark, **100% of cited evidence was real**.
- **A model reads other repos' code for you.** The _consumer review_ opens the files of the repos that talk to the changed one and reads them against your diff, to find breaks no extractor models. Every line it names is checked by code and by a second look.
- **Verified by a compiler.** For TypeScript, JavaScript and Python consumers, sandboxed `tsc` and `mypy` checks turn an _at risk_ use into **breaks, verified**, with the compiler's own message. Nothing from your repos is installed, built or run.
- **Version-aware.** It tells _breaks now_ (a Module Federation remote loaded at runtime) from _breaks on upgrade_ (a consumer pinned to an older package), and flags a breaking change released without a major bump.
- **Reads the stacks you have.** React, Vue and Nuxt, Angular, Svelte, web components, Module Federation, single-spa, Express, Fastify, Koa, NestJS, Next.js, FastAPI, Flask, Django, OpenAPI, GraphQL, tRPC, message brokers, SQL migrations, ORM models, env vars, Docker and Compose. Each framework version is its own dialect, so repos halfway through an upgrade read correctly.
- **Bring your own AI.** Ollama, vLLM, LM Studio or any OpenAI-compatible endpoint, the Anthropic API, or a coding-agent CLI (Claude Code). Each provider is marked local or external, and a repo can be kept **local-only** so its code never leaves your network.
- **One comment, kept up to date.** A summary with an issue list: new, fixed and reopened across pushes. Optional inline comments. It also compares open PRs with each other, so two PRs that break each other are caught before either merges.
- **Advisory first, blocking when you trust it.** Blocking mode is opt-in per repo, fails open after a timeout, and can be overridden by a label from someone with write access, with every override on record.
- **Who Uses This.** Ask the brain what depends on `GET /users/{id}` or `DataTable`, with no PR open.
- **Self-hosted, read-only.** It runs on your servers, never writes to your repos, and treats scanned code, PR text and model output as untrusted.
- **Tells the owners.** Slack or Microsoft Teams notices to the teams whose repos a PR breaks.

### What a developer sees (illustrative)

> ### Cross-repo review: 2 consumers will break
>
> `DataTable` no longer accepts `onSort` (mfe-3-common, `src/DataTable.tsx:12`).
>
> | Consumer        | Location                  | Verdict                                                  |
> | --------------- | ------------------------- | -------------------------------------------------------- |
> | mfe-6-payroll   | `src/pages/Batch.tsx:118` | Breaks now (Module Federation remote, loaded at runtime) |
> | mfe-7-timesheet | `src/Grid.tsx:40`         | Breaks now                                               |
>
> **Fix here, backward-compatible:** keep `onSort` as an optional, deprecated prop for one release.
>
> Mode: advisory · Checked 2 of 2 consumer repos · Brain versions: mfe-3-common v42, mfe-6-payroll v17, mfe-7-timesheet v23

## Quick start

You need Docker with Compose and `git`. No GitHub account is needed for the first steps: public repos can be read without one.

**1. Get the code and the admin UI.** The UI is its own repository and is expected next to this one.

```bash
git clone https://github.com/cross-repo-ai-review/cross-repo-ai-review.git
git clone https://github.com/cross-repo-ai-review/cross-repo-ai-review-ui.git
cd cross-repo-ai-review
```

**2. Make a key that encrypts the secrets the hub stores** (provider keys, the GitHub App's private key, mail passwords). Keep it outside the database; losing it means entering those secrets again.

```bash
cp .env.example .env
echo "SECRETS_ENCRYPTION_KEY=$(openssl rand -base64 32)" >> .env
```

**3. Start everything.** The first run builds the images, which takes a few minutes.

```bash
docker compose --profile ui up -d --build
docker compose ps        # hub and ui should say "healthy" within a minute
```

This starts the hub (the API), the **worker** (it clones, scans and reviews; without it nothing is ever scanned), MongoDB, Redis and the admin UI. Everything listens on `localhost` only.

**4. Sign in** at `http://localhost:8081` as `admin` with the password `admin`. You must choose a new password at once.

**5. See the map.** Under **Repos**, choose **Add Repo** for two public repos that depend on each other, for example the example repositories `https://github.com/fisrtstep/iam-ms.git` and `https://github.com/fisrtstep/cart-ms.git` (branch `main`; small services built to test the scanner), then choose **Scan now** in each row's **Actions** menu. When the scans on the **Scans** screen say `succeeded`, open **Who Uses This** and ask what uses `GET /users/{id}`: `cart-ms` calls it.

That part needs no outside account. The rest connects it to your pull requests:

- **Reviews on pull requests** need a GitHub App, because only an App can post the comment and the check. [Set it up](docs/admin/github-app-setup.md) (about 10 minutes). Without a public address for the hub, GitHub cannot send webhooks, and the hub polls instead (every 5 minutes by default).
- **A model** (optional): add a provider under **AI Providers**, for example a local Ollama (`http://host.docker.internal:11434/v1`) so no code leaves your machine. Without one, every verdict comes from the scan alone. See [Bring your own AI](#bring-your-own-ai).
- **Email** for adding people: **Settings, Email**, with [OAuth2 for Microsoft 365 and Google](docs/admin/email-oauth2.md) or a plain SMTP server.

To stop it: `docker compose --profile ui down` (add `-v` to delete the data). More: [running the hub](docs/admin/running-the-hub.md), [Kubernetes](docs/admin/kubernetes.md).

## How well does it work?

Measured on **ShopLab**, a set of about twenty connected repos built for this purpose, with pull requests whose breaks were written down first and kept away from the agent. The numbers below are from a **hold-out** of 19 pull requests that were run once, blind, against a protocol fixed beforehand, scored by a separate grader. Each configuration ran three times; the table gives the median and the range.

| Hold-out, 19 PRs                              | A: scan only | B: Ollama 7B | C: Claude Sonnet 5.5 |
| --------------------------------------------- | ------------ | ------------ | -------------------- |
| PRs that break something, flagged             | 44%          | 33%          | **89%** (78–89)      |
| Break sites found (file and line)             | 33%          | 19%          | **64%** (58–67)      |
| Hard sites found (no extractor models the use) | 46%          | 46%          | **62%**              |
| Reported sites that are real                  | 55%          | 41%          | **77%** (70–85)      |
| Safe PRs left quiet                           | 80%          | 80%          | 80%                  |
| Verdict exactly right                         | 26%          | 26%          | **42%**              |
| Cited evidence that is real                   | 100%         | 100%         | **100%**             |

**What this says, honestly:**

- With a strong model the review flags nearly nine in ten breaking pull requests and finds about two thirds of the places. Against the scan alone that is +44 points of PR recall and +31 of site recall.
- **The model matters.** A small local 7B model did no better than the scan alone. On a development set the consumer review scored 27% site recall and 44% precision with `qwen2.5-coder` 14B, 33% and 56% with `gpt-oss-120b`, and 43% and 93% with Claude Sonnet 5.5. **For the best accuracy, use a strong model.** Other models are not measured yet, and contributions are welcome.
- It is **not yet accurate about the verdict** (42%), and about one reported place in four is not a real break. Treat verdicts as advisory and read the findings.
- ShopLab was built by this project, in one domain, and 19 pull requests give wide intervals (site recall 39–89%). These numbers are a starting point. Method, definitions and the development history are in the [ShopLab benchmark](docs/architecture/benchmark-shoplab.md), and you can run the benchmark yourself: [Running the ShopLab benchmark](docs/guides/running-the-shoplab-benchmark.md).

## Bring your own AI

| Type                | Examples                                              | You provide                                  |
| ------------------- | ----------------------------------------------------- | -------------------------------------------- |
| Local model         | Ollama, vLLM, LM Studio, any OpenAI-compatible server | Base URL, for example `http://gpu-box:11434/v1` |
| Provider API        | Anthropic (Claude)                                    | API key and model id                         |
| Coding agent CLI    | Claude Code (headless)                                | The CLI's own login or API key               |

- Each role (for example reasoning and summaries) can use a different provider.
- Each provider is marked **local** or **external**. Adding an external one asks an admin to confirm that code may leave the network, and a repo can be kept local-only.
- A chat subscription does not give other apps API access. Use a developer API key, a cloud deployment, a local model, or an agent CLI.

## How it works

```text
 tracked branch moves ──► scan workers ──► brain (MongoDB, versioned)
                                                  │
 pull request ──► review agent ◄──────────────────┘  reads a pinned snapshot
                    │
                    ├──► your AI (local model, provider API or agent CLI)
                    ├──► PR comments + check status (GitHub)
                    └──► Slack / Teams notices
```

- **Brain path.** When a tracked branch moves, a worker clones that commit, detects its stack, runs the matching extractors and writes a new immutable brain version. A review never reads a half-written brain.
- **Review path.** The hub diffs the PR's contracts against the brain, finds every consumer, and grades each use. Then the optional model steps run: judging uncertain uses, a second look, the consumer review, fixes and an overview. Findings are JSON checked against evidence, and the hub writes the comment from templates.
- **Repo code is never executed.** Scanning is reading: no install, no build, no `require` of a config.

Each language is a plugin pack and each framework version a dialect, so languages and versions are added without touching the engine or breaking older ones. See the [architecture](docs/architecture/index.md), [design choices](docs/architecture/design-rationale.md) and [Extensibility and versioning](docs/architecture/extensibility-and-versioning.md).

## Configuration

Platform defaults are set in the admin UI, and every setting has a default ([the reference](docs/admin/settings.md)). A repo can override review settings with a `.cross-repo-ai-review.yml` on its tracked branch:

```yaml
version: 1
trackedBranch: main # the branch that matches production
gate:
  mode: advisory # advisory (default) or blocking
  failOn: [breaks_now, inrepo_high]
  overrideLabel: cross-repo-ack
```

## Security model

- **Runs on your servers.** The brain is a map of your architecture and stays with you.
- **Read-only access to code.** It posts comments and a check result, nothing more. It never pushes, merges or writes files in your repos.
- **The agent returns data, not actions.** Comments are rendered from templates, so text hidden in scanned code cannot make the agent approve anything or post arbitrary content.
- **Secrets are encrypted at rest** and never shown, logged or returned. A hostile model, a hostile repository and secret leakage were tested end to end ([Security](docs/architecture/security.md)).

Recommended GitHub App permissions: Contents (read), Metadata (read), Pull requests (write), Checks (write).

## Known limits

- **Alpha:** verdict accuracy is 42% with a strong model, there is no pilot, and Microsoft Teams notices and Microsoft 365 mail sign-in were never tried against real accounts.
- Behaviour changes with no signature change (a new default, different null handling) are flagged _at risk_ at best. Dynamic code (string-built URLs, runtime-loaded modules) is found with lower confidence.
- CSS class names, design tokens, test ids and CI variables are not scanned.
- GitHub only. JavaScript, TypeScript, Node.js and Python only; other languages are detected and reported as not covered.

More in [Edge cases and known limits](docs/architecture/edge-cases-and-known-limits.md).

## Documentation

[Architecture](docs/architecture/index.md) · [Running the hub](docs/admin/running-the-hub.md) · [GitHub App setup](docs/admin/github-app-setup.md) · [Kubernetes](docs/admin/kubernetes.md) · [Settings](docs/admin/settings.md) · [Sizing and performance](docs/guides/sizing-and-performance.md) · [Roadmap](ROADMAP.md)

## Contributing

This is an open-source project and contributions are welcome. Everyone can clone it and open a pull request; the maintainer reviews and merges them. Start with [CONTRIBUTING.md](CONTRIBUTING.md), and see the [roadmap](ROADMAP.md) for what needs doing. Good places to start:

- **Language packs** (Go, Java, C#, Kotlin): one self-contained folder, see [authoring an extractor](docs/guides/authoring-an-extractor.md).
- **Framework extractors and dialects** and new contract kinds (protobuf and gRPC, Terraform state, design tokens).
- **Model providers and measuring more models** on the benchmark: [authoring a provider](docs/guides/authoring-a-provider.md).
- **Git hosts** (GitLab, Bitbucket, Azure DevOps) and **notification channels**.
- **Integrations left out of the core:** incident tools (Jira, PagerDuty), consumer CI results, delivery metrics. The analytics API exposes finding records with a stable schema for this.

## License

[MIT](LICENSE) © 2026 Prostil Hardi
