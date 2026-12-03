## Bottlenecks

The slowest and most fragile points are the model, popular shared components, and the gate itself in blocking mode. Each has a mitigation in the design.

| Bottleneck | When it bites | Mitigation |
| --- | --- | --- |
| Popular shared components | A change to a design-system component used by dozens of repos and hundreds of call sites; context, cost and time explode | A deterministic pre-filter keeps only usages that touch the changed part (e.g. call sites that pass the removed `onSort`); identical usage patterns are grouped and the model sees one example per pattern; the rest are reported as counts with a link to Who uses this |
| Model throughput | One local GPU, or vendor rate limits and slow start-up for an agent CLI; reviews queue at peak hours | Deterministic contract findings post first and need no model; the AI explanation and fixes follow as an update to the same comment; reviews outrank background rescans; concurrency and daily budget caps per provider |
| Waiting on brain updates | In a busy org some consumer brain is almost always updating, so reviews that wait for every consumer stay pending | Reviews read the last committed version (always complete) and wait only when the PR's own repo is behind; open PRs re-run when a consumer update changes their result (see Brain lock) |
| Scan storms | Mass merges (dependency-bot PRs across many repos) or an extractor upgrade | Only the latest commit per repo is scanned and intermediate commits are skipped; scan concurrency caps; staged extractor rollout |
| Large repos | Monorepos and long histories make each scan slow | A cached bare mirror per repo on an encrypted worker volume, fetched incrementally; partial clone and sparse checkout of changed paths. Trade-off: code at rest on that volume |
| MongoDB document size | A big monorepo's brain, or the reverse index of a component with thousands of usages, can pass MongoDB's 16 MB document limit | Header + entry documents for brain versions; reverse-index entries bucketed per consumer repo (see Data model) |
| GitHub API limits | Fetching usage snippets and posting many inline comments on large PRs | Usage snippets (a few lines of context) are stored in the brain, so reviews need no extra calls; inline comments capped per PR with the rest in the summary; back-off on secondary rate limits |
| The gate in blocking mode | If the hub or the model is down, the required check never completes and nobody can merge | Fail-open after a set time by default: the check posts neutral "not reviewed"; repos can choose fail-closed (see Merge gate) |
| People | Consumer teams get a notice on every provider PR; each fix needs two teams to coordinate | Notify only for high-confidence "breaks now", batched per PR or as a daily digest; ready-made fix snippets make coordination cheaper but cannot remove it |

### Load check (`pnpm load-check`, 23 November 2026)

`scripts/load-check.ts` builds an org from scratch and measures what a scan, the index and the worst pull request cost. It needs no network and no model: a design system of 40 components that `N` apps use from 30 pages of 8 components each, scanned by the real extractors, stored in a MongoDB replica set, indexed, and then a pull request that removes the `onSort` prop from the five most used components (the "popular shared components" row). One laptop, one process, Node 24.

| | 300 apps | 1000 apps |
| --- | --- | --- |
| Repos, call sites scanned | 301, 217,522 | 1,001, 725,057 |
| Scan and store every repo | 11 s | 37 s (25 ms a repo to store, the same for the first and the last) |
| Build the reverse index | 2.0 s | 6.9 s |
| Uses of the five changed components | 131,595 | not counted |
| Call sites the pull request hits | 15,720 (12%) | 52,397, in all 1,000 repos |
| Impact of the pull request | 0.7 s | 2.3 s |
| Findings, summary comment | 5, 3.5 thousand characters | 5, 3.5 thousand characters |
| Largest stored document | 14 KB (reverse index), 121 KB (brain batch) | the same |
| Heap of the process | 280 MB | 735 MB (the test holds every repo in memory) |

What it shows about the mitigations:

- **Popular shared components: holds.** The pre-filter keeps only the call sites that pass the removed prop (12% of the uses of the changed components). The findings are one per changed contract, however many call sites, and the comment stays 3.5 thousand characters against the 60 thousand it may use; the call sites are counted and listed up to the limit.
- **MongoDB document size: holds.** No document gets near 16 MB: the largest is 121 KB at a thousand repos, because the reverse index is bucketed per consumer repo and the brain is stored in batches.
- **Cost grows with the size of the org, not faster.** Storing a repo costs the same at the thousandth as at the first, and the index and the impact grow in step with the repos.

