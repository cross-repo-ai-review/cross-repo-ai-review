# Settings

<!-- Generated from src/settings/registry.ts by `pnpm settings:docs`. Do not edit by hand. -->

An admin can change every setting below in the admin UI (Settings), and every one has a default, so a hub can run on the defaults or be changed to fit.

A setting has three layers, strongest first:

1. **Custom:** set by an admin in the UI. **Reset to default** removes it.
2. **Deployment:** the environment variable in the last column, kept so scripted installs and Compose files keep working.
3. **Default:** built in, in the Default column.

The **Applies** column says when a change takes effect: **At once** (within a few seconds, with no restart) or **After a restart** of the hub and the worker.

## Scanning

How the workers clone and read repos.

| Setting | Key | Default | Limits | Applies | Environment variable |
| --- | --- | --- | --- | --- | --- |
| Scans at Once per Worker | `scan.concurrency` | 2 | 1 to 32 | At once | `SCAN_CONCURRENCY` |
| Longest Scan | `scan.jobTimeoutMs` | 600,000 milliseconds | 1,000 to no limit | At once | `SCAN_JOB_TIMEOUT_MS` |
| Memory per Scan | `scan.extractMemoryMb` | 2,048 megabytes | 256 to no limit | At once | `SCAN_EXTRACT_MEMORY_MB` |

- **Scans at Once per Worker.** How many scans one worker process runs at the same time. More is faster for many repos and needs more memory.
- **Longest Scan.** The longest a single scan may run before it is stopped and tried again.
- **Memory per Scan.** The memory the process that reads a repo may use. A scan of a very large repo that runs out of it fails and is tried again.

## Reviews

How many pull request reviews run at once and how long they may take.

| Setting | Key | Default | Limits | Applies | Environment variable |
| --- | --- | --- | --- | --- | --- |
| Reviews at Once per Worker | `review.concurrency` | 2 | 1 to 32 | At once | `REVIEW_CONCURRENCY` |
| Reviews at Once per Repo | `review.concurrencyPerRepo` | 2 | 1 to 32 | At once | `REVIEW_CONCURRENCY_PER_REPO` |
| Wait for the Brain | `review.baseWaitMs` | 300,000 milliseconds | 0 to no limit | At once | `REVIEW_BASE_WAIT_MS` |
| Longest Review | `review.jobTimeoutMs` | 900,000 milliseconds | 1,000 to no limit | At once | `REVIEW_JOB_TIMEOUT_MS` |
| Read the Repos That Use a Change | `review.consumerReview` | on | on or off | At once | `REVIEW_CONSUMER_REVIEW` |
| Type-Check Uses at Risk | `review.typeChecks` | on | on or off | At once | `REVIEW_TYPE_CHECKS` |
| Repos Not Type-Checked | `review.typeCheckExclude` | empty (off) | repo ids | At once | `REVIEW_TYPE_CHECK_EXCLUDE` |
| Consumers Type-Checked per Review | `review.typeCheckMaxConsumers` | 10 | 1 to 100 | At once | `REVIEW_TYPE_CHECK_MAX_CONSUMERS` |
| Time for Type-Checks per Review | `review.typeCheckTotalMs` | 300,000 milliseconds | 1,000 to no limit | At once | `REVIEW_TYPE_CHECK_TOTAL_MS` |
| Recommended Prompt Notice | `review.recommendPrompts` | enabled | enabled or disabled | At once | `REVIEW_RECOMMEND_PROMPTS` |

- **Reviews at Once per Worker.** How many pull request reviews one worker process runs at the same time.
- **Reviews at Once per Repo.** How many reviews of one repo run at once across all workers. The rest of its reviews wait, so a burst of pull requests on one repo does not use every slot.
- **Wait for the Brain.** The longest a review waits for the repo's brain to reach the pull request's base commit before it goes ahead without it. 0 does not wait.
- **Longest Review.** The longest a single review may run before it is stopped and tried again.
- **Read the Repos That Use a Change.** Whether a review with a model also has it read the files of other repos that talk to the changed repo, with the diff, and report the lines it finds that break. Each repo marked local-only is read only by a local model. Its findings are at risk at most and never block. Off saves 3 to 4 model calls per review.
- **Type-Check Uses at Risk.** Whether a review type-checks the consumers it could only call at risk, with TypeScript, to confirm a break with the compiler. Nothing of a repo is installed, built or run. Off leaves those uses at risk.
- **Repos Not Type-Checked.** Repos whose code is never type-checked, as a consumer or as the provider of a pull request. Their uses at risk stay at risk.
- **Consumers Type-Checked per Review.** The most consumer packages one review type-checks. The uses of the others stay at risk, and the summary says so.
- **Time for Type-Checks per Review.** How long the type-checks of one review may take in all. What does not fit stays at risk.
- **Recommended Prompt Notice.** Whether the summary of a review says that a recommended review prompt is available in the hub, for a repo that has no review prompt and whose stack has one. The note is one line in the summary comment and no comment of its own. The Repos screen offers the prompt either way, and the hub never turns a prompt on by itself.

