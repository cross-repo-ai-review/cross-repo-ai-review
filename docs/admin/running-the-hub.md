# Admin guide: running the hub

The hub is not one program. It is three things that must all be running, plus two databases. If one is missing, part of the product stops without an error on the screen you are looking at. The **System** screen in the admin UI shows which are up, and this page says how to start each.

| Part | What it does | If it is down |
| --- | --- | --- |
| **Hub API** | Serves the admin UI and the API, receives GitHub webhooks, queues scans | Nothing works |
| **Worker** | A separate process that clones repos, scans them, writes reviews and polls the git host for pushes it missed | Scans and reviews stay **queued** and never start. Repos you add are never scanned |
| **MongoDB** | Keeps everything: repos, brains, accounts, settings | Most screens fail |
| **Redis** | Holds the queue of scans and reviews, and tells the hub which workers are alive | Nothing can be queued |

The hub only **queues** a scan. The worker takes it off the queue. A hub with no worker looks healthy and does nothing, which is the most common mistake.

## With Docker Compose (recommended)

```
docker compose up -d
```

starts the hub, the worker, MongoDB and Redis, and each restarts by itself after a crash or a reboot (`restart: unless-stopped`). To add the admin UI as well:

```
docker compose --profile ui up -d --build
```

The UI is on `http://localhost:8081` (`UI_HOST_PORT` changes the port). It is the published UI image, pinned by digest in `compose.yaml` (to build it from the UI repository instead, see the comment above the `ui` service), and it sends `/api` and `/auth` to the hub, so people use the UI's address for everything. The hub accepts signed-in changes only from `PUBLIC_URL`, which Compose sets to the UI's address, so if you put the UI behind your own address, set `PUBLIC_URL` to that. To start only a worker that is down:

```
docker compose up -d worker
docker compose logs -f worker
```

## After an upgrade: rescan your repos

An upgrade that changes an extractor (a new scanner version) makes the repos' stored scans older than the new tool, and the hub does not compare scans made by different versions, because a diff would blame the upgrade. Until a repo is rescanned, its pull request reviews are **skipped**, and the comment says "The baseline was scanned by other tool versions, rescan it first" (`REVIEW_BASELINE_NOT_COMPARABLE`). Nothing is wrong and nothing is lost.

After you upgrade or rebuild, open the Repos screen and use **Scan now** on each repo. The commit was already scanned, so the hub says so, and the message offers **Scan it again anyway**: press it. When the scan finishes, the hub puts the skipped reviews of that repo's open pull requests back on the queue by itself. Without the UI, `pnpm scan:enqueue <repo> --force` does the same from a checkout.

## Settings

Everything an admin may want to tune (how many scans run at once, how long a login lasts, how often branches are checked, what is kept and for how long, the allowed git hosts) is in the admin UI under Settings, and every setting has a default. A fresh hub runs on the defaults. A value set in the UI beats the environment variable of the same setting, and **Reset to default** removes it. The full list, with defaults and limits, is the [settings reference](settings.md). Most settings apply within a few seconds with no restart (how many scans and reviews run at once, their time limits, how often branches are checked, the nightly schedule, what is kept). The rest apply after the hub and the worker restart (the request window, the allowed git hosts and the GitHub API address). The Applies column of the reference says which, and **System Status** shows a Settings row, with the setting and the process, when something still runs an older value and needs a restart.

## Python

The scan worker reads `.py` files with the Python in its image (the newest CPython, as `python3`), in a process of its own that only parses and runs none of what it reads. Running the worker from source needs a Python 3 on the path, or `PYTHON_BIN` set to one (a program name or a full path). Without Python, `.py` files are reported as not scanned and everything else is scanned as usual.

## From source (development)

Three terminals, each with the same `.env`:

```
pnpm dev       # the hub API
pnpm worker    # the worker
```

MongoDB and Redis can come from Compose: `docker compose up -d mongo redis`. A process started in a terminal stops when the terminal closes or the machine restarts, and nothing starts it again. Use `pm2` or a `launchd` job if you want it to stay up without Compose.

## How the hub knows

Every worker writes a short-lived note to Redis every 10 seconds, and the note disappears 30 seconds after the last one. The hub counts the notes. **No note means no worker**, whether it crashed, was stopped or lost its network. A worker also tells the hub when it last finished a poll, so the System screen can say when change detection stopped.

## What the System screen can do

The hub cannot start a worker for you: a web server that can start processes could be made to start anything, so starting is left to whoever runs the deployment. What it can do itself is **run the change-detection poll now**, which checks every tracked branch and queues a scan where the brain is behind, and puts back on the queue a scan the queue lost. The scans it queues still wait for a worker.
