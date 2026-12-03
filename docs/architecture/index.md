# Cross-Repo AI Review: Architecture

Last updated 27 October 2026 · Prostil Hardi

The architecture is split by section so that a task reads only the sections it needs. Read this index, then open one file; use `grep -n '^#'` on a file to find the subsection.

| Section | What it covers |
| --- | --- |
| [Overview](overview.md) | The problem, the solution in one line, goals, non-goals and terms (provider repo, consumer repo, contract, brain). |
| [Architecture at a glance](architecture-at-a-glance.md) | The two paths that share one brain, and the diagram. |
| [The brain](the-brain.md) | What a repo document holds, contract kinds, central indexes, brain API and MCP server, hub API. |
| [Stack detection and extractors](stack-detection-and-extractors.md) | Stack detection, language parsers, contract extractors, linking, contract diff, coverage of the answer, testing extractors. |
| [Extensibility and versioning](extensibility-and-versioning.md) | Language packs, framework dialects, supported versions table, parser adapters, own-data compatibility, conformance, how to add support. |
| [Building and refreshing the brain](building-and-refreshing-the-brain.md) | First scan, refresh when the tracked branch moves, adding a repo to an existing brain. |
| [Brain lock and versioning](brain-lock-and-versioning.md) | How a PR review never reads a half-updated brain: lock, versions, current pointer. |
| [PR review flow, end to end](pr-review-flow-end-to-end.md) | One idempotent review run per (repo, PR, head SHA): steps from webhook to comment. |
| [Review agent](review-agent.md) | Roles, the read-only tools, an example finding, keeping findings accurate, the model. |
| [Merge gate, comments and notices](merge-gate-comments-and-notices.md) | GitHub access, advisory and blocking modes, what the PR shows, blocking policy, notices to consumer owners. |
| [Configuration](configuration.md) | Precedence, the optional review prompt, the repo file (with example), hub-level settings. |
| [Model providers](model-providers.md) | Bring-your-own model: local (Ollama, vLLM) and provider APIs, selection and limits. |
| [Admin UI](admin-ui.md) | The admin web app for the platform team and repo owners. |
| [Data model (MongoDB)](data-model-mongodb.md) | Collections, fields and indexes, large brains (header plus batches). |
| [Security](security.md) | How the hub is protected as a high-value system. |
| [Scale, reliability and cost](scale-reliability-and-cost.md) | Scaling, reliability, cost estimator. |
| [Bottlenecks](bottlenecks.md) | The model, popular shared components, and the gate in blocking mode. |
| [Deployment (on-premises)](deployment-on-premises.md) | On-premises deployment and network. |
| [Edge cases and known limits](edge-cases-and-known-limits.md) | Where a scan can miss: behaviour, production versions, process timing. |
| [Observability and quality](observability-and-quality.md) | Quality metrics next to uptime; how success is measured. |
| [Analytics](analytics.md) | The report of what the agent caught, built from its own data. |
| [Rollout, risks and open questions](rollout-risks-and-open-questions.md) | Phases, risks, open questions. |
| [Design choices and why](design-rationale.md) | The choices that shape the product, and the reasoning behind the twelve larger ones. |
| [ShopLab benchmark](benchmark-shoplab.md) | How the review is measured, and the results. |
