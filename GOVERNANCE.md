# Governance

This is a small project with one maintainer, and it is run in the open.

## Who decides

- **The maintainer** ([MAINTAINERS.md](MAINTAINERS.md)) owns the repositories, reviews every pull request, and is the only person who merges. The `main` branch is protected: nobody pushes to it directly, and every change needs a pull request with passing checks and an approval from a code owner.
- **Contributors** propose changes by forking and opening a pull request. Anyone can comment on any issue or pull request.

## How decisions are made

- Small changes (fixes, docs, tests) are decided in the pull request.
- Larger changes (a new contract kind, a new provider, a change to the data model, the security model or the public API) start as an issue or discussion, so the design is agreed before the code is written. The reasoning for the existing design is in [Design choices](docs/architecture/design-rationale.md). The maintainer makes the final call and says why.
- **Evidence leads.** A change meant to find more breaks or raise accuracy is judged by measurement, on the [ShopLab benchmark](docs/architecture/benchmark-shoplab.md) or on a set you build and describe, not by the tests written for the change itself.
- The roadmap is in [ROADMAP.md](ROADMAP.md). Anything on it is open to contribute.

## Becoming a maintainer

There is one maintainer today. A contributor who has made sustained, good contributions and reviews can be invited to become a maintainer, with write access and review rights. The invitation is the maintainer's decision, made in the open, and listed in [MAINTAINERS.md](MAINTAINERS.md).

## Conduct

Everyone follows the [Code of Conduct](CODE_OF_CONDUCT.md). Security reports follow [SECURITY.md](SECURITY.md).
