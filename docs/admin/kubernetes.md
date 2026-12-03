# Admin guide: install on Kubernetes (Helm)

For whoever runs the hub for an organisation. For a trial on one machine use [Docker Compose](running-the-hub.md) instead. The chart is in [`charts/cross-repo-ai-review`](../../charts/cross-repo-ai-review).

> **Status: checked without a cluster.** The chart passes `helm lint`, renders, and what it renders is valid against the Kubernetes schemas (`pnpm chart:check`). It has **not** been installed on a real cluster yet, so treat the first install as a trial and tell us what you find. No images are published yet either: you build one.

## What it installs, and what it does not

| Part | In the chart | Notes |
| --- | --- | --- |
| **Hub** (the API) | yes | A Deployment and a Service. Ready only when MongoDB and Redis answer. |
| **Worker** (scans and reviews) | yes | A Deployment with no port. A hub with no worker looks healthy and scans nothing, so check it. |
| **Admin UI** | optional (`ui.enabled`) | Static files behind nginx, which sends `/api` and `/auth` to the hub. Its image is built from the UI repository. |
| **Ingress** | optional (`ingress.enabled`) | One host: `/api`, `/auth` and `/webhooks` to the hub, and `/` to the UI (or the hub). |
| **MongoDB** | **no** | Yours: a **replica set** (transactions are needed), 3 nodes in production. Atlas, an operator or your platform team's. |
| **Redis** | **no** | Yours: it holds the queue and the worker notes. Persistence on (AOF) is recommended. |
| TLS certificates, network policies, backups | **no** | The chart gives pods a restricted security context; the rest is your platform's. |

## Before you start

- Kubernetes 1.27 or later, Helm 3, and an ingress controller if you want one.
- A MongoDB replica set and a Redis you can reach from the cluster, and their connection strings.
- A container registry the cluster can pull from (`ghcr.io` is public, or your own copy of the images).
- The address people will use, for example `https://review.example.com`. GitHub must reach `/webhooks/github` on it from the internet if you want webhooks; without that the hub finds pushes by polling every 5 minutes.

## 1. Get the images

The images are public, need no login, and are built for amd64 and arm64:

- `ghcr.io/cross-repo-ai-review/cross-repo-ai-review` (the hub and the worker: one image)
- `ghcr.io/cross-repo-ai-review/cross-repo-ai-review-ui` (the admin UI)

Use the tag of the release (`0.1.0-alpha.1`), or better its digest, which each release's notes list. If the cluster cannot reach `ghcr.io`, copy the images into your own registry:

```bash
docker buildx imagetools create --tag registry.example.com/platform/cross-repo-ai-review:0.1.0-alpha.1 \
  ghcr.io/cross-repo-ai-review/cross-repo-ai-review:0.1.0-alpha.1
docker buildx imagetools create --tag registry.example.com/platform/cross-repo-ai-review-ui:0.1.0-alpha.1 \
  ghcr.io/cross-repo-ai-review/cross-repo-ai-review-ui:0.1.0-alpha.1
```

To build them yourself, from a checkout of this repository and of the UI repository:

```bash
docker build -t registry.example.com/platform/cross-repo-ai-review:0.1.0-alpha.1 .
docker build -t registry.example.com/platform/cross-repo-ai-review-ui:0.1.0-alpha.1 ../cross-repo-ai-review-ui
docker push registry.example.com/platform/cross-repo-ai-review:0.1.0-alpha.1
docker push registry.example.com/platform/cross-repo-ai-review-ui:0.1.0-alpha.1
```

