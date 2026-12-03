## Admin UI

A small web app on the hub for the platform team and repo owners; developers mostly see the PR comments. The first UI design covered Setup, Scans and Who uses this; the screens marked *new* were added in this document.

| Screen | For | What it does |
| --- | --- | --- |
| Setup | Platform team | Git connection, repo list with tracked branch per repo and its review prompt (the yes/no question and URL), model endpoint and keys, Slack / Teams, platform default config. A repo with no review prompt shows a **Recommended review prompt** action that opens the prompt built for its stack, with Copy, Download and the steps to adopt it ([design rationale](design-rationale.md#recommended-review-prompts)) |
| Sign-in | Everyone | Username and password. A person added by an admin gets a temporary password by email and is sent straight to Change password. The first screen on a fresh hub, where the default account is `admin` / `admin` |
| Change password | Everyone | Current and new password with the rules shown beside the field. Forced at the first sign-in, and open to anyone afterwards |
| Users | Admins | Add a person by email with a role, see who exists and who has not signed in yet, change a role, switch an account off or on, send a new temporary password. Needs email set up first |
| Email settings | Admins | Mail server (host, port, security, username, password, from address), saved on the hub, with a button that sends a test message |
| Scans | Platform team | Scan queue and history per repo, detected stack and unsupported parts, brain state (fresh / updating / stale) with the lock owner, retry and rescan buttons, "brain locked" banner |
| Who uses this | Everyone | Search a contract and see who exposes it and who consumes it (direct and transitive), with usage locations and confidence |
| Reviews (new) | Repo owners | PR runs with verdict, findings, brain versions used, overrides and who made them |
| Repo config (new) | Repo owners | Effective config (default + repo file) with the source of each value; validation errors in the repo file |
| Cost estimator (new) | Platform team | Inputs: repos, PRs per day, average diff size, model, GPU type. Output: tokens per review, GPU hours, monthly cost |
| Analytics (new) | Everyone (every signed-in role, over every repo) | Issues caught since inception by confidence, estimated stage, repo and team; would-have-blocked counts; agent quality (see Analytics) |

Stack: React + TypeScript front end, Node.js hub API, accounts held by the hub ([design rationale](design-rationale.md#local-accounts)), roles *admin*, *auditor*, *viewer* (*repo owner* follows with the Reviews and Repo config screens).
