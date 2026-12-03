## Rollout, risks and open questions

Start with the case that motivated this: shared JS / TS components consumed across micro-frontends, comment-only, then turn on the gate.

### Phases

The [roadmap](../../ROADMAP.md) lists what is built and what is next.

1. **Brain v0** (M0 to M2). Hub, the language-pack SDK with its conformance kit, stack detection for every supported stack, JavaScript and TypeScript extractors (modules, React, Vue, Angular, Svelte, web components, packages, Module Federation and micro-frontend runtimes), MongoDB brain with lock and versions, webhook + polling, the hub's internal API. *Gate:* brain matches a manual audit of 10 repos.
2. **Cross-repo review, comment only** (M3, with M4 in parallel). PR flow, impact analyser, fix writer, verifier, summary comments, Slack / Teams notices. Admin UI: Setup, Scans, Providers, Reviews, Repo config and Who uses this. Pilot with 2–3 teams that own shared components. *Gate:* false block rate under 10% for four weeks.
3. **Gate on + more surfaces** (M5). Required check, overrides, analytics, optional sandboxed type-checks, and the service-level and Python extractors: HTTP endpoints and clients (Node.js and Python), OpenAPI, tRPC, GraphQL, events, database schemas, config and env vars, browser shared state, Python modules and packages. *Gate:* catch rate above 80% on the golden set.
4. **Org rollout** (M6 and after). First release, all repos, cost estimator calibrated with real token counts, merge-queue support, public read-only brain API and MCP server.

### Risks

| Risk | Mitigation |
| --- | --- |
| Noisy blocks make teams disable the gate | Comment-only pilot, evidence required, verifier, warn on low confidence |
| Model quality varies by provider (small local models are weaker at code reasoning) | Deterministic extractors carry detection; model explains and writes fixes; benchmark models on the golden set before choosing |
| GPU cost or capacity | Estimator before rollout, scale-to-zero, smaller model for summaries |
| Stale or wrong brain | Webhook + polling + nightly reconciliation; versions pinned per review |
| Hub compromise exposes all code | Read-only tokens, no egress, secrets in KMS / Vault, audit log |

### Open questions

None at the moment. New questions are tracked as GitHub issues.
