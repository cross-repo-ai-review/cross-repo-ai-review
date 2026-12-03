# syntax=docker/dockerfile:1

FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS base
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    SKIP_INSTALL_SIMPLE_GIT_HOOKS=1
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

FROM base AS build
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json ./
COPY scripts/copy-assets.ts ./scripts/copy-assets.ts
COPY src ./src
RUN pnpm build

# The newest CPython, for the sidecar that parses .py files (decision 0001, Parser adapters). It is the
# official Alpine image, on the same libc (musl) as the runtime stage, pinned by digest like the other bases,
# and cut down to what `ast` needs: no pip or setuptools, no tests, no GUI, no documentation.
FROM python:3.15-alpine@sha256:0f9552bb28711333da16915ec146f5e6bb44a7fdac9ced15dc17c2e0206346dd AS python
# mypy, for the type-checks of Python consumers (decision 0010), in a directory of its own so the
# sidecar's standard library stays as it is. Wheels only, pinned by version and hash, no
# dependency resolution; it runs from there with `python -I -S -B` and the hub's own configuration.
COPY docker/mypy-requirements.txt /tmp/mypy-requirements.txt
RUN python -m pip install --no-cache-dir --disable-pip-version-check --require-hashes \
      --only-binary=:all: --no-deps --target /opt/mypy -r /tmp/mypy-requirements.txt \
 && rm -rf /opt/mypy/bin /tmp/mypy-requirements.txt
RUN rm -rf /usr/local/lib/python3.14/site-packages/* \
    /usr/local/lib/python3.14/ensurepip /usr/local/lib/python3.14/idlelib \
    /usr/local/lib/python3.14/tkinter /usr/local/lib/python3.14/turtledemo \
    /usr/local/lib/python3.14/test /usr/local/lib/python3.14/config-3.14-* \
    /usr/local/bin/pip* /usr/local/bin/idle* /usr/local/bin/pydoc* /usr/local/bin/python3-config /usr/local/bin/python3.14-config \
    /usr/local/share/man \
 && find /usr/local/lib/python3.14 -name '__pycache__' -type d -prune -exec rm -rf {} +

FROM base AS prod-deps
# Production dependencies need no install scripts; skipping them also skips the git hook.
RUN pnpm install --frozen-lockfile --prod --ignore-scripts

FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS runtime
ENV NODE_ENV=production
# The scan worker clones repositories with the git binary (src/git/clone.ts). Nothing else is added
# but the certificate authorities git needs to trust github.com. The base is Alpine (musl, busybox):
# the Debian one carried over a hundred findings of the image scan that had no fix, in packages
# nothing here uses (perl, util-linux, PAM), and Alpine does not ship them.
# `apk upgrade` first: the base image is pinned by digest, but Alpine publishes fixes for busybox and
# OpenSSL days before the Node image is rebuilt, and the image scan fails on a HIGH finding that has a
# fix. Once the base image carries the fix, the upgrade changes nothing.
RUN apk upgrade --no-cache && apk add --no-cache git ca-certificates
# Python for the sidecar: the interpreter, its shared library and the standard library. Nothing else
# of the Python image comes over, and the sidecar runs it as `python -I -S -B` with no environment.
COPY --from=python /usr/local/bin/python3.14 /usr/local/bin/python3.14
COPY --from=python /usr/local/lib/libpython3.14.so.1.0 /usr/local/lib/libpython3.14.so.1.0
COPY --from=python /usr/local/lib/python3.14 /usr/local/lib/python3.14
RUN ln -s python3.14 /usr/local/bin/python3
# mypy and what it needs, read-only, for the review's type-checks (REVIEW_TYPE_CHECK_MYPY_PATH).
COPY --from=python /opt/mypy /opt/mypy
# The app starts with `node`, so the runtime stage has no use for npm, npx or corepack. Removing them
# also removes the packages bundled inside npm, which the image scan would otherwise report.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
# Nothing here needs a setuid or setgid program and the process is not root. Taking the bits off, if
# the base or a package has any, leaves nothing to escalate with.
RUN find / -xdev -perm /6000 -type f -exec chmod a-s {} +
WORKDIR /app
# Files stay owned by root and the process runs as `node`, so the app cannot modify itself.
COPY package.json ./
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
USER node
EXPOSE 3000
# The hub API. The scan and review worker is the same image with `node dist/worker.js` (see compose.yaml).
CMD ["node", "dist/server.js"]
