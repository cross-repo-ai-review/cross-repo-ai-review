## Overview

An agentic reviewer that checks every other repo that uses what a PR changes, flags the PR (and optionally blocks the merge) if a consumer will break, and suggests the fix as code in whichever repo needs it. If the repo has a review prompt, it also reviews the PR against that.

**The problem.** Independently built and deployed units (micro-frontends, shared component libraries, backend services, database schemas, deployment scripts) depend on each other across repos. Example: MFE 3 owns a component that MFE 6 and MFE 7 use. A PR in MFE 3 shortens the parameter list. Its own static, security, unit and integration checks pass, because nothing in MFE 3's repo calls it the old way. MFE 6 and MFE 7 still pass the old parameters, and production breaks after deploy.

**The solution in one line.** A central *brain* (a cross-repo dependency graph stored as JSON in MongoDB) knows who exposes what and who consumes it. On every PR, an agent compares the changed contracts against the brain, inspects each consumer's usage, and reports the breaks before merge.

**Goals**

- Optionally, review the PR against the repo's review prompt (static, security, unit test and integration concerns), as today. A repo without a prompt skips this step; the cross-repo check never depends on it. See [Review prompt](configuration.md#review-prompt-optional).
- Find every consumer of what the PR changes, across repos, and say exactly where it breaks: repo, file, line, and why.
- Post the findings as PR comments. Blocking the merge with a required check is optional per repo: advisory by default, blocking once a team opts in.
- Suggest the fix as a code snippet, either in the PR's repo (keep backward compatibility) or in each consumer repo (update the call site).
- Be generic: the scan detects each repo's stack instead of assuming one, and each language is a plugin pack whose extractors support framework versions through dialects, so the same engine covers frontend, backend, database and deployment contracts, and new languages and versions are added without breaking older ones. v1 covers JavaScript and TypeScript (React, Vue, Angular, Svelte, web components and Module Federation, with any bundler), Node.js and Python.
- Never write to the scanned repos. The brain lives in MongoDB; only comments and the check status touch GitHub.

**Non-goals (v1)**

- Auto-fixing or pushing code; suggestions only.
- Git hosts other than GitHub (the Git layer is an adapter so others can follow).
- Shipping or hosting a model. Each organisation brings its own: a local model (Ollama, vLLM) or a provider API (Claude, OpenAI and others), set in Setup.

**Terms.** *Provider repo*: the repo with the PR, which owns the thing being changed. *Consumer repo*: a repo that uses it. *Contract*: anything another repo relies on (an exported component or function, an HTTP endpoint, an event, a table or column, an env var or deployment output). *Brain*: the stored graph of contracts and the edges from consumers to them.
