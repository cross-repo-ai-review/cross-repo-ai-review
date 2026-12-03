# Upgrading mypy in the worker image

The review type-checks Python consumers with mypy ([design rationale](../architecture/design-rationale.md#type-checking-consumers)). The worker image installs it into `/opt/mypy` from [`docker/mypy-requirements.txt`](../../docker/mypy-requirements.txt): wheels only, every package pinned by version and by the SHA-256 of each wheel, with no dependency resolution at build time. A wheel that does not match a listed hash fails the build.

The file lists the wheels for CPython 3.14 on musl Linux (the image's Alpine base) for both `x86_64` and `aarch64`, so the image builds on either. When the image's Python minor version changes, the wheels change too, so redo the steps below with the new version.

## Steps

1. Find the versions. In the image's Python, let pip resolve the new mypy and note every `*.dist-info` it installs:

   ```sh
   docker run --rm python:3.14-alpine sh -c \
     'pip install -q --target /tmp/t --only-binary=:all: mypy==<new version> && ls /tmp/t | grep dist-info'
   ```

2. Download each pinned wheel for both platforms (one `pip download` per platform, `--no-deps`, `--only-binary=:all:`, `--python-version 3.14`, `--implementation cp`, `--platform musllinux_1_2_x86_64`, then `musllinux_1_2_aarch64`), with the exact versions from step 1.
3. Write `docker/mypy-requirements.txt`: one line per package, `name==version`, followed by a `--hash=sha256:…` for every wheel downloaded for it (a pure-Python wheel has one hash; a compiled one has one per platform). Compute the hashes yourself (`sha256sum`), from the files you downloaded.
4. Build the image and check that mypy runs, as the `node` user and without network:

   ```sh
   docker build -t cross-repo-ai-review:check .
   docker run --rm --network none cross-repo-ai-review:check \
     python3 -I -S -B -c 'import sys; sys.path.insert(0, "/opt/mypy"); import mypy.version; print(mypy.version.__version__)'
   ```

5. Run the mypy tests against that Python: set `TEST_MYPY_PYTHON` to a script that runs the image's `python3` with the system temporary directory mounted at the same path, and `TEST_MYPY_PATH=/opt/mypy`, then run `pnpm vitest run test/review/type-check/mypy`. Without the variables those tests are skipped.
6. Say in the pull request which versions changed and that steps 4 and 5 passed.

## What the review needs from mypy

Only its `json` output (`--output json`, mypy 1.11 and later) and the options in the hub's own configuration file (`src/review/type-check/mypy.ts`). mypy never reads a repo's configuration, so no repo can load a plugin. Its cache is off, because each check is a fresh directory, and because mypy 2's default cache needs SQLite, which the image does not carry.