## Merge Gate

What a review does to a pull request by default. A repo can differ, in its repo file or with an admin override.

| Setting | Key | Default | Limits | Applies | Environment variable |
| --- | --- | --- | --- | --- | --- |
| Gate Mode | `gate.mode` | advisory | advisory or blocking | At once | `REVIEW_GATE_MODE` |
| Fail the Check On | `gate.failOn` | breaks_now, inrepo_high | breaks_now, breaks_on_upgrade, at_risk, inrepo_high | At once | `REVIEW_GATE_FAIL_ON` |
| Uses at Risk | `gate.atRisk` | warn | warn or fail | At once | `REVIEW_GATE_AT_RISK` |
| When the Brain Is Stale | `gate.staleBrain` | use_last_good | use_last_good or fail | At once | `REVIEW_GATE_STALE_BRAIN` |
| Wait for a Verdict | `gate.timeoutMinutes` | 15 minutes | 1 to 240 | At once | `REVIEW_GATE_TIMEOUT_MINUTES` |
| When No Verdict Arrives | `gate.onTimeout` | open | open or closed | At once | `REVIEW_GATE_ON_TIMEOUT` |
| Override Label | `gate.overrideLabel` | cross-repo-ack | short text | At once | `REVIEW_GATE_OVERRIDE_LABEL` |
| Inline Comments | `review.inlineComments` | enabled | enabled or disabled | At once | `REVIEW_INLINE_COMMENTS` |

- **Gate Mode.** Advisory reviews never fail the check. Blocking fails it for the findings listed below. A blocking check only stops a merge if the repo marks it as a required check in branch protection, which the hub cannot see.
- **Fail the Check On.** What fails the check in blocking mode: breaks_now (a consumer breaks on its next deploy), breaks_on_upgrade, at_risk, or inrepo_high (a high severity finding of the repo review prompt that the second check confirmed). Used in blocking mode.
- **Uses at Risk.** What a use the scan could not settle does to the check in blocking mode: warn leaves the check passing with a warning in the summary, fail fails it, as if at_risk were in the list above. Used in blocking mode.
- **When the Brain Is Stale.** When the brain of a repo is still behind the pull request base after the review waited for it: use the last good brain and say so, or fail the check (blocking mode only).
- **Wait for a Verdict.** How long a blocking review may wait for its verdict before its check is ended, as set by the setting below. This keeps an outage of the hub, the worker or a model from leaving a required check pending and stopping every merge. Only blocking repos are looked at.
- **When No Verdict Arrives.** What the check of a blocking review does when the wait above runs out: open ends it neutral, "not reviewed", so the merge is not stopped, closed ends it failure. If the review finishes later, its result replaces this one.
- **Override Label.** The pull request label that lets a blocked change through. Not read until the override label is built (blocking mode, step 4).
- **Inline Comments.** Whether a review places comments on the lines of the diff, as well as the summary comment, which is always posted and has no setting. Turn them off for a team that finds them daunting: no inline comment is created, and the ones already placed are kept up to date. At most 10 are placed per review, the most severe first.

## Hard Limits

What no repo can change, neither in its repo file nor with an override. Each is enforced where the code runs.

