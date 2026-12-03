# Contributing

Thanks for your interest in Cross-Repo AI Review. Anyone can contribute: report a bug, suggest a feature, improve the docs, or send code. This page says how.

## The short version

1. **Look first.** Search the [issues](https://github.com/cross-repo-ai-review/cross-repo-ai-review/issues) and the [roadmap](ROADMAP.md). For anything bigger than a small fix, open an issue (or a [discussion](https://github.com/cross-repo-ai-review/cross-repo-ai-review/discussions)) and say what you plan, so nobody builds the same thing twice and the design can be agreed before you write it.
2. **Fork** the repository and clone your fork. Create a branch named `feat/...`, `fix/...` or `docs/...`.
3. **Make the change**, with tests, following [`CLAUDE.md`](CLAUDE.md) (the development rules and the definition of done).
4. **Run the checks** below on your machine, because a pull request is judged on them.
5. **Open a pull request** against `main` and fill in the template, including what you did **not** test.
6. **Review.** The maintainer reviews every pull request and is the only person who merges. Expect questions and requested changes; push more commits to the same branch (the history is squashed on merge). Approvals are reset when you push, so say what changed.

Nobody can push to `main` directly, the maintainer included: every change goes through a pull request and the CI checks. The first time you contribute, GitHub holds your workflow runs until a maintainer approves them.

**Good first contributions** are labelled `good first issue` and `help wanted` on the issue tracker. Writing a [review prompt block](docs/guides/writing-a-review-prompt-block.md), adding a [fixture or dialect](docs/guides/authoring-an-extractor.md), measuring another model with the [benchmark](docs/guides/running-the-shoplab-benchmark.md), or fixing documentation are all good starts.

By contributing you agree that your work is released under the project's [MIT licence](LICENSE).

Before writing code, read [`CLAUDE.md`](CLAUDE.md) (development rules and definition of done), [`docs/architecture/index.md`](docs/architecture/index.md) (what we are building) and [`ROADMAP.md`](ROADMAP.md) (what to build next).

## Prerequisites

- Node.js 24 (see [`.nvmrc`](.nvmrc); `nvm use` picks it up). `pnpm test` refuses to run on another major, because a result from the wrong version does not count
- pnpm, through Corepack: `corepack enable`
- Docker with Compose, to run MongoDB and Redis locally

## Getting started

```sh
docker compose up -d redis   # the queue tests need Redis; MongoDB runs in memory
pnpm install && pnpm test    # install also sets up the pre-commit hook
```

`pnpm test:coverage` adds a coverage summary (`coverage/`, git-ignored); it is a guide, with about 80% as the aim for `brain/`, `review/` and `extractors/`.

To run the whole stack in containers:

```sh
docker compose up -d --build
curl http://localhost:3000/readyz
```

To run the hub from source against containerised dependencies:

```sh
docker compose up -d mongo redis
cp .env.example .env
pnpm dev
```

To ask the brain "who uses this?", scan local checkouts (your own repositories, or the public example repositories under [`fisrtstep`](https://github.com/fisrtstep): the micro-frontends `host`, `cart`, `catalog` and `account`, and the services `iam-ms`, `cart-ms`, `catalog-ms` and `invoices`, which the `eval:*` sets pin by commit), then query the hub. The repo id is the folder name, and a federation module is named by its container `name`:

```sh
pnpm scan:local ../host ../cart ../catalog ../account
# or straight from GitHub, with an optional #branch-or-commit:
pnpm scan:local https://github.com/fisrtstep/host.git 'https://github.com/fisrtstep/cart.git#scenario/cart-remove-page-export'
curl 'http://localhost:3000/api/v1/consumers?specifier=host/ui&name=Button'
```

To see what a change would break, check out a branch of one repo and scan it with `--no-index`. The new version is then compared with what the reverse index was built from:

```sh
git -C ../host switch scenario/host-button-loading-rename
pnpm scan:local --no-index ../host
curl 'http://localhost:3000/api/v1/repos/host/impact'
```

## Commands

| Command | What it does |
| --- | --- |
| `pnpm dev` | Run the hub with reload on change |
| `pnpm test` | Run the test suite once (`pnpm test:watch` to keep it running). `pnpm test --project brain` (or `review`, `api`) runs one group, as CI does in parallel jobs. The groups are lists of folders in [`test/groups.ts`](test/groups.ts): a new folder under `test/` must be added there, and `test/config/groups.test.ts` fails until it is |
| `pnpm typecheck` | Type-check source, tests and scripts |
| `pnpm lint` | ESLint, failing on any warning |
| `pnpm format` | Format with Prettier (`pnpm format:check` to check only) |
| `pnpm build` | Compile to `dist/` |
| `pnpm openapi` | Regenerate `openapi.json`; commit it with any API change |
| `pnpm eval:onboarding [--json]` | Onboard the Module Federation test set's real repos in every order, and with workers racing, and check that all paths end with the identical reverse index (clones the test repos; needs network access; also run nightly in CI) |
| `pnpm eval:mfe [--json]` | Score the scanner against the Module Federation test set's answer key (clones the test repos at pinned commits; needs network access; also run nightly in CI) |
| `pnpm eval:vue [--json]` | The same scoring for the Vue test set (`@vueform/multiselect` and five public repos that use it); its scenarios are patches to the provider in `test/eval/vue/scenarios/`. Its answer key records a baseline, so it fails on a regression and says when to raise it (clones the test repos; needs network access; also run nightly in CI) |
| `pnpm chart:check` | Lint the Helm chart, render it with every part on and validate the result against the Kubernetes schemas, from the tools' images (needs Docker only) |
| `pnpm load-check [--consumers N]` | Build an org of N apps (300 by default) and a design system, scan, store and index it, then review the worst pull request on the design system, and say what it cost and whether the bottleneck mitigations hold (no network; a few minutes at 1000) |
| `pnpm prune [--dry-run]` | Apply the retention policy now, as the nightly reconciliation does: old brain versions with their batches (never one in use) and old finished scan records. `--dry-run` says what would be removed and removes nothing |
| `pnpm scan:local [--no-index] <path>...` | Scan local checkouts, or repositories cloned from URLs, into the configured MongoDB and rebuild the reverse index, or with `--no-index` leave it as it was so the scans act as a proposed change (a development helper until the scan queue) |

## Adding a language, framework or version

Extractors are built so new support never breaks old support. For a walk-through with a working example, read [writing an extractor](docs/guides/authoring-an-extractor.md); for a model that the three provider adapters do not reach, [adding a model provider](docs/guides/authoring-a-provider.md). The design is in [Extensibility and versioning](docs/architecture/extensibility-and-versioning.md#extensibility-and-versioning); the rules are in the "Extractor contract" section of [`CLAUDE.md`](CLAUDE.md).

**A new major version of a supported framework** (for example React 20):

1. Add fixtures under `test/fixtures/<pack>/<extractor>/<new-dialect>/` with the contracts you expect. Write these first.
2. Add a dialect file next to the existing ones and its version range in the extractor's `supports` list.
3. Bump the extractor's minor version and regenerate the support table.
4. Every existing dialect's fixtures must still pass unchanged. Do not edit an older dialect to make a new version work.

**A new framework in a supported language** (for example Solid):

1. Add its detection rules to the language pack.
2. Create `languages/<pack>/extractors/<name>/` with the manifest, one dialect per supported major version, and fixtures for each.
3. Register the extractor in the pack's `pack.ts`.
4. Pass the conformance kit.

**A new language** (for example Go):

1. Create `src/extractors/languages/<id>/` with `pack.ts`, detection rules, a parser adapter and its extractors, plus fixtures under `test/fixtures/<id>/`.
2. Register the pack in the registry.
3. Pass the conformance kit (`pnpm test` runs it for every registered extractor; see below). Apart from the registry entry, no file outside your pack should change; if one has to, open an issue first, because it means the SDK is missing something.

**Fixtures and the conformance kit.** Put each fixture repo in `test/fixtures/<pack>/<extractor>/<dialect>/`, or `<dialect>--<label>/` for several cases of one dialect, with an `expected.json` holding the golden output. `pnpm test` then checks your extractor: the output is schema-valid and identical across runs and file orders; truncated, empty and garbage files never make it fail or time out; it stays within its budget; and every dialect in `supports` has a fixture.

**An email transport** (for example SendGrid, Amazon SES or Microsoft Graph). The hub sends people their temporary passwords through the `MailTransport` interface in [`src/mail/types.ts`](src/mail/types.ts); SMTP in [`src/mail/smtp.ts`](src/mail/smtp.ts) is the example to follow.

1. Add a variant to `MailSettings` in `types.ts` with its own `transport` id and fields (no secret in it: the secret goes in the encrypted secret store, as `mail-smtp` does).
2. Write `src/mail/<name>.ts` that returns a `MailTransport` (`send` and `verify`). Throw `MailSendError` with one of the `MailFailure` codes and a short message that is safe to show an admin; use `describeFailure` for the common cases. Never put a password, a message body or a stack in a message.
3. Resolve any host you connect to with `resolveMailHost`, so link-local and cloud metadata addresses stay refused.
4. Register the factory in `src/mail/registry.ts`, and teach `MailSettingsStore` and the request schema in `src/api/settings/schemas.ts` the new fields.
5. Test it against a fake server of the service (see `test/helpers/fake-smtp.ts`), including a refused login, a refused recipient and a timeout.

## Releasing (maintainers)

The notes of a release say what the code and the tests show, and what is still unchecked.

A release is a version tag on a commit that was merged to `main` and passed CI. Two workflows run on the tag: `release.yml` creates the GitHub Release and attaches `openapi.json`, so the UI repository can generate its client from a fixed contract, and `publish-images.yml` gives the pinned image its version tag. The order matters, because the image that ships must be the one that was tested:

1. **Bump the version** in `package.json` (`0.1.0-alpha.1`), run `pnpm openapi` if the API changed, and merge it.
2. **Build the image:** run **Publish images** by hand on `main` (Actions tab, version field empty). It builds for amd64 and arm64, scans the image with Trivy before pushing, and pushes `sha-<commit>`. The digest is in the job summary.
3. **Pin the digest** in a pull request: `image.repository` and `image.digest` in `charts/cross-repo-ai-review/values.yaml` (and the UI image in `compose.yaml` and the chart's `ui.image`). Merge it. Only the chart and Compose files change, so the image still matches the sources.
4. **Dry run (optional):** run **Publish images** by hand with the version filled in. It checks the digest and the sources and tags nothing.
5. **Tag the merge commit** and push the tag: `git tag v0.1.0-alpha.1 && git push origin v0.1.0-alpha.1`. A tag with a pre-release part is published as a pre-release and the image gets no `latest` tag. The image job refuses to run if the chart has no digest, or if the Dockerfile's inputs (`src`, `package.json`, the lockfile and so on) changed since the image was built. The release workflow refuses if the tag is not on `main`, has no successful CI run, is not a version, differs from `package.json`, or if the committed `openapi.json` is not what the code generates. `pnpm release:check v0.1.0-alpha.1` runs the same version and spec checks locally.
6. **Make the package public** (first release only): in the organisation's Packages settings, set the image's visibility to public. GHCR packages start private.

The spec is at `https://github.com/<owner>/<repo>/releases/download/<tag>/openapi.json`, and the newest full release's at `.../releases/latest/download/openapi.json`. Its `info.version` is the API version, which moves independently of the package version.

## Ideas open for contributors

Things the project would welcome but does not plan to build itself:

- **Draft a review prompt with a model** for a stack that no reviewed block covers. A first version was built and removed, and the design, the owner's answers to its open questions and the lessons from it are in [Review agent](docs/architecture/review-agent.md#generation-by-a-model-an-idea-for-the-community). Measure what it drafts with `pnpm eval:prompts` before claiming it is good. Open an issue first so the design can be agreed.

Reviewed blocks for more stacks are also welcome: [how to write one](docs/guides/writing-a-review-prompt-block.md).

## Pull requests

- One concern per PR, under about 400 changed lines where possible.
- [Conventional Commits](https://www.conventionalcommits.org) for commit messages; branches named `feat/...` or `fix/...`.
- Fill in the PR template, including what you did **not** test.
- Ask in an issue before adding a dependency or changing CI.
- You can have several pull requests open, but keep them independent (no branch built on another unmerged one), so the maintainer can merge them in any order.
- Pull requests from forks are reviewed by the maintainer, who approves their workflow runs first.
- Add a short entry to `CHANGELOG.md` under *Unreleased*: what changed for a user, any breaking note and any new setting, in a few sentences. The reasoning belongs in the PR and the architecture, not the changelog.

## Dependency updates and security scans

- **Dependabot** (`.github/dependabot.yml`) opens weekly pull requests: two grouped ones for npm packages (runtime and development, minor and patch), one each for the Angular, Vue and Svelte compilers and the `mongodb` driver, one for GitHub Actions, and image digests for the Dockerfile and `compose.yaml`. A release is three days old before it gets a pull request. Major versions of TypeScript, `@types/node`, the Node image, MongoDB and Redis are ignored on purpose: moving them is planned work with its own PR (see the development plan). The file explains each rule. Review and merge them like any other PR.
- **Pinned by hash:** CI actions are pinned to a commit SHA with the version in a comment, and base images to a digest. Dependabot keeps both current; do not change them by hand to a floating tag.
- **`security.yml`** runs `pnpm audit --prod` (high and above) and a Trivy scan of the built image (HIGH and CRITICAL with a fix available) on changes to dependencies or the Dockerfile, on pushes to `main` and every Monday. It is separate from `ci.yml` so a new advisory cannot block an unrelated PR. To reproduce the image scan locally: build the image, then `docker run --rm -v /var/run/docker.sock:/var/run/docker.sock aquasec/trivy:latest image --severity HIGH,CRITICAL --ignore-unfixed cross-repo-ai-review:scan`.
- **Not yet:** CodeQL code scanning. It is free on a public repository and a good first contribution (a workflow, with the maintainer's approval).

## Reporting security issues

**Do not open a public issue for a vulnerability.** Use GitHub's private vulnerability reporting (the **Report a vulnerability** button on the Security tab). The policy and what to include are in [`SECURITY.md`](SECURITY.md).

## Code of Conduct

Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md). Review requests go to the owners listed in [`.github/CODEOWNERS`](.github/CODEOWNERS). Who decides what is in [`GOVERNANCE.md`](GOVERNANCE.md), and where to ask for help is in [`SUPPORT.md`](SUPPORT.md).
