# Lockfile fixtures

A two-package monorepo (`packages/a` and `packages/b`, plus the root) whose lockfiles were written
by the real package managers, not by hand:

| Folder | Package manager | Lockfile format |
| --- | --- | --- |
| `npm` | npm 11.19 | `package-lock.json`, lockfileVersion 3 |
| `yarn1` | Yarn 1.22.22 | `yarn.lock` v1 (custom text) |
| `yarn4` | Yarn 4.5.3 | `yarn.lock` (YAML, `__metadata` version 8) |
| `pnpm9` | pnpm 12.15 | `pnpm-lock.yaml` 9.0 |
| `pnpm8` | pnpm 8.15.9 | `pnpm-lock.yaml` 6.0 |
| `pnpm7` | pnpm 7.33.7 | `pnpm-lock.yaml` 5.4 |
| `bun` | Bun 1.2.2 | `bun.lock` (JSON with trailing commas) |

`packages/a` depends on `ms@^2.1.0`, `semver@^7.6.0` (dev) and `@mono/b`; `packages/b` on `ms@2.0.0`;
the root on `semver@^7.5.0` (dev). So one lockfile installs two versions of `ms`, which is what
the tests look for. To regenerate one, run the manager's "lockfile only" install in a copy of the
folder (for example `pnpm install --lockfile-only`); the versions of `ms` and `semver` it resolves
may then differ from the expectations in `real-lockfiles.test.ts`.
