# Sizing and performance

What a Cross-Repo AI Review hub needs, what it does with it, and how to set it up for your size. The numbers come from the load checks in this repo (see [Bottlenecks](../architecture/bottlenecks.md)) run on one development laptop. Where a setup was not measured, this guide says so and tells you how to measure your own.

## What takes the time

| Work | When | What it costs | Waits for |
| --- | --- | --- | --- |
| **Scans** (clone, extract, store a brain version) | A push to a tracked branch | CPU and up to `SCAN_EXTRACT_MEMORY_MB` (2 GB) per scan, `SCAN_CONCURRENCY` (2) at once per worker | The repo's brain lock: one scan per repo at a time |
| **Deterministic review** (diff, impact, findings) | Every PR push | Seconds, mostly the clone and scan of the PR head | Nothing |
| **Type-checks** of uses at risk | A PR with uses at risk of typed contracts | A clone per consumer, up to 60 s and 1 GB per check, 5 minutes per review in all | Nothing |
| **Model calls** (impact notes, the second look, fixes, summary) | A PR the scan could not settle alone | The model's time: **tens of seconds to minutes a call** on local hardware | The provider: each one answers at most its **Max concurrency** calls at once |

The deterministic findings never wait for a model: they are posted first, and the model's notes follow. So a slow model makes notes late, not reviews.

## What was measured (one laptop, everything on it)

An Apple M3 laptop with 16 GB, running the hub, the worker, MongoDB, Redis and Ollama together:

- **Scans and the brain lock** (`pnpm load-check:workers`): 40 scans of 8 small repos in about 3 s with 2 to 4 workers. A worker that dies holding a repo's lock delays that repo about 2 minutes (the lock's lease).
- **A design system used by 1,000 apps** (`pnpm load-check`): the worst pull request (five popular components changed) is graded against 725,000 call sites within the limits in Bottlenecks.
- **A local model** (`pnpm load-check:model`, Ollama, `qwen2.5-coder:14b`, Q4_K_M, about 9 GB):

| Calls at once | Time a call | Answers usable | Reviews an hour (3 calls each) |
| --- | --- | --- | --- |
| 1 | 63 s (quiet laptop) to 110 s (laptop busy with the rest of the stack) | 6/6 | 10 to 19 |
| 2 | 153 to 193 s | 6/6 | 9 to 12 |
| 4 | 289 s, and 2 of 6 answers lost to the 120 s timeout before **Max concurrency** was enforced | 4/6 | about 15 |

**On one machine, the model is the limit.** Asking it more at once does not make it faster, and the laptop runs out of memory. That is why a provider's **Max concurrency** defaults to 1: extra calls wait in the hub, where no timeout runs, and each call's timeout starts only when it is actually sent.

## Choosing a setup

