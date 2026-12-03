## Brain lock and versioning

A PR review never reads a half-updated brain. Each repo's brain has a writer lock and immutable versions: an update writes a new version and switches to it with one atomic update, so readers always see a complete version. A review reads the last committed version of every repo. It waits only when the PR's own repo is mid-update and behind the PR's base, and open PRs are re-reviewed when a consumer's update changes their result.

### States

| State | Meaning | What a PR review does |
| --- | --- | --- |
| `fresh` | Brain matches the tracked branch head | Reviews immediately |
| `updating` | A worker holds the lock and is writing a new version | Reads the last committed version. Waits (up to 5 min) only if this is the PR's own repo and its brain is behind the PR base. For a consumer, the review proceeds and re-runs when the update lands |
| `stale` | Head moved but the update failed or hasn't started | Triggers a refresh and waits; if refresh fails, check fails with a clear message (or uses the last good version if the repo's config allows) |

### Taking the lock (MongoDB)

```js
// Succeeds only if nobody holds a live lock
db.brains.findOneAndUpdate(
  { repoId, $or: [ { state: { $ne: "updating" } }, { lockExpiresAt: { $lt: now } } ] },
  { $set: { state: "updating", lockOwner: workerId, lockExpiresAt: now + 2min, targetSha } },
  { returnDocument: "after" }
)
```

- The worker extends `lockExpiresAt` with a heartbeat every 30 seconds; the lease is four heartbeats (2 minutes, `LOCK_TTL_MS`), so a crashed worker's lock expires after two minutes and the next job takes over. A scan that finds the brain locked looks again after 2 s, 4 s, 8 s, then every 15 s, and never later than the lease's end. If the heartbeat finds the lock gone, or cannot reach the database for a whole lock period, the worker's signal aborts and it must stop.
- It writes the new version as one more than the highest stored version, so the unfinished version of a crashed worker is never reused: first its entries to `brain_entries`, then its header to `brain_versions` (see [Large brains](data-model-mongodb.md#large-brains)). Readers keep using the current version meanwhile.
- It switches in one atomic update: `{ currentVersion: v+1, commitSha, state: "fresh", lockOwner: null }`, conditioned on `lockOwner == workerId` so a worker whose lock expired cannot overwrite a newer one. The heartbeat and the release are conditioned the same way.
- **Push order.** Scans of one repo can finish out of order: two workers take two pushes, or a worker stores a version and dies before its job says so, and the job runs again. So a scan never takes the brain back: under the lock, a scan whose commit was asked for (`scan_jobs.createdAt`, kept on the version as `requestedAt`) before the current version's is superseded. It stores nothing and the lock is handed back as it was, and its job succeeds with the current version (the brain is past that commit, which is what the PR base check reads a succeeded scan as). A commit already stored with the same content is used again, never stored twice; the same commit read differently (after an extractor upgrade) is a new version. Push order is when the hub heard of a commit, not git ancestry, so a force-push or a rebase still becomes current. Found by `pnpm load-check:workers --kill` (26 November 2026).
- A failed update releases the lock as `stale` and leaves `currentVersion` alone, so the next worker does not have to wait for the lock to expire. An update that finishes without saving hands the lock back as `fresh` (or `stale` if there is no version yet).
- Then the reverse index entries for changed contracts are recomputed; the review reads them only after the switch, keyed by version.

**What is built (M2).** `BrainStore.updateBrain(repoId, options, work)` takes the lock, runs the heartbeat while `work` runs, and releases it however `work` ends. It throws `BRAIN_LOCKED` (409) when another worker holds a live lock and `BRAIN_LOCK_LOST` (409) when this one lost it. The pointer is `brains.currentVersion`. Every reader (linking, the reverse index, `/consumers`, coverage) uses current versions only; `latestVersion` is the highest stored one, which can include a version that was stored but never made current. Such a *proposed* version (`saveVersion(input, { makeCurrent: false })`) is what `pnpm scan:local --no-index` stores, and what `/repos/{id}/impact` compares by default.

### Pinning

Every review records the brain version of the provider repo and of each consumer it read. A result can be reproduced later, and a re-run after a brain update is an explicit new run. Old versions are kept for a retention window (e.g. 30 days) and then pruned.

### Why this needs no repo write access

Nothing is written to the scanned repos, so there is no "brain PR" to merge first and no deadlock between a pending brain update and new PRs. The only remaining write is the PR comment and check status (see Merge gate).