What it does not show, so it is still unmeasured: the model's throughput and the cost of grouping one example per pattern (it needs a model), many workers competing for the queue and the brain lock (it needs Redis), the GitHub API limits and the cached mirror of a large monorepo (they need GitHub), and the gate in blocking mode with a hub that is down (covered by the executor's tests, not by load). One earlier run of the 1000-app case took six minutes of wall time for 32 seconds of CPU and was not reproduced in three reruns of 37 seconds: the machine was waiting, not the code.

### Workers, queue and brain lock (`pnpm load-check:workers`, 26 November 2026)

`scripts/load-check-workers.ts` runs the real scan worker in several processes against a real Redis (a throwaway container) and a MongoDB replica set. It scans real git repos cloned over `file://` with the real extractors: one design system and apps that use it, each with a few commits. Every commit is asked for twice at once (a webhook and a poll), and `--kill` kills a worker a third of the way through and starts another. It then checks that each scan ran once and none is dead, that each commit is exactly one brain version, numbered 1 to n per repo, that no brain lock is left held, that the reverse index was built, and that the newest commit is the current version. One laptop, 8 repos of 5 commits (40 scans, 80 asks):

| Workers | Kill | Time | Scans a minute | Promises |
| --- | --- | --- | --- | --- |
| 1 | no | 4.6 s | 525 | all held |
| 2 | no | 3.1 s (once 63.5 s) | 782 (once 38) | all held |
| 4 | no | 3.1 s | 769 | all held |
| 3 | one killed after 18 scans | 723.6 s | 3.3 | all held |

The duplicates never ran twice, versions never skipped or doubled, and a killed worker's scan was picked up again. **Correctness holds. Two delays come from the brain lock's timing, not from contention:**

1. **A scan that meets a locked brain sleeps up to a minute, however soon the lock is let go.** It waits until the lock's lease ends or 60 seconds, whichever is sooner. A live holder's heartbeat keeps the lease about 10 minutes away, so the wait is the full 60 seconds even when the holder finishes a moment later. Two scans of one repo that meet (a burst of pushes, two workers) cost a minute: the 63.5 s run above.
2. **A worker that dies holding a brain lock blocks that repo's scans for the lease, 10 minutes** (`LOCK_TTL_MS`), although the heartbeat is every 30 seconds: the 723.6 s run above. The other repos go on.

**Fixed (26 November 2026, owner's approval):** the lease is four heartbeats (2 minutes), and a scan that meets a locked brain looks again after 2 s, 4 s, 8 s, then every 15 s, never later than the lease's end. Measured again: two workers 3.1 to 3.6 s in five runs (no minute-long outlier), and with a worker killed while it held a lock (`--files 300`, so the kill lands inside a scan) the run took 140 s instead of 724 s. A cap of 60 s on the wait still took 242 s: the scans queued behind a dead holder each slept most of a minute after its lease ended.

**Found by the same runs, not fixed yet: a scan can store an older commit over a newer one.** `saveVersion` treats a scan as a repeat only when its content equals the *latest* version's. When the scan of a commit that is already stored runs again after a newer one (the job of a killed worker that had stored but not recorded success), it is stored a second time and made current, so the brain goes back to the older commit. With `--kill` and longer scans it happened in each of three runs (a commit stored twice, and the current version not the newest commit in two or three repos). The same can happen without a crash when two scans of one repo finish out of push order. **Fixed (26 November 2026, push order, the owner's choice):** a scan asked for before the current version's is superseded and stores nothing, and a commit already stored with the same content is never stored again (Brain lock and versioning). `load-check:workers` now checks that the newest commit of each repo is current and counts the superseded scans.

### Model throughput (`pnpm load-check:model`, 26 November 2026)

`scripts/load-check-model.ts` asks a model what a review asks it, through the product's role runner and impact-analyser prompt: five uses of a changed component, 30 lines of code around each (about 2,500 tokens in), 6 calls at each level of calls in flight. A use is usable when the answer passed the schema and judged it. Ollama 0.x with `qwen2.5-coder:14b` (Q4_K_M) on an Apple M3 with 16 GB, its default settings:

| Calls at once | Usable | p50 | p95 | Tokens in/out per call | Output tokens a second | Reviews an hour (3 calls each) |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 6/6 | 63 s | 72 s | 2,497 / 254 | 4.1 | 19 |
| 2 | 6/6 | 153 s | 501 s | 2,487 / 248 | 1.9 | 9 |
| 4 | 4/6 | 289 s | 301 s | 1,667 / 171 | 2.2 | 15 |

