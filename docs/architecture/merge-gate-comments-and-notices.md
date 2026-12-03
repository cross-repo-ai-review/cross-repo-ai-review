## Merge gate, comments and notices

The reviewer always comments on the PR. Blocking the merge is optional and off by default, so teams can see the value in advisory mode first and switch a repo to blocking when they trust it.

### GitHub access (recommended, user's choice)

**What is built (M2, `src/hosts/`).** Git hosts are adapters behind one interface (`GitHostAdapter`: `id`, `assertRepoUrl`, `cloneAccess`, `headOf`), so GitLab and Bitbucket plug in the same way. A repo's `host` names its adapter. GitHub is the first, and with the App stored (see Security, Secrets) it works like this:

- **Per clone, a token of its own.** The adapter signs a short JWT (RS256, minutes long) with the App's private key, finds the App's installation for that repository, and asks GitHub for an installation token that covers only that repository and grants only `contents: read` and `metadata: read`. Nothing the scan does can reach another repo or write anything, even if the token leaked.
- **Kept in memory only.** Tokens are cached until 10 minutes before they expire (the auth library alone would keep one for a fixed 59 minutes whatever GitHub says), never stored, logged or put in an error.
- **A replaced key takes effect within a minute.** The App's credentials are reloaded from the secret store after a short interval, so rotating the key needs no restart.
- **No App stored means anonymous.** Public repos still clone. **An App stored but unusable fails the scan** rather than falling back to anonymous: a missing master key or a key that cannot be opened is an error, never "no App".
- **Failures say what to do.** `GITHUB_APP_NOT_INSTALLED` (install the App on that repository), `GITHUB_APP_AUTH_FAILED` (wrong App id or key, revoked key, missing Contents or Metadata read, or a suspended App), `GITHUB_BRANCH_NOT_FOUND`, and `GITHUB_API_UNAVAILABLE` (down, slow, rate limited). The first three are permanent and go straight to `dead` in the scan queue; the last is retried. Messages carry nothing from the request.
- **Head of a branch.** `headOf` asks the API (as the App when one is stored), so polling and "scan now" need no clone. The answer must be a full commit id.
- **Enterprise Server.** `GITHUB_API_URL=https://HOST/api/v3` points the adapter at it (clones then come from `HOST`, which must also be in `ALLOWED_GIT_HOSTS`).
- **Registration.** The adapter checks a repo's URL when it is registered (`https://<host>/<owner>/<repo>`, also as ssh or scp-like), and clones always use the https form, since a token cannot be used over ssh.

Recommended: a **GitHub App** with read-only access to code and write access only for comments and the check result. It is not tied to a person, its tokens expire after an hour, and it can use the Checks API. The user can choose another mode in Setup. Step by step: [Admin guide: set up the GitHub App](../admin/github-app-setup.md).

| Permission | Level | Why |
| --- | --- | --- |
| Contents | Read | Clone and read code |
| Metadata | Read | Required by GitHub for any repo access |
| Pull requests | Write | Post the summary and inline review comments |
| Checks (App) or Commit statuses (token) | Write | Report the check result (neutral or success in advisory mode, failure in blocking mode). The reviewer asks GitHub for this permission in a token of its own, so an installation that has not accepted it still gets its comments |

No mode grants Contents write, so the reviewer can never push code or merge.

| Mode | When to choose it | Trade-off |
| --- | --- | --- |
| **GitHub App (recommended)** | Most organisations | One org-level install; short-lived tokens; richer check view |
| Fine-grained personal access token | Quick trial, or Apps not allowed | Same scopes, but tied to a person and long-lived; status instead of check run |
| CI step per repo | All write credentials must stay with repo owners | Hub needs only read access; each repo adds a pipeline step that posts the comment and fails the job |

### Advisory and blocking modes

| Mode | Default | What happens on a breaking finding |
| --- | --- | --- |
| **Advisory** | Yes | Comments posted; check result is *neutral* (or *success* with a warning), never *failure*; merge is not blocked |
| **Blocking** | Opt-in per repo | Comments posted; check result is *failure*; with the check marked required in branch protection, the PR cannot merge until fixed or overridden |

- Set with `gate.mode` in the repo file, or for all repos in the platform default. The platform team can also allow or forbid blocking org-wide.
- Blocking takes effect only when the repo admin marks `cross-repo-ai-review` as a required check in branch protection. The UI shows a reminder when a repo is in blocking mode without it.
- While in advisory mode, the Reviews screen shows "would have blocked" counts and how many of those were real breaks, so a team can judge when to switch.

