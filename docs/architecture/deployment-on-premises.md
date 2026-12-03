## Deployment (on-premises)

The hub runs on-premises. Everything ships as containers: a Docker Compose file for a single-machine trial, and a Helm chart for Kubernetes in production ([install guide](../admin/kubernetes.md)).

| Component | Runs as | Notes |
| --- | --- | --- |
| Hub API + admin UI | Node.js container, React static build | Behind your reverse proxy (NGINX, Traefik) with TLS. People sign in with accounts held by the hub; a fresh install has `admin` / `admin`, to be changed at the first sign-in. Set `PUBLIC_URL` so emailed sign-in addresses and CSRF checks are right |
| Queues | BullMQ on Redis | Redis container or an existing cluster |
| Scan and review workers | Node.js containers; the newest CPython in the same image, for the `.py` parser sidecar and the Python extractors (`PYTHON_BIN`) | Replicas scale with queue depth |
| MongoDB | Replica set: 3 nodes in production, 1 for a trial | Back up with your existing tooling |
| Model | The configured provider: Ollama or vLLM on a GPU host, or a provider API | The GPU host can be a separate machine |
| Optional sandbox | Isolated containers with no network (gVisor or rootless) | Only for consumer type-checks |
| Git hosts | Adapters behind one interface (`GitHostAdapter`), with GitHub first (31 October 2026). A repo's `host` selects its adapter; the clone URL, the credentials and the head-of-branch lookup are the adapter's business. Installation tokens are per repository and read-only, held in memory only, and given to git through environment configuration scoped to one origin. |
| Secrets | HashiCorp Vault, encrypted Kubernetes secrets, or the hub's encrypted store | Master key outside the database |
| Observability | OpenTelemetry, Prometheus, Grafana, Loki | One trace per review run |

### Compose services

`docker compose up -d --build` starts four services: `hub` (the API, `node dist/server.js`), `worker` (the same image running `node dist/worker.js`), `mongo` and `redis`. The worker does the scanning and reviewing: it clones repositories (the image includes `git`), runs the scan and review queues and the polling and nightly checks. Without it the hub accepts webhooks and queues work, but nothing is scanned or reviewed. Run more workers with `docker compose up -d --scale worker=N`. The admin UI is a fifth, optional service: `docker compose --profile ui up -d --build` adds `ui`, the static app behind nginx, built from the UI repository (`../cross-repo-ai-review-ui`, or `UI_CONTEXT`). It sends `/api` and `/auth` to the hub, so `PUBLIC_URL` is the UI's address (`http://localhost:8081`, or `UI_HOST_PORT`). It is not published as an image yet, so Compose builds it, and the `build` becomes an `image:` pinned by digest once it is. Both services read `.env` if it exists (for `SECRETS_ENCRYPTION_KEY`, `ADMIN_TOKEN` and the like); the Mongo and Redis addresses in `compose.yaml` take priority.

### Network

- **Outbound:** the GitHub API, the model endpoint if it is external, Slack / Teams.
- **Inbound webhooks from github.com** need the hub reachable from the internet. Expose only the webhook path through a DMZ reverse proxy, allow-list GitHub's published webhook IP ranges, and verify signatures.
- **If inbound access is not allowed,** run in polling mode (tracked branches and open PRs polled every few minutes), or use the CI-step mode, where each repo's pipeline calls the hub.
- **GitHub Enterprise Server** inside your network needs no inbound exposure.

Delivery: images in your container registry, a versioned Helm chart and Compose file per release. Model, prompt and extractor changes are replayed against the golden set in staging before production.