| Setup | Who it suits | Model | Max concurrency | `REVIEW_CONCURRENCY` | What to expect |
| --- | --- | --- | --- | --- | --- |
| **One machine** (a laptop or a small VM runs everything) | A trial, one team | A small local model (7B to 14B, quantised) | **1** | 1 to 2 | About 10 to 20 reviews an hour that ask the model three times. Measured above. |
| **Hub and a GPU server** (Ollama or vLLM on its own machine) | A department, tens of repos | 14B to 32B on a 24 GB+ GPU | Equal to what the server runs in parallel (`OLLAMA_NUM_PARALLEL`, vLLM's batch) | 2 to 4 per worker | **Not measured.** Several times the laptop's rate. Measure it (below). |
| **External API** (Anthropic, with the admin's consent to send code out) | A large org, or no GPU | A hosted model | Within the vendor's rate limit, typically 4 to 8 | 4+ per worker, more workers | **Not measured** (no key in the development budget). Limited by the vendor's rate limits and your budget caps. |

Whatever the setup:

- **Max concurrency** (on each provider, in Model Providers) is the most calls the hub sends that provider at once, across every worker. Set it to what the model server really runs in parallel. A higher number only moves the wait into the server's queue, where the provider's timeout runs and answers get lost.
- **Timeout** (on each provider) must cover one call at that concurrency. Take the p95 from `pnpm load-check:model` and add a margin. Time spent waiting for a slot does not count.
- **Workers and review slots** scale the deterministic part and the type-checks. Model calls are queued per provider whatever the number of reviews, so add review slots only when the model keeps up.
- **Memory** on a machine that runs the model: the model's size, plus its context per parallel request, plus 2 GB per scan and 1 GB per type-check at once, plus MongoDB and Redis. When free memory drops below about 15%, everything slows down, including the model.
- **A local-only repo** can only use a local provider, so its model notes wait for the local model whatever the external capacity is.

## Large monorepos

Measured with `pnpm load-check:monorepo` (production limits, one laptop): Babel (166 packages, 30,000 files) cloned in 9 s and scanned in 6 s within 824 MB. Next.js (34,000 files) took 17 s and 23 s and peaked at 2.2 GB. TypeScript (70,000 files) took 12 s and 11 s, at 2.1 GB. All fit the 500 MB shallow clone and the ten-minute scan job. Memory is what to watch: for a monorepo larger than Next.js, raise **Scan heap** (`SCAN_EXTRACT_MEMORY_MB`, Settings, Scanning) to 3 or 4 GB, and count it per scan at once (`SCAN_CONCURRENCY`) on the worker's machine. A scan that needs more stops cleanly with "Scanning the repo needed more than … MB" and is retried.

## GitHub's rate limits

The hub talks to GitHub as a GitHub App, one installation per org. Cloning goes over git and does not count against the REST API's limits. What counts (measured against a fake GitHub that records every request, in the review executor's tests, which fail if a review makes more):

| Work | REST calls | Of which create content |
| --- | --- | --- |
| A review, first time on a push | 13 (plus 2 token requests, cached for an hour) | 4: the check, its result, the summary comment, the inline comments (one batch, whatever their number) |
| The same review again (a retry) | 10 (plus tokens) | 2: it edits, it creates nothing |
| Polling one tracked branch (every 5 minutes, `POLL_INTERVAL_MS`) | 1, and **free when the branch has not moved** (the hub asks with the last `ETag` and GitHub answers 304, which does not count) | 0 |
| A scan | About 1 (the repo file); the clone is git | 0 |

What GitHub allows an installation:

- **Primary limit:** 5,000 requests an hour, rising with the org's repos and users to at most 12,500 (15,000 on Enterprise Cloud). Reviews use about 13 each, so this is reached only at several hundred PR pushes an hour. Before the `ETag` change, polling 1,000 tracked repos every 5 minutes cost 12,000 an hour on its own. Now it costs only the branches that moved.
- **Secondary limits on content:** GitHub documents at most 80 content-creating requests a minute and 500 an hour. At 4 per review that is **about 125 PR pushes an hour** and 20 a minute. This is the ceiling a large org meets first. Over it, GitHub refuses with a 403 or 429 and says when to try again, and the review (or scan) waits exactly that long without spending a retry, then goes on. Not measured against real GitHub: the numbers are GitHub's documentation and the counted calls above.
- **Several orgs** each have their own installation and their own limits.

If you expect more than about 100 PR pushes an hour in one org, raise the poll interval (webhooks are the main trigger, polling only catches lost ones), and watch for "GitHub is limiting requests" on the Reviews screen.

## Measuring your own setup

Run these from a checkout of the backend repo with Node 24 (`pnpm install`), against the same model server the hub uses:

```sh
# How fast your model answers what a review asks, one call at a time and two at once.
pnpm load-check:model --provider ollama --model <your model> --concurrency 1,2 --calls 6
# Several workers, the queue and the brain lock (needs Docker for a throwaway Redis, and git).
pnpm load-check:workers --workers 4 --repos 8 --commits 5
# A large org with a popular shared component (no network, no model).
pnpm load-check --consumers 1000
# One of your own monorepos (or any public one), with the production limits.
pnpm load-check:monorepo --url https://github.com/<org>/<repo>
```

`load-check:model` prints the time per call (p50, p95), the share of usable answers, tokens in and out, and reviews an hour. Each level is printed as it ends. Pick the **Max concurrency** with the best reviews an hour whose p95 is well under the provider's timeout, and set the timeout from that p95. It sends no repo code: the uses it asks about are made up.
