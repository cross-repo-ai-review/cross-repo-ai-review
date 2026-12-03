## Architecture at a glance

Two paths share one brain. The brain path runs when a tracked branch moves: scan workers rebuild that repo's brain version. The review path runs on every PR: the agent reads a pinned, consistent brain and posts the verdict.

![End-to-end architecture: the brain is written on merge and read on every PR](../images/architecture.png)

Only the hub talks to GitHub with write scope, and only for comments and the check status; scan workers and the agent read code through read-only access.

| Component | Responsibility |
| --- | --- |
| Hub API + admin UI | Receives webhooks, polls tracked branches, owns config, queues jobs, posts results |
| Scan workers | Shallow-clone a repo at a SHA, detect its stack, run the matching extractor plugins, write a new brain version under the lock |
| Brain (MongoDB) | Per-repo versioned documents, control record with lock, central reverse and transitive indexes |
| Review agent | Repo-prompt review, cross-repo impact, fix snippets, verification |
| LLM (bring your own) | Ambiguous extraction and agent reasoning; a local model or a provider API, chosen by the platform team |
| Slack / Teams | Notices to owners of consumer repos that a PR would break |