**One call at a time is the fastest, and more at once makes it worse.** Ollama answers one request at a time by default (`OLLAMA_NUM_PARALLEL`), so the others wait in its queue, and the provider's timeout (120 s by default, per request) runs while they wait. At four at once a third of the answers were lost to it. A worker runs two reviews at once by default, so two reviews on one local model already wait on each other, and a third loses its model notes (the deterministic findings still ship). On this machine one model serves about 19 reviews an hour. A second run on the same laptop with the local Docker stack also running, and free memory down to about 11%, was slower but said the same: 110 s a call one at a time (10 reviews an hour), 193 s each two at once for only 17% more throughput, every answer usable (four at once was not run again, to keep the laptop usable).

**Fixed (26 November 2026, the owner's choice):** a provider's **Max concurrency** (default 1, the admin sets it) is now enforced across every worker through Redis: a call waits in the hub, where no timeout runs, and its timeout starts when it is sent. The [sizing guide](../guides/sizing-and-performance.md) says how to choose it for each setup.

### GitHub's rate limits (26 November 2026)

Counted against a fake GitHub that records every request (`test/review/executor-github.test.ts` keeps a review within its budget): a first review makes 13 REST calls, 4 of them content-creating (the check, its result, the summary, one batched review of inline comments), and a retry 10 with 2 (edits). Polling asked GitHub for every tracked branch head every 5 minutes, which for 1,000 repos is 12,000 calls an hour on one installation, at the ceiling of the primary limit (5,000 rising to 12,500). **Fixed:** the adapter asks with the last `ETag`, and GitHub answers an unmoved branch with a 304 that costs nothing. **What remains is GitHub's secondary limit on content** (80 a minute, 500 an hour, from GitHub's documentation): about 125 PR pushes an hour per installation. Over it a review is refused with "GitHub is limiting requests". **Since 26 November 2026** the job then waits exactly as long as GitHub says (`Retry-After`, else the reset of the rate limit; at most an hour per wait, plus up to 2 s of jitter) and spends no attempt; one that GitHub keeps limiting for six hours falls back to the normal retries. See the [sizing guide](../guides/sizing-and-performance.md#githubs-rate-limits).

### Large monorepos (`pnpm load-check:monorepo`, 26 November 2026)

`scripts/load-check-monorepo.ts` clones a public monorepo the way a scan worker does (shallow, at most 500 MB and two minutes) and scans it with the real extractors in the isolated thread with the production heap (2 GB), within the scan job's ten minutes. On the development laptop:

| Repo | Clone | Scan | Files (not fully read) | Packages | Contracts offered / used | Problems | Peak memory |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `babel/babel` | 9.4 s | 5.8 s | 29,956 (7,662) | 166 | 1,969 / 2,113 | 959 (was 10,474), all but 2 in test fixtures | 824 MB |
| `vercel/next.js` | 16.5 s | 22.5 s | 34,255 (25) | 41 | 651 / 6,204 | 38 | 2,208 MB |
| `microsoft/TypeScript` | 11.6 s | 10.8 s | 69,643 (31,336) | 5 | 2,502 / 899 | 4,061 (was 381,179) | 2,057 MB |

- **Every one fits** the clone limit and the scan job with room to spare: a shallow clone of the largest is well under 500 MB, and the slowest scan took 23 seconds.
- **Memory is the limit to watch.** Next.js needs more than 1 GB of scan heap (with 1 GB the scan stops with "needed more than 1024 MB", cleanly) and peaks near 2.2 GB for the whole process. The 2 GB default works for these repos. For larger ones raise `SCAN_EXTRACT_MEMORY_MB` (Settings, Scanning) to 3 or 4 GB.
- **Fixed: one problem per file with syntax errors.** The JavaScript pack recorded every syntax error of a file as its own problem, and the problems are stored with every brain version. TypeScript's test baselines (text files named `.js`) gave 381,179, up to 4,679 for one file. Now a file gives one, the first error and how many more, as the Python pack already did. That took TypeScript from 381,179 to 4,061 and Babel from 10,474 to 959, and made the scan faster.
- Test fixtures that are broken on purpose (Babel's parser tests) are read and reported like any file. They cost little, and their problems say "test fixture" by their paths.