Use the digest in production, and scan an image you build before you deploy it (the repository's `security.yml` shows how). The published images are scanned before they are pushed.

## 2. Make the Secret

The connection strings and keys stay out of the values file and out of the ConfigMap:

```bash
kubectl create namespace crr
kubectl --namespace crr create secret generic crr-secrets \
  --from-literal=MONGODB_URI='mongodb://user:pass@mongo-0.mongo,mongo-1.mongo,mongo-2.mongo/cross-repo-ai-review?replicaSet=rs0' \
  --from-literal=REDIS_URL='redis://:pass@redis:6379' \
  --from-literal=SECRETS_ENCRYPTION_KEY="$(openssl rand -base64 32)"
```

`SECRETS_ENCRYPTION_KEY` encrypts every secret the hub stores (the GitHub App key, provider keys, mail passwords). **Keep a copy outside the cluster**: if it is lost those secrets must be entered again. Add `--from-literal=ADMIN_TOKEN=$(openssl rand -hex 32)` only if you want the break-glass bearer token for scripts (it never expires: see [the security model](../architecture/security.md)); leave it out otherwise.

## 3. Install

Write a `values.yaml`:

```yaml
image:
  repository: ghcr.io/cross-repo-ai-review/cross-repo-ai-review
  tag: '0.1.0-alpha.1' # or digest: sha256:...
publicUrl: https://review.example.com
existingSecret: crr-secrets
ui:
  enabled: true
  image:
    repository: ghcr.io/cross-repo-ai-review/cross-repo-ai-review-ui
    tag: '0.1.0-alpha.1'
ingress:
  enabled: true
  className: nginx
  host: review.example.com
  tls:
    enabled: true
    secretName: review-tls
```

```bash
helm install crr ./charts/cross-repo-ai-review --namespace crr -f values.yaml
```

The chart refuses to install, with a message that says what to set, if the image, `publicUrl` or `existingSecret` is missing. Every other setting has a default; `values.yaml` of the chart says what each does.

## 4. Check it

```bash
kubectl --namespace crr get pods
kubectl --namespace crr logs deploy/crr-worker
```

Open the address, sign in as `admin` with the password `admin`, and choose a new password **before the address is reachable from outside your network**. Then **Settings, System** shows every part: the API, MongoDB, Redis, the **worker**, the queue and change detection should all be `up`. Next, [set up the GitHub App](github-app-setup.md).

## Settings worth knowing

- **`config.trustProxy`** (default 1) is the number of proxies in front of the hub. Without it the rate limit sees the ingress controller's address for everyone.
- **`config.extra`** takes any variable of `.env.example` as `NAME: value`, such as `SCAN_CONCURRENCY`. What an admin tunes at run time is in the UI under Settings, not here.
- **Scaling.** `worker.replicas` adds workers (scans and reviews are queued, idempotent jobs, so more workers share them). The hub can run several replicas: sessions are in MongoDB. Each running scan can use up to 2 GB (`SCAN_EXTRACT_MEMORY_MB`), so size `worker.resources` as that times `SCAN_CONCURRENCY`, plus room for the clone.
- **Disk.** Each worker writes clones to an `emptyDir` (`worker.tmpSizeLimit`, 4 GiB by default) and removes them after each scan. A clone is at most 500 MB. An `emptyDir` cannot be mounted `noexec`: nothing in a clone is ever run, and the container has a read-only root, no capabilities and no privilege escalation, but a node-level policy can add the mount option if you want it.
- **Security context.** Every pod runs as a non-root user with a read-only root filesystem, all capabilities dropped and the `RuntimeDefault` seccomp profile, and mounts no service account token.

## Upgrading and removing

```bash
helm upgrade crr ./charts/cross-repo-ai-review --namespace crr -f values.yaml
```

After an upgrade that changes an extractor, rescan each repo (**Scan now**, then **Scan it again anyway**, on the Repos screen), or its pull request reviews stay skipped until you do: see [After an upgrade](running-the-hub.md#after-an-upgrade-rescan-your-repos). Pods restart when a setting changes. Back up MongoDB before an upgrade: schema changes are scripted, idempotent migrations that run when the hub starts, and the brain is versioned, but the backup is yours to keep. `helm uninstall crr` removes the chart's objects and leaves MongoDB, Redis and the Secret alone.

## Checking a change to the chart

`pnpm chart:check` lints the chart, renders it with every part on, validates the result against the Kubernetes schemas, and checks that a chart with no values refuses to render. It needs Docker only (it runs `helm` and `kubeconform` from their images).