**If the hub can't answer in time.** In blocking mode, a hub or model outage would leave the required check pending and stop every merge. After a set time with no verdict (default 15 minutes), the check posts *neutral* with "not reviewed" (fail-open). Repos can choose fail-closed instead.

### What the PR shows

**Built so far (M3, `src/review/markdown.ts`, `comments.ts`).** The comments are rendered by code from fixed templates; the model only fills the fields of a finding. Every piece of text from scanned code, a PR or a model is escaped first: markdown, HTML and table characters, `@mentions` (a zero-width space after the `@`), `#123` references, and any link (`http`, `https`, `ftp`, `ssh`, `git`), which becomes "[link removed]". Paths and names go in code spans, and snippets in fenced blocks whose fence is longer than any backtick run inside, so content cannot close it. The summary starts with a hidden marker so the next push finds it and edits it in place, each inline comment carries its finding's fingerprint, bodies are cut under 60,000 characters, and tables show 50 rows and say how many more. Each verdict has a word and an icon. A fix for this repo is a `suggestion` block; fixes for other repos go in the summary, grouped by repo. 

**Posting the summary (M3, `src/hosts/github/publisher.ts`).** A host adapter can have a `publisher`; GitHub's is built on the same App credentials as the clone. For each post it mints a token for that one repository with **Pull requests: write** and **Metadata: read**, and nothing else (no Contents), so the reviewer still cannot push or merge; a clone token stays read-only. It lists the PR's comments (up to 2,000), picks the one **this App made** (`performed_via_github_app.id`) that starts with the marker, and edits it only if the text changed; otherwise it creates one. A comment from a person that starts with the marker is never edited. Posting needs the App (`GITHUB_APP_REQUIRED`); an App whose owner has not accepted the new permission fails with a message naming it; a missing PR is `GITHUB_PR_NOT_FOUND`; rate limits and outages are `GITHUB_API_UNAVAILABLE` and are retried. Existing installations must accept the added permission. 

**Posting inline comments (M3, `publishInline`).** GitHub refuses a comment on a line that is not in the PR's diff, so the publisher lists the PR's files, reads each file's patch and works out which lines of the new file (added and unchanged) and of the old file (removed and unchanged) are in a hunk. A finding about a contract the PR removed is anchored on the old side (`provider.side: "base"`, set by the deterministic findings) and gets no suggestion block; every other finding is on the new side. A finding outside the diff, in a file the PR did not change, or in a file with no patch (binary or too large) is not placed and stays in the summary, with one exception: a contract is declared in one place and changed in another (a federation module is declared in a config file, but its exports are listed in an entry file, which is what a PR edits). The contract's signature names that entry file, and when the declaration is not in the diff the comment goes on the first line the PR changed in that file (a removed line on the old side, an added line on the new). The finding's own location is not changed, so the evidence check still holds it to the declaration. New comments go in one review (one notification) at the head commit; comments this App placed on an earlier push are found by their marker among its own review comments (recognised by their author, the App's bot account `<slug>[bot]`: GitHub sets no app on a review comment, unlike a conversation comment, which carries `performed_via_github_app`) and edited in place only when the text changed, and a comment from anyone else with the same marker is ignored. 

**Comments that are out of date (M3, `retireInline`, `retirement` in `comments.ts`).** A finding that an earlier push reported and this one does not (a break the author fixed, a note a second look withdrew) must not stay on the PR looking current. After posting, the executor offers the App's own inline comments to `retirement`, which edits each one whose finding is not in this run's findings: its first line (the finding marker) is kept, so the comment is still found if the finding comes back, and the rest becomes "**No longer reported** in the latest review (commit …). It is kept here for the history." with the old text folded under "What this comment said". Nothing is deleted, so replies stay; only comments written by the App's bot are touched, a comment already retired is not edited again, and the scan's own findings are always judged. **The repo reviewer's comments** (marked `repo-review`) are retired only by a run in which the repo review ran: a run whose model was refused or failed says nothing about them. Failing to edit an old comment is logged and does not fail the review; GitHub being down is retried with the job.

**The issue list in the summary (`src/review/issues.ts`, `Findings.ledgerFor`).** The summary carries an **Open issues** table, under the changed contracts and above the affected repos: each issue with the review that found it (`Review 1`, `🆕 New, found in review 3`, or `🔁 Reopened in review 4 (first found in review 1)`) and how many uses it affects. A review is a head commit of the PR, so a retry or a rerun of the same head is the same review, and nothing is called new in review 1. Issues that earlier reviews had and this one does not are in a fold, **Fixed issues**, with the commit and the review that saw them gone, newest first, at most 30 with a count of the older ones. They are worked out from the newest earlier record of each fingerprint, so an issue that came back is open and reopened, not fixed, and a fixed one stays listed in the reviews after. A repo-review note is only called fixed in a review where the repo review ran. A run with no review number (one from before this) shows no list and reads as it did. The check's summary says how many issues are open, how many of those are new or reopened, and how many are fixed; its title does not change. Step 4 makes the inline comments follow the same lifecycle.

