# Roadmap

Cross-Repo AI Review is an **alpha** (`v0.1.0-alpha.1`). It runs end to end, its findings cite real code, and it has been measured on the ShopLab benchmark (see the [results](docs/architecture/benchmark-shoplab.md)). It is not yet accurate enough to trust without reading, and no pilot has been run on real repositories over real weeks. This page says what is next. Anything here is open to contribute: pick one, open an issue to say so, and read [CONTRIBUTING.md](CONTRIBUTING.md).

## What the alpha holds

- The brain: stack detection, extractors for JavaScript, TypeScript and Python (React, Vue, Angular, Svelte, web components, Module Federation, Node HTTP, FastAPI and Flask, OpenAPI, SQL and more), versioned immutable scans, and a reverse index for "who uses this?".
- Reviews on pull requests: one summary comment, optional inline comments, a check run, advisory by default and opt-in blocking mode that fails open.
- An optional model step: judging uncertain uses, a second look, fixes, an overview, the consumer review, and sandboxed type-checks of consumers.
- Slack and Microsoft Teams notices, the admin UI (its own repository), Docker Compose and a Helm chart.

## Next: accuracy (where the benchmark says the gaps are)

- **Verdict accuracy** is 42% on the hold-out. On the development set the picture is clear: of the 5 wrong verdicts out of 10, 4 are a *break* shown as *at risk*, because the consumer review's findings are capped at *at risk*. Testing whether checked findings may rise to *break* is the most promising change, measured on the development set first and on the hold-out once.
- **Site recall** is 64% with a strong model. Reading 16 files instead of 8 in the consumer review was tried on the development set: no change in recall or precision, and 56% more tokens. The limit is the model, not the files chosen.
- **Precision** is 77%: one reported place in four is not a real break.
- **Hard sites**, where no extractor models the use: more extractors for generated clients (OpenAPI), Helm and Kubernetes environment values, and deploy-output wiring.
- **Smaller models.** A 7B local model did no better than the scan alone. Measure other models (hosted and local) and report them in the benchmark page; a way to run the consumer review well on a small model would help every self-hosted install.

## Next: trust and operations

- **A pilot** on two or three real repositories, to measure the false-block rate of blocking mode over weeks. Use advisory mode until then.
- **Microsoft Teams notices** and **Microsoft 365 mail sign-in** have never been tried against real accounts. Slack and Google mail (refresh token) have.
- **Multi-node Kubernetes**, a three-node MongoDB and ingress behind a real controller are not tried.
- **GitHub Enterprise Server** may work through `GITHUB_API_URL`, but has not been tried.
- **A cost estimator**, calibrated with token counts from a pilot.

## Next: reach

- More languages (Go, Java, C#, Kotlin) as packs: see [authoring an extractor](docs/guides/authoring-an-extractor.md).
- More Git hosts (GitLab, Bitbucket, Azure DevOps) through the Git adapter.
- More model providers: see [authoring a provider](docs/guides/authoring-a-provider.md).
- **Generating a review prompt with a model** for a stack no reviewed block covers: a design and the lessons from a first attempt are in [Review agent](docs/architecture/review-agent.md#generation-by-a-model-an-idea-for-the-community).
- Merge-queue support (`merge_group` events), a public read-only brain API and an MCP server with the same visibility rules as Who Uses This.

## How the roadmap changes

Evidence leads. A change that is meant to raise recall or precision is judged by the [ShopLab benchmark](docs/architecture/benchmark-shoplab.md) or by a set you build and describe, not by the fixtures written for it. If you propose one, say how it will be measured.
