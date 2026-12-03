## Configuration

Two layers: a platform default owned by the platform team (stored in the hub, edited in the UI), and an optional per-repo file owned by each repo team that overrides it. The effective config is the default merged with the repo file; the summary comment shows which values came from where.

### Precedence

1. Hub hard limits (platform team): max budget per run, allowed models, blocked paths. A repo cannot override these: they are settings of the platform (group Hard Limits, edited in the UI like the others) that the repo file and the admin's override for a repo have no key for. Each is enforced at the one place that acts: the consent gate for models, the places that read code for a model for paths, and the review run for the budget.
2. Repo file `.cross-repo-ai-review.yml` on the tracked branch. Read with the read-only token; the repo team edits it with normal PRs. The review prompt is not in this file; it is set per repo in Setup.
3. Platform default config.

### Review prompt (optional)

A review prompt makes the agent also review a PR against that team's own standards (static, security, unit test and integration concerns). It is optional, and most repos will not have one.

- **Setup asks.** When an admin adds a repo, Setup asks "Does this repo have a review prompt?" If yes, it asks for the prompt's URL. If no, nothing is stored and Setup shows a short hint that a prompt can be added later. The answer can be changed at any time. The URL is stored as `repos.reviewPromptUrl`, and is absent when the answer is no.
- **The URL** is either a file in the repo itself (for example `https://github.com/acme/payroll/blob/main/.github/review-prompt.md`) or any external `https` URL, such as a shared best-practices prompt.
- **A file in the repo** is recognised by matching the registered repo. Its path is read from the repo's **tracked branch** through the Git API with the read-only token, whichever branch the URL names, and never from the PR's head. Otherwise a PR could rewrite the instructions of its own reviewer.
- **An external URL** is fetched by the hub over `https` only, with a size limit, a time limit and no access to internal addresses (the same protection as [Cloning](building-and-refreshing-the-brain.md#cloning)). The fetcher (`src/git/fetch-text.ts`) takes at most 64 KiB in 10 s in total (redirects included), only on port 443, follows at most 3 redirects and checks each one again as a new URL, resolves the name once and connects only to the addresses it checked (so the name cannot change to an internal address in between), refuses compressed data, a web page and anything that is not clean UTF-8 text, and never puts the path or query (which may hold a token) in an error. It can change without a PR, so every review records the prompt's content hash (`reviewPromptHash`), and Setup's help text recommends a URL pinned to a commit.
- **Loading** (`src/review/prompt-loader.ts`) happens at the start of each review. A `blob` or `raw` URL of the registered repo itself (same host, owner and name; the part after the branch is the path, and `..` is refused) is read from the head of the tracked branch; if the tracked branch is the first thing after `blob/` it is taken off (so branch names with slashes work), otherwise the first segment is skipped as the branch the URL names. Text over 64 KiB (counted in bytes), empty or containing NUL is unreadable. The result is stored on the run as `repoReview` (`skipped`, `loaded`, `unreadable`), `reviewPromptHash` and, for unreadable, `repoReviewNote`.
- **What a prompt can do.** It adds review criteria. It cannot change the findings schema, switch off the cross-repo check, or override the hub's limits. It is the one piece of repo text the agent treats as instructions, because an admin chose it explicitly; the rest of a scanned repo stays untrusted input.
- **When there is none,** the repo review step and the repo reviewer role are skipped and the cross-repo check runs as usual. The summary comment says "Repo review: skipped, no review prompt set", and the review run stores `repoReview: skipped` with the reason, so "no in-repo findings" is never confused with "not run".
- **When it cannot be read** (an error, an empty file, or over the size limit), the step is skipped and the review fails open. This is not silent: it is shown as a warning in Setup and in the summary, and recorded as `repoReview: unreadable`.

### Recommended review prompt

Most repos have no review prompt, so the repo review is skipped. The Repos screen offers a recommended one, built when it is asked for from the repo's detected stack ([design rationale](design-rationale.md#recommended-review-prompts)). It never writes to the repo and never switches a prompt on by itself.

- **Built from blocks.** The hub ships reviewed criteria blocks, each for one concern of one technology, with the stack signals it applies to, its review category (static, security, unit test, integration), a version and its sources. The blocks that match the stack are grouped under the four categories and cut to a length limit; the first line of the result is a marker naming the blocks and versions. Nothing is fetched from the web and no model is used. A repo with several packages gets one prompt for all its stacks, under the same limit.
- **Not generated.** A stack no block covers gets no recommended prompt. Drafting one with a model is an idea left for the community, with a design in [Generation by a model](review-agent.md#generation-by-a-model-an-idea-for-the-community).
- **Reading it (API 0.49.0).** `recommendedPrompt` on each repo says whether one is offered, and `GET /repos/{repoId}/recommended-review-prompt` returns the state (`available`, `already-set`, `nothing-matched`, `not-scanned`) and, when available, the text, an id (a hash of the text), its size, the blocks with their sources, what was left out, the suggested path and, for GitHub, the address the loader will read it at. Any signed-in role may read it, and it reads only what the last scan stored.
- **Checking it (API 0.50.0).** `POST /repos/{repoId}/review-prompt/check` (admin only, with the CSRF token like any change) takes `{ url }` and reads it with the same loader a review uses, so it answers what a review would find: a file of the repo from the tracked branch (never a pull request), another `https` address through the safe fetcher. It returns `readable` with the size, the hash, what the first line says the text was built from and whether it is exactly the recommended text, or `unreadable` with the reason. It saves nothing, and the audit log keeps the address without its query, never the text.
- **Adopting it.** The admin reads the prompt in a modal, adds it to the repo at `.github/review-prompt.md` in a pull request, the developers edit it there, and after it is merged into the tracked branch the admin pastes its URL. The hub checks that it can be read (with the same loader a review uses) and saves it as the repo's `reviewPromptUrl`. A prompt is read from the tracked branch only, so it is not used until it is merged.
- **Setting.** `review.recommendPrompts` (`enabled` by default, Reset like any platform setting, applies at once) controls the note in the review summary: when it is `enabled`, the "Repo review: skipped" line of a repo with no review prompt adds "A recommended review prompt is available in the hub, on the Repos screen", and only when the hub can build one for the repo. It is one line of the summary comment and never a comment of its own. It does not hide the Repos screen's offer: the badge and the modal stay, because an admin who opens the screen asked to see them.

### Reading the repo file

`parseRepoConfig` (`src/config/repo-file.ts`) reads the file's text and returns the validated settings, a `hash` of them (the repo's `configHash`; comments and key order do not change it), or the errors. The text is untrusted: it is parsed as plain data and never evaluated, limited to 64 KB and 50 aliases, repeated keys are errors, paths must stay inside the repo, the tracked branch must be a plain branch name, and messages name the field and never repeat the file's values. A file with errors is not used: the platform default applies and the errors are shown in Setup. Keys this hub does not know are warnings, so a repo written for a newer hub keeps working on an older one. The scan reads the file of the scanned commit too and hands each extractor its block under `extractors.<name>` (`options` in the extractor's context), which the extractor validates again. The hub reads it through the host's `readFile` at the head of the tracked branch after each scan, keeps the result and its errors in `repo_configs`, and never fails a scan because of it: a host that cannot be reached leaves what was read before. `GET /api/v1/repos/{repoId}/config` returns the effective value of every review setting with its source, and `PATCH` sets or removes the admin's override for the repo.

### Example repo file

```yaml
version: 1
trackedBranch: main            # branch the brain follows
languages: [typescript, python]  # optional; auto-detected if omitted
extractors:                    # optional; detected extractors run with these hints
  module-federation: { config: webpack.config.js }
  openapi: { specs: [api/openapi.yaml] }
  asyncapi:                    # attach event schemas no AsyncAPI document points at (family:name)
    schemas: [{ path: schemas/order.avsc, event: "kafka:orders" }]
  db-schema: { path: migrations/, dialect: postgres }
  svelte: { enabled: false }   # turn off a detected extractor
identity:                      # optional; how other repos reach this one (see Linking). Kept on each brain version
  urls: [https://payroll.internal.example.com]
  envVars: [PAYROLL_BASE_URL]
expose:
  include: [src/components/**, src/api/**]
  exclude: [src/**/__tests__/**]
gate:
  mode: advisory               # advisory (default) or blocking
  failOn: [breaks_now, inrepo_high]   # used only in blocking mode
  atRisk: warn
  staleBrain: use_last_good    # or fail
  overrideLabel: cross-repo-ack
comments:
  inline: enabled              # or disabled: no inline comments, the summary is always posted
owners: "@org/payroll-team"
```

### Effective config of a repo

[design rationale](design-rationale.md#settings-in-the-ui-with-defaults) sets the order: hub hard limits (listed in the same answer, read-only, with the source `hard-limit`, because no repo key exists for them), then the admin's override for the repo (set on its Repo config screen), then the repo file, then the platform value (custom, deployment or default). One resolver returns, for a repo, every review setting with its value and its **source** (Hard limit, Repo override, Repo file, Custom, Deployment or Default); the summary comment and the Repo config screen both read it. The repo file is read from the tracked branch's head and never from the PR, so a PR cannot change the rules it is judged by. A file with errors is not used and its errors are kept for the screen. The admin's override is validated against the same registry as the platform settings and every change is audited. The review settings are `gate.mode`, `gate.failOn`, `gate.atRisk`, `gate.staleBrain`, `gate.overrideLabel` and `review.inlineComments` (`enabled` by default, `disabled` for no inline comments on the diff; the one summary comment is always posted and has no setting, [design rationale](design-rationale.md#one-comment-per-review); the repo file spells it `comments.inline`); the hard limits (budget per run, allowed models, blocked paths) come in the last step of the decision.

### Hub-level settings (UI)

Every setting below is changed in the UI and has a default; see [design rationale](design-rationale.md#settings-in-the-ui-with-defaults) for how a value is chosen (custom, deployment or default) and what stays in the environment.

- Git connection: GitHub App or read-only token, org, repo list, tracked branch per repo.
- Model providers and role mapping (see Model providers); keys stored encrypted, never returned to the browser.
- Polling interval, scan concurrency, lock timeout, version retention.
- Cost estimator inputs: repos, PRs per day, average diff size, model and hardware (see Scale and cost).
- Slack and Teams: set **per repo**, on the repo in the hub (a webhook address, stored encrypted), not in the environment and not in the repo file (a `notify.channel` in the file is ignored with a warning). See [design rationale](design-rationale.md#notice-channels-per-repo).