| Setting | Key | Default | Limits | Applies | Environment variable |
| --- | --- | --- | --- | --- | --- |
| Token Budget per Run | `limits.maxTokensPerRun` | 1,000,000 tokens | 0 to 100,000,000 | At once | `REVIEW_MAX_TOKENS_PER_RUN` |
| Allowed Models | `limits.allowedModels` | empty (off) | model names | At once | `REVIEW_ALLOWED_MODELS` |
| Blocked Paths | `limits.blockedPaths` | **/.env, **/.env.*, **/*.pem, **/*.key, **/*.p12, **/*.pfx, **/id_rsa*, **/id_ed25519*, **/.npmrc, **/credentials*.json, **/secrets/** | path patterns | At once | `REVIEW_BLOCKED_PATHS` |

- **Token Budget per Run.** The most tokens, input and output together, that all the model steps of one review may spend. Before each call the hub checks that it, and its one retry, still fit in what is left, and a call that would not fit is not made. The review then ships what it has and says the budget stopped it. 0 means no limit.
- **Allowed Models.** The models a provider may use. A provider whose model is not listed is never given code, whatever a repo asks for, and the review stays deterministic. Empty allows any model. Model names exactly as the provider is set up with them, for example claude-sonnet-5-5.
- **Blocked Paths.** Files whose content is never sent to a model, whatever a repo asks for: not as the code around a use, and not in the changes of a pull request a model reads. A pattern is matched against the whole path from the repo root. A star stands for any characters inside one name, two stars for any folders, and a pattern with no slash matches that name at any depth. Case does not matter. The default blocks the usual secret files.

## Change Detection

How the hub notices pushes whose webhook never arrived.

| Setting | Key | Default | Limits | Applies | Environment variable |
| --- | --- | --- | --- | --- | --- |
| Check Branches Every | `sync.pollIntervalMs` | 300,000 milliseconds | 0 (off) or 60,000 and more | At once | `POLL_INTERVAL_MS` |
| Branch Lookups at Once | `sync.pollConcurrency` | 4 | 1 to 16 | At once | `POLL_CONCURRENCY` |
| Nightly Check Schedule | `sync.reconcileCron` | 0 3 * * * | cron or empty | At once | `RECONCILE_CRON` |
| Rescan Every Repo Within | `sync.reconcileCycleDays` | 7 days | 1 to 60 | At once | `RECONCILE_CYCLE_DAYS` |

- **Check Branches Every.** How often tracked branches are compared with the brain, to catch pushes whose webhook never arrived. 0 turns it off, so only webhooks start scans.
- **Branch Lookups at Once.** How many branch lookups one check makes at the same time.
- **Nightly Check Schedule.** When the nightly reconciliation runs, as a five-field cron expression in UTC. Empty turns it off.
- **Rescan Every Repo Within.** Each night rescans a share of the repos, so every repo is fully rescanned within this many days.

## Retention

What is kept and for how long.

| Setting | Key | Default | Limits | Applies | Environment variable |
| --- | --- | --- | --- | --- | --- |
| Brain Versions Kept | `retention.brainVersions` | 20 | 2 to 10,000 | At once | `RETENTION_BRAIN_VERSIONS` |
| Finished Scans Kept | `retention.scanJobsDays` | 30 days | 1 to 3,650 | At once | `RETENTION_SCAN_JOBS_DAYS` |
| Failed Scans Kept | `retention.deadScanJobsDays` | 90 days | 1 to 3,650 | At once | `RETENTION_DEAD_SCAN_JOBS_DAYS` |
| Deleted Repos Kept | `retention.deletedRepoDays` | 15 days | 1 to 3,650 | At once | `RETENTION_DELETED_REPO_DAYS` |

- **Brain Versions Kept.** How many versions of each repo brain are kept. A version still in use is never removed.
- **Finished Scans Kept.** How long the record of a scan that succeeded is kept.
- **Failed Scans Kept.** How long the record of a scan that failed for good is kept.
- **Deleted Repos Kept.** How long a deleted repo can be restored. After this the nightly clean-up removes it, with its brain, scans and reviews.

## Sessions

How long a login lasts.

| Setting | Key | Default | Limits | Applies | Environment variable |
| --- | --- | --- | --- | --- | --- |
| Log Out After Idle | `session.idleMinutes` | 60 minutes | 1 to 1,440 | At once | `SESSION_IDLE_MINUTES` |
| Longest Login | `session.maxHours` | 8 hours | 1 to 168 | At once | `SESSION_MAX_HOURS` |

- **Log Out After Idle.** A login ends after this long without a request.
- **Longest Login.** A login ends after this long whatever the activity.

## Request Limits

How many requests one address may make.

| Setting | Key | Default | Limits | Applies | Environment variable |
| --- | --- | --- | --- | --- | --- |
| Request Limit Window | `rateLimit.windowMs` | 60,000 milliseconds | 1 to no limit | After a restart | `RATE_LIMIT_WINDOW_MS` |
| Requests per Window | `rateLimit.max` | 300 | 1 to no limit | At once | `RATE_LIMIT_MAX` |

- **Request Limit Window.** The length of the window in which requests from one address are counted.
- **Requests per Window.** How many requests one address may make in the window before it is refused.

## Git Hosts

Where repos may be cloned from.

| Setting | Key | Default | Limits | Applies | Environment variable |
| --- | --- | --- | --- | --- | --- |
| Allowed Git Hosts | `git.allowedHosts` | github.com | host names | After a restart | `ALLOWED_GIT_HOSTS` |
| GitHub API Address | `github.apiUrl` | https://api.github.com | https address | After a restart | `GITHUB_API_URL` |

- **Allowed Git Hosts.** The hosts repos may be cloned from. They are also the only hosts reachable on a private network, so add an internal host only if you mean it to be reached. Host names only, for example github.com.
- **GitHub API Address.** The address of GitHub's API: github.com's, or a GitHub Enterprise Server's (https://host/api/v3). Add that server's host to the allowed git hosts too.

## What only the deployment changes

These are needed before the hub can read its database, or would lock everyone out if wrong, so they stay in the environment. The Settings screen lists them read-only: `NODE_ENV`, `PORT`, `PUBLIC_URL`, `LOG_LEVEL`, `TRUST_PROXY`, `BODY_LIMIT`, `MONGODB_URI`, `REDIS_URL`, `SECRETS_ENCRYPTION_KEY` and `ADMIN_TOKEN`. The two keys and the two addresses with a login are never shown, only whether they are set (the addresses are shown without their login).