**Inline comments follow the lifecycle (`planInline`, `renderInline`, `retirement` in `comments.ts`).** A comment is found again and edited in place by its fingerprint marker, as before. What changed: a comment for an issue that is new after the first review begins with `_🆕 New, found in review N._`, and one that came back begins with `_🔁 Reopened in review N (first found in review F)._`; an issue from an earlier review says nothing, so its comment reads as it did. When a later review no longer finds the issue, its comment is edited to `**✅ Fixed in `abc1234`** (review N)`, with what it said kept under a fold (a run without a review number keeps the older "No longer reported" wording). At most **10** are placed per review, the most severe first and in order among equals, and the summary says "placed for the 10 most severe of 14 findings"; the rest are only in the summary. The setting `review.inlineComments` (platform value, repo file `comments.inline`, admin override for the repo) can be `disabled`: no inline comment is created, the ones already placed are still kept up to date (edited when their issue is fixed or comes back, never deleted), and the summary says the repo turned them off. A setting that cannot be read leaves them on. The summary comment is posted in every case.

**Posting the check run (M3, `setCheck`, `src/review/check.ts`).** The check is named `cross-repo-ai-review`, the name an admin marks as required. It is created on the PR's head commit, or the App's own run of that name on that commit is updated (a retried job never makes a second, and an identical result writes nothing); a run of the same name made by anyone else is never touched. It uses a token with **Checks: write** and Metadata read only. In advisory mode it is *queued* while the run waits for the brain, *in progress* while it reviews, then *success* when nothing is hit, *neutral* with the verdict and counts when something is, and *neutral* "not reviewed" with the reason when the review could not finish. It is never *failure* in advisory mode. Blocking mode (failure result, `failOn`, the fail-open timeout) is M5. Not built yet: the review worker calling the publisher, which will also store each `githubCommentId`. Existing installations must accept the added Checks permission; until they do, comments still work and the check fails with a message naming it.

- **Summary comment** (updated in place on each push): verdict, mode (advisory or blocking), changed contracts, a table of affected repos (repo, file, verdict, owner), in-repo findings by severity, and the brain versions used.
- **Inline comments** on the provider lines, each with the suggested fix for this repo as plain, labelled code. It is never a GitHub `suggestion` block: that block replaces the lines it is placed on with one click, and the comment sits on the contract's declaration, so a model's unchecked snippet would be one click from overwriting the provider's code. Range-aware suggestions, where the model names the exact lines it replaces and code checks them against the diff, can come later.
- **Consumer fixes** shown as snippets in the summary, grouped by consumer repo, since inline comments can only target this PR's files.
- **Check result:** *pending* while waiting for the brain or running, then pass, neutral or fail depending on the mode.

### Blocking policy (applies only in blocking mode; defaults, overridable per repo)

| Finding | Default | Override |
| --- | --- | --- |
| Breaks a consumer now (verified or high confidence) | Fail | Label `cross-repo-ack` added by someone with write or admin access to the repo (asked of GitHub when the label is added); who and what the check would have been are recorded in the audit log |
| Breaks on upgrade (consumer pinned to older version) | Pass, warn in summary | — |
| At risk (low confidence, dynamic usage) | Pass, warn | Repo can choose fail |
| In-repo finding from the review prompt, high severity (only when a prompt is set) | Fail | Per repo policy |
| Brain could not be refreshed | Fail with reason, or use last good version | Per repo setting |

### Notices to consumer owners

When a PR would break a consumer, the owning team of each consumer repo gets a message on **Slack or Microsoft Teams** (a channel set per repo in the hub), linking the PR and the affected files. Messages are batched per PR and sanitised (no @mentions or links from repo content). Sent in both modes.

**Built (M4, [design rationale](design-rationale.md#notice-channels-per-repo), `src/notices/`, API 0.53.0).** An admin sets the Slack or Teams channel of each repo on the repo (`PUT /api/v1/repos/{repoId}/notice-channel`: a webhook address, stored encrypted, never returned, on the service's own hosts only). After a review is posted, each repo that the PR **breaks now** and that has a channel is told, once per PR head (`notice_log`), on its own channel, and a failure never touches the review. The channel is not in the repo's file and not in the environment. The Setup screen is in the UI repository.
