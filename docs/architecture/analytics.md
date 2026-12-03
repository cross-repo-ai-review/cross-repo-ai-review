## Analytics

An analytics report shows everything the agent has caught and reported since it was switched on, built only from the agent's own data. No Jira, incident tool or external CI integration; those are listed as extension points for contributors.

### What it counts

Every finding the agent posted, classified on three axes. All three come from data the agent already records.

| Axis | Values | How it is decided |
| --- | --- | --- |
| Confidence | **Proven**, **High**, **Possible** | Proven: the sandboxed type-check or build of the consumer failed. High: verified finding with direct usage evidence. Possible: low confidence or dynamic usage |
| Outcome | **Fixed before merge**, **Overridden**, **Dismissed**, **Merged unresolved** | From later pushes on the same PR: the finding's fingerprint disappeared (fixed), override label added, marked not useful, or the PR merged with it still open |
| Stage it would hit (estimated) | **Consumer build / CI**, **Deploy or migration**, **Runtime / production** | From the contract kind: package or type change hits consumer build on upgrade; DB migration or config change hits deploy; Module Federation remote, HTTP or event contract hits runtime |

### How an outcome is kept (built, API 0.46.0)

A finding is stored once per run, so one problem on a PR can have a record per push. Each problem is counted **once**: the newest record carries the outcome, and an older record that a newer push still has is marked `superseded`.

| Outcome | Set when |
| --- | --- |
| `open` | The finding is stored. It stays while the PR is open |
| `fixed` | A later push's review has finished and no longer has the finding's fingerprint. The record of the last push that had it is `fixed` |
| `superseded` | A later push's review still has the same fingerprint. The newer record carries it on |
| `overridden` | The override label was accepted for this head, in a blocking repo where it let a blocked check through. Removing the label puts it back to `open` |
| `merged_unresolved` | The PR was merged while the finding was `open` |
| `closed_unmerged` | The PR was closed without merging while the finding was `open`. Not one of the four in the table above: a PR can end that way and the four do not say so |
| `dismissed` | Reserved. There is no "not useful" action yet, so nothing sets it (decision of 19 November 2026) |

`fixed`, `overridden` and `superseded` are not changed by a merge or a close. A review of an old head that finishes late cannot settle a newer one, because only records saved before the run was claimed are settled. A finding stored before outcomes were kept has none, and counts as an outcome nobody recorded.

**Confidence** is `high` when the review verified the finding and it names at least one use found in code, and `possible` otherwise. `proven` is never set until the sandboxed type-check (a later M5 item) exists.

**Stage** is from the contract kind: *consumer build* for a component, function, class, type, value or package. *Deploy* for a db table or column, env var, config key or deploy output. *Runtime* for a federation module, micro-frontend app, HTTP endpoint, API operation, event or browser state. A finding about no contract (a code problem) has none.

The stage is always labelled *estimated*: the agent reports where a break would surface, not proof that it would have reached production.

### Report panels

| Panel | Shows |
| --- | --- |
| Since inception | Total cross-repo issues caught, split by confidence, and how many were fixed before merge |
| By estimated stage | Caught issues per stage (consumer build, deploy, production), stacked by confidence |
| Trend | Issues caught per week since go-live, with advisory and blocking periods marked |
| Would have blocked | In advisory repos: PRs that blocking mode would have stopped, and how many of those were then fixed by the developer |
| By repo and team | Issues caused (as provider) and issues prevented in (as consumer), per repo and owning team |
| Contract hotspots | Contracts with the most breaking changes and the most consumers affected |
| Agent quality | Dismissed or overridden ÷ posted, per repo and per finding category |
| Fix suggestions | How often the suggested snippet was applied (finding disappeared after a push touching the suggested lines) |

Filters: date range, repo, team, contract kind, confidence, mode (advisory or blocking). Export to CSV.

### Data and retention

