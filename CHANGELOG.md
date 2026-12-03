# Changelog

All notable changes to this project are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [semantic versioning](https://semver.org/) (while on 0.x, a minor release may contain breaking changes, announced here).

## [Unreleased]

Add new entries here, at the top of the matching heading (Added, Changed, Fixed, Removed). A bullet is a few short sentences.

### Added

- **A workflow that publishes the image** (`publish-images.yml`). Run by hand on `main`, it builds the hub and worker image for amd64 and arm64, scans it before pushing, and pushes `sha-<commit>` to the GitHub Container Registry. A version tag then gives the image pinned in the chart its version tag, after checking that it was built from the tag's sources. See CONTRIBUTING, Releasing.

### Fixed

- **The image scan passes again.** Alpine published fixes for busybox and OpenSSL (7 HIGH findings) before the Node base image was rebuilt, so the scan failed. The runtime stage now runs `apk upgrade` first; the base image stays pinned by digest.

## [0.1.0-alpha.1] - not yet released

The first public release, an **alpha**. The release notes, with the benchmark results and the compatibility table, are in [docs/releases/0.1.0-alpha.1.md](docs/releases/0.1.0-alpha.1.md). The ShopLab benchmark results are in [docs/architecture/benchmark-shoplab.md](docs/architecture/benchmark-shoplab.md), and what is next is in [ROADMAP.md](ROADMAP.md).

### Added

- **The brain.** Stack detection first, then extractors for JavaScript and TypeScript modules, React, Vue and Nuxt, Angular, Svelte, web components (Lit, Stencil), Module Federation and single-spa, Node.js HTTP (Express), HTTP clients, Python (FastAPI, Flask, `requests`, `httpx`, packages), OpenAPI, SQL, ORM models, environment variables, Docker and Compose files, GraphQL, tRPC and message-broker clients. Scans are immutable versions behind a lock, with a reverse index so that "who uses this?" is a lookup. Pushes are found by webhook, or by polling.
- **Reviews on pull requests.** One summary comment kept up to date, up to ten inline comments, and a check run. Each affected call site is *breaks now*, *breaks on upgrade*, *at risk* or *safe*, with file and line. PRs are also compared with each other and with what a merged one removed.
- **Advisory by default, blocking opt-in.** Blocking mode is per repo, fails open after a timeout, and can be let through by a label from someone with write access.
- **An optional model step.** Judging uncertain uses, a second look that checks the model's claims, fix suggestions, an overview, and the **consumer review**: a model reads the files of other repos that talk to the changed one, and every line it names is checked against the real code. Sandboxed `tsc` and `mypy` checks turn *at risk* into *breaks, verified*. Providers: any OpenAI-compatible endpoint (Ollama, vLLM, LM Studio), the Anthropic API, or a coding-agent CLI such as Claude Code, each marked local or external.
- **Search of other repos for names a PR removes**, listed as *may also be affected*, information only.
- **Slack and Microsoft Teams notices** to the owners of repos a PR breaks, one channel per repo.
- **The admin UI** (its own repository): repos, scans, reviews, analytics, Who Uses This, AI providers, audit log and Settings; local accounts with roles.
- **Docker Compose and a Helm chart.** The hub and the worker are one image.
- **The ShopLab benchmark** (`pnpm bench:run`), with a provider for Claude through the Claude Code CLI that needs no API key.

### Security

- Nothing in a scanned repo is run. Symbolic links and `..` cannot reach outside a clone. A hostile model, a hostile repository and secrets in logs, the API and the database were tested end to end. The container image runs as a non-root user and is scanned for vulnerabilities.

### Known limits

- Verdict accuracy is 42% on the hold-out with a strong model. Treat verdicts as advisory.
- No pilot has been run, so the false-block rate of blocking mode is unmeasured. Use advisory mode first.
- Microsoft Teams notices and Microsoft 365 mail sign-in have never been tried against real accounts. The full list is in [ROADMAP.md](ROADMAP.md) and [Edge cases and known limits](docs/architecture/edge-cases-and-known-limits.md).
