## Scale, reliability and cost

Everything is a queued, idempotent job, so the system scales by adding workers. With a local model, cost is mostly GPU time; with a provider API, it is tokens. The estimator handles both.

### Scaling

- Separate queues for scan, review and notify jobs; worker pools scale on queue depth.
- Per-repo limit of one brain update at a time (the lock) and one review run per PR.
- Scan concurrency and model concurrency are capped so a burst of merges does not starve PR reviews; reviews and scans have queues and concurrency of their own, so a rescan never takes a review's slot. Each repo is also held to `REVIEW_CONCURRENCY_PER_REPO` running reviews across all workers (default 2), so a burst of PRs on one repo does not use every review slot (see [PR review flow](pr-review-flow-end-to-end.md#several-prs-at-once)).
- Usage snippets are fetched through the Git API instead of cloning consumer repos.

### Reliability

- Idempotency keys: `(repoId, sha, type)` for scans, `(repo, pr, headSha)` for reviews.
- Retries with backoff and jitter; after 3 attempts a scan is marked `dead` in `scan_jobs`, with the reason, and its failed job is kept in the queue for 7 days so an admin can retry it (see [Scan queue and workers](building-and-refreshing-the-brain.md#scan-queue-and-workers)).
- Lock expiry plus heartbeat recovers from crashed scan workers.
- If the model is down, deterministic contract diffs still run and post a reduced report, marked as such.

### Cost estimator

Repos and PRs per day are inputs in the UI, so the estimate follows the model and hardware chosen.

```math
\text{GPU hours per month} = \frac{\text{PRs per day} \times \text{tokens per review} \times 22}{\text{tokens per second per GPU} \times 3600} + \text{scan hours}
```

For a provider API, with prices per token from the provider's settings:

```math
\text{API cost per month} = \text{PRs per day} \times 22 \times \left( \text{input tokens} \times p_{in} + \text{output tokens} \times p_{out} \right) + \text{scan tokens cost}
```

- *Tokens per review* is measured in the pilot (it depends on diff size and number of consumers); the estimator starts with a configurable default.
- *Tokens per second per GPU* comes from a benchmark of the chosen model on the chosen GPU.
- Monthly cost = GPU hours × hourly GPU price + fixed costs (MongoDB, workers, storage). For always-on serving, the floor is the reserved GPU count × hours in the month.

Cost levers: skip docs-only and test-only PRs, cache extraction by file hash, cap consumers inspected per contract, and use a smaller model for summaries.