- **Brain versions** are insert-only, so they are pruned (`src/brain/retention.ts`, nightly, or `pnpm prune`; `pnpm prune --dry-run` says what would go first). Each repo keeps its newest `RETENTION_BRAIN_VERSIONS` versions (default 20, at least 2), and a version is never removed while something reads it: the current version, any version the reverse index was built from (its state or any bucket), and, any version a stored review run names (`review_runs.brainVersions`; a finding is covered through its `runId`). A removed version's header goes first (the commit point, so a reader sees it as gone, never half there), then its batches. Batches with no header (a writer still busy) are left alone.
- **Scan records** (`scan_jobs`): succeeded ones are removed after `RETENTION_SCAN_JOBS_DAYS` (default 30), dead ones after `RETENTION_DEAD_SCAN_JOBS_DAYS` (default 90, longer because someone has to see them). Queued and running ones are never removed.
- **Deleted repos** are removed in two steps. An admin's delete only sets `deletedAt` on the repo: it leaves every list and answer at once (the brain headers, the reverse index, scans, reviews, change detection and webhooks), its open reviews stop, and its id cannot be registered again. It can be restored for `retention.deletedRepoDays` (default 15, `RETENTION_DELETED_REPO_DAYS`). After that, or at once when an admin asks, the repo is purged: its brain with every version, scan records, review runs and findings are removed, and the repo last, so a purge that stops half way can be run again. A repo with a running scan is left for the next night. The audit log keeps the record.
- **Never pruned:** the audit log, and findings with their outcome: kept for the life of the installation (analytics needs only the finding records).
- A nightly job rolls findings into `analytics_daily` so the report stays fast as history grows (built, API 0.47.0). One row is a day (UTC) and what a finding is counted by: the repo it was caught in, the provider repo, the category, the contract kind, confidence, estimated stage and outcome, with a `count`. It runs as a step of the nightly sweep, after the clean-up, so it uses the same schedule (`SYNC_RECONCILE_CRON`) and a failure is logged and never stops the rescans. Each run recomputes only the days that have a finding created (`createdAt`) or changed (`outcomeAt`) since the last run, replacing a day's rows in one transaction, so repeating a run or running it twice gives the same rows. The first run builds the whole history. A record a newer push carries on (`superseded`) is not counted, so a problem counts once, on the day of the newest record that has it. A finding stored before outcomes were kept rolls up as `unrecorded`, and a finding about no contract has kind and stage `none`. **Team is not a dimension yet**: the hub has no team anywhere (the repo file's `owners` key is accepted and never stored), so it is added when there is somewhere to set it (decision of 19 November 2026).
- Visibility: every signed-in role reads the report, over every repo that is not deleted, like the other lists. The hub has no per-repo access (that line of the first design belonged to single sign-on, which the move to local accounts removed), so there is no org-totals-only view for a repo a person cannot read.

### Not in scope: external integrations

The report does not pull from Jira, incident tools, or consumer CI to confirm real-world breaks or count misses. The project README lists these as extension points open to contribution:

- Incident and ticket tools (Jira, PagerDuty, Opsgenie): match production incidents to caught or missed issues.
- Consumer CI results: confirm a break after an overridden merge, and count breaks the agent missed.
- Delivery metrics: feed caught issues into change failure rate dashboards.

The analytics API exposes the finding records with a stable schema, so these can be built as plugins without changing the core.

### The analytics API (built, API 0.47.0)

`GET /api/v1/analytics`, any signed-in role. Filters: `from` and `to` (a day, UTC, inclusive), `repo`, `kind`, `confidence`, `stage`, `outcome` (`none` and `unrecorded` for the findings that have no such value). It answers from `analytics_daily` only, with `dataAsOf` (when the rollup last ran): the total caught and its split by confidence and by outcome, by estimated stage with the confidence in each, per week from Monday, per repo (caught in, and as provider) and the agent's quality (overridden or dismissed over posted, per repo and per category). A deleted repo leaves the answer.

Not built yet: the *Contract hotspots*, *Would have blocked* and *Fix suggestions* panels, the advisory or blocking filter, the team filter and the CSV export. Each needs more than the rollup (a per-contract count, the run's `wouldBlock`, the suggested lines, a place for teams), so they are the next analytics items.
