## Edge cases and known limits

The scan sees signatures and usages well; behaviour, versions in production and process timing are where it can miss. Each case below has a planned handling.

| Case | Handling |
| --- | --- |
| Behaviour change without a signature change (new default, different null handling, new error code) | Agent compares old and new implementation for changed contracts; flagged *at risk*, not *breaks* |
| Transitive consumers, re-exports, barrel files | Transitive index; extractors follow re-exports |
| Spread props, dynamic URLs, runtime-loaded remotes | LLM-assisted extraction, low confidence, warn instead of fail |
| Merged is not deployed; several versions live at once | Tracked branch is the user's choice per repo; Setup help text recommends the branch that matches production |
| Package consumers pinned to older versions | *Breaks on upgrade*, not *breaks now*; Module Federation consumers treated as live |
| Monorepos | Nodes at package level, not only repo level |
| Same component name in two repos, vendored copies, submodules | Contract ids include the provider repo; vendored copies treated as their own provider |
| Repo renamed, transferred, archived; default branch renamed | Hub tracks repo by GitHub id; branch-renamed event updates config |
| Two PRs each fine alone but breaking together | Re-run the check in the merge queue (`merge_group` event) against the latest brain |
| Coordinated breaking change across repos | Linked PRs: the override label can reference the consumer PR that fixes the call site |
| Fork PRs, force pushes, reverts, squash merges | Keyed by SHA; fork PRs run without secrets |
| Brain update during a review | Lock + immutable versions; the review reads the last committed version, pins it, and re-runs when the update lands |
| Extractor or schema upgrade | Staged rollout, quiet rebuild without notifications; PRs are diffed only against a brain built with the same extractor and parser versions, so an upgrade never shows as a breaking change |
| A legacy technology with no extractor (AngularJS 1.x, Python 2) | Detected and reported as unsupported in coverage; the repo is never shown as fully scanned |
| A framework major version newer than any dialect (React 20 before it is supported) | Read with the newest dialect, results marked `possible`, coverage shows "untested version" |
| A repo halfway through a framework migration (Svelte 4 and 5 syntax side by side) | The dialect is chosen per file from the syntax present, not only from the declared version |
| A pack or extractor throws, hangs or produces too much output | Contained by the core: recorded as a problem with its name and version, its budget stops it, and the other extractors still run |
| A consumer adds a new use of a contract while a PR that removes it is still open, so an earlier green result goes stale | Open PRs subscribe to the contracts they change; a brain update that adds a usage of one re-runs that PR's review |
| Provider and consumer track branches from different environments (provider on dev, consumer on main) | v1 warns in the summary that the graph mixes environments; later, environment profiles (dev, stage, prod) with one graph each |
| A breaking change released as a minor or patch version, so consumers on ^4.x auto-upgrade and break | Flagged as "breaking change without a major version bump" when the repo uses semantic-versioning tooling (changesets, semantic-release) or changes its version field |
| Module Federation shared dependency settings (shared singletons and required versions) | Treated as a contract; host and remote version ranges are compared |
| Clients generated at build time and not committed (e.g. from an OpenAPI spec) | Extractor reads the spec and generator config and maps generated methods to endpoints |
| Consumer repos the hub cannot read | Summary shows coverage, e.g. "checked 37 of 41 consumer repos; 4 not accessible", so a clean result is never mistaken for full coverage |
| PRs that target a non-tracked branch | A PR stacked on another open PR we review is compared with its base commit (scanned on demand) and says "stacked on #N"; a PR onto any other non-tracked branch is not reviewed. A push to the parent branch does not send the child back (no event); it is reviewed again on its next push or when it is retargeted |
| First scan still running | Reviews run advisory-only with a "brain incomplete: N of M repos scanned" banner |
| Override label added by someone who is not a code owner | Hub checks the label author's permission through the GitHub API before honouring it |
| Agent CLI provider: the delegated agent has its own shell and file tools | Runs in an isolated container with only the PR checkout and a context file; no GitHub write token; CLI permission deny-list; JSON output required and validated |
| Agent CLI provider: runs are billed to the company's AI plan, and a burst of PRs can use up a team's quota | Daily caps per provider; deterministic findings still post when a cap is reached |
| Switching provider, model or CLI version changes the findings | Provider, model and CLI version recorded on every finding; analytics can filter by them; CLI versions pinned in the worker image |
| A language, framework or library with no extractor yet | Detected and listed under `unsupported` in the stack profile; the Scans screen and the PR coverage line show it |
| Config written as code (a function, env lookups, `mode` branches) | Evaluated statically, once per mode, without running it; whatever cannot be resolved is marked `possible` |
| Federation name differs from the repo name (a catalog repo whose federation `name` is `remote`) | The linker matches on the federation `name` read from the config, never on the repo name |
| Third-party APIs and repos the hub does not track | Kept as *external* consumes and counted in coverage, not matched and not dropped |
| A repo has no review prompt, or the prompt cannot be read | The repo review step is skipped and the cross-repo check runs as usual. The summary says "Repo review: skipped" and the run stores `repoReview: skipped` (none set) or `unreadable` (error, empty or too large), which also shows as a warning in Setup. "No in-repo findings" is never confused with "not run" |
| An external review prompt changes without a PR | Every review records the prompt's content hash, so a result can be traced to the exact text used. Setup recommends a URL pinned to a commit. A file in the repo is always read from the tracked branch, never from the PR head, so a PR cannot rewrite its own reviewer's instructions |
| Contracts the scan cannot see: CSS class names, design tokens, test ids used by other repos' end-to-end tests, CI variables kept in GitHub settings | Known limits; extractor plugins can add them later |
