# Security policy

Cross-Repo AI Review reads source code and holds GitHub App credentials and model provider keys, so security reports are welcome and taken seriously.

## Supported versions

This is an alpha. Only the latest release, and the latest commit on `main`, are supported.

## Reporting a vulnerability

**Please do not open a public issue or pull request for a vulnerability.** Report it privately:

1. Go to the repository's **Security** tab and choose **Report a vulnerability** (https://github.com/cross-repo-ai-review/cross-repo-ai-review/security/advisories/new).
2. Say what is affected, the impact, and how to reproduce it. Include the version or commit.
3. Do not include tokens, keys or another person's data. If you found exposed credentials, treat them as compromised and rotate them straight away; do not wait for a reply.

Only the maintainers can see the report. We aim to acknowledge it within 5 working days and to tell you what we plan to do within 14. A fix is made in a private branch where that is useful, and released with a CHANGELOG entry and a published advisory that credits you, unless you prefer not to be named.

## Scope

In scope: the hub API, workers, extractors, provider adapters, the consent gate for external model providers, secret storage, webhook handling, the container images and the deployment files in this repository, and the admin UI repository.

Out of scope: vulnerabilities in the third-party services it connects to (GitHub, MongoDB, Redis, model providers), and issues that need an attacker who already has admin access to the hub.

The design is described in [Security](docs/architecture/security.md).
