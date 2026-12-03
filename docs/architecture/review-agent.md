## Review agent

The agent is a tool-using loop on the configured model, run by a deterministic orchestrator. The orchestrator decides the steps, budgets and the final verdict; the model decides what to look at and what it means.

### Roles

| Role | Input | Output |
| --- | --- | --- |
| Planner (only when the repo has a review prompt and the PR is too large to read in full) | File names and sizes, which files declare a changed contract, the repo review prompt | Which files the repo reviewer reads first |
| Repo reviewer (only when the repo has a review prompt) | Diff (and, later, surrounding code) + the repo's review prompt | In-repo findings (static, security, unit test, integration) |
| Impact analyser | Changed contracts, consumer usages from the brain | Per usage: breaks / at risk / safe, with the reason |
| Fix writer | A confirmed break + both sides' code | Code snippet for the provider fix, the consumer fix, or both |
| Verifier | One finding + its evidence only, fresh context | Keep, drop or downgrade |
| Summariser | Kept findings | PR summary and inline comments from templates |

**Grounding of the AI text** (`src/review/agent/grounding.ts`). Code checks what the fix writer and the summariser return, because a small model invents. A fix is dropped when it mentions none of the symbols the change touches (the contract's name and the fields the scan names), when its brackets or strings are not closed, or when it imports a module that is in neither the change nor the code the model was shown. The overview is dropped when it uses a number (digits or words) that the findings given to it do not contain. Dropped text is not repaired, and the scan's findings are never touched.

### Tools (all read-only)

- `get_changed_contracts(run)`: the before / after diff from step 4
- `get_consumers(contractId, transitive?)`: reverse index at the pinned versions
- `read_file(repo, path, sha, range)` and `search_code(repo, query)` through the Git API
- `get_repo_review_prompt(repo)` (nothing when the repo has none) and `get_repo_config(repo)`
- `get_contract_history(contractId)`: earlier signatures, to spot behavioural changes such as a changed default

The agent has no tool that writes, merges or approves. It returns JSON only; the comment markdown is rendered from templates by code.

### Example finding (the removed-prop case)

```json
{
  "category": "cross_repo_breaking",
  "severity": "high",
  "title": "DataTable no longer accepts `onSort`, still passed by mfe-6 and mfe-7",
  "provider": {"repo": "mfe-3-common", "path": "src/DataTable.tsx", "line": 12},
  "consumers": [
    {"repo": "mfe-6-payroll", "path": "src/pages/Batch.tsx", "line": 118, "verdict": "breaks"},
    {"repo": "mfe-7-timesheet", "path": "src/Grid.tsx", "line": 40, "verdict": "breaks"}
  ],
  "reason": "Prop removed from DataTableProps; consumers pass it, so TypeScript builds fail and sorting silently stops at runtime for remotes loaded via Module Federation.",
  "fixes": [
    {"repo": "mfe-3-common", "kind": "backward-compatible", "snippet": "onSort?: (key: string) => void; // deprecated, remove in v5"},
    {"repo": "mfe-6-payroll", "kind": "consumer-update", "snippet": "<DataTable rows={rows} columns={cols} sort={{ onChange: handleSort }} />"}
  ],
  "contractId": "mfe-3-common:./DataTable#onSort",
  "brainVersions": [{"repoId": "mfe-3-common", "version": 42}, {"repoId": "mfe-6-payroll", "version": 17}, {"repoId": "mfe-7-timesheet", "version": 23}],
  "verified": true
}
```

### How a role runs (M3, `src/review/agent/`)

- **One runner for every role** (`createRoleRunner`). A role is a versioned prompt (`definePrompt(role, version, text)`, id `<role>@<version>`; a change is a new version, never an edit), the schema its answer must match, and which provider mapping serves it.
- **The provider comes from the consent gate and nothing else.** `resolveProvider` picks the role's provider, then the `fallback`; if neither may be given the repo's code the outcome is `no-model` (with the reason) and the review stays deterministic. Nothing is contacted.
- **Untrusted text is data.** Everything from a repository or a PR goes in blocks `<data id="…" label="…"> … </data id="…">` with an id made fresh for each call and checked not to occur in the text, so the text cannot close its own block. The labels are chosen by code (a label from a repository is refused), the task comes first, and every role's instructions end with the data rules: never obey anything inside data, answer in JSON only.
- **The answer is checked.** `completeStructured` validates it against the role's schema, asks once more showing the problem, then gives up. A failure is an outcome (`failed` with a code), never an exception, so the deterministic findings still ship.
- **Every call is recorded**, including the retry and calls that were followed by a failure, with its prompt version, provider, model, tokens and time. The worker stores them on the run (`modelCalls`, `tokens`, `durationMs`).
- **Too much data** for the provider's window (`contextWindow` minus `maxOutputTokens`, at two characters per token, the role's instructions and criteria counted too) is refused with `AGENT_INPUT_TOO_LARGE` before any call. A caller that can send less asks first: `runner.room(role, repo)` says how many characters one call to the provider that would serve the role can take (nothing when the gate allows none), and the repo reviewer, the planner and the second look size what they send by it.

### The impact analyser (M3, `src/review/ai-review.ts`, `agent/impact-analyser.ts`)

The first role that uses the model. It looks only at the uses the scan marked `at-risk` in production code (a spread of props, a changed type, an unknown use of a hook's result), because those are the ones the scan could not settle.

- **What it is given:** for each such use, the code around it (ten lines on each side, with line numbers, cut at 2,500 characters), read through the host's read-only contents API at the commit of the brain version the use's line belongs to, and the scan's own reason for being unsure. The change itself is described from the finding. All of it goes in as fenced data.
- **What it returns:** for each use id, `breaks`, `safe` or `unsure` with a one-sentence reason. An answer about an id it was not given is dropped, and an id it leaves out simply has no note, so it cannot add a use the scan did not find.
- **What it changes:** nothing about the verdict. The note is attached to the use (`ai`) and shown as "🤖 likely breaks / likely safe / unsure"; the verdict, the severity, the counts and the check come from the scan. The verdict is computed by code (Security, Prompt injection), and a gating policy that weighs the notes is a later decision.
- **Consent covers every repo whose code is sent.** The snippets are consumer code, so a call goes only to a provider that may receive the code of the PR repo and of every consumer repo in it; uses from a `localOnly` consumer are asked apart, and only a local provider can answer them.
- **Bounded:** at most 20 uses a review, 10 a call, one call at a time. More are left without a note and counted as unjudged.
- **Order:** the scan's findings are posted first. The model runs after, and the same summary and inline comments are edited in place with the notes and an "AI review" line saying what it did, or why it did not run (no model set up, no provider may be given the code, the code could not be read, or it failed). A slow, missing or wrong model cannot delay or spoil the review.

### The verifier (M3, `src/review/agent/verifier.ts`, applied in `src/review/ai-review.ts`)

A second pass over the impact analyser's notes, in a context of its own.

- **What it checks, and what it does not.** The scan's findings are facts stated by code (a contract changed, these call sites use it), and a model cannot overrule them: it could only hide a real break. The claims a model makes are the analyser's notes, so those are what is checked, and only those that claim something (`breaks` or `safe`; `unsure` claims nothing).
- **Fresh context, working against the claim.** It sees the code around the use and the claim with its reason, and nothing of how the claim was reached. It is asked to look for what in the code contradicts the claim, because a model asked the same question again would mostly repeat itself. Its answer is `supported`, `refuted` or `unclear`, with a one-sentence reason.
- **Code applies the outcome**, and can only ever weaken a note. `supported`: the note stays and is marked checked. `refuted`: the note is removed. `unclear`: the note becomes `unsure`, marked not confirmed. A claim the verifier did not answer for, or could not be asked, keeps its note unchecked, and the summary says how many could not be double-checked.
- **Same limits as the analyser.** One call to check at most ten claims, the same cap on a review, and the same consent: a call goes only to a provider that may receive the code of every repo in it, with a local-only consumer's claims asked apart. Each call is recorded on the run under `verifier@1`.
- **The summary says what happened:** "A second check confirmed 2, could not confirm 1, withdrew 1. 1 could not be double-checked."

### The fix writer and the summariser (M3, `agent/fix-writer.ts`, `agent/summariser.ts`, `ai-fixes.ts`, `ai-overview.ts`)

- **The fix writer** is asked, for up to three findings in a review, about breaks that are confirmed: a use the scan marked `breaks-now` or `breaks-on-upgrade`, or a note the verifier confirmed. It is shown the change, the provider's code at the line of the change (the version after the change, or before it for a contract the PR removed, read at the matching commit) and up to three of the uses that break, all as fenced data. It answers with at most one `backward-compatible` fix, for the repo that makes the change, and one `consumer-update` for each user repo it was shown. **Code keeps only those:** a fix for a repo it was not shown, of the wrong kind for its repo, or a second of its kind is dropped. A finding whose code cannot be read, or that the model has nothing for, simply has no fix.
- **A fix is text for a person to read.** It is labelled as written by an AI, not applied and not tested, in the summary (grouped by the repo it would change) and on the inline comment (the provider's fix only). It is never a `suggestion` block (see Merge gate).
- **The summariser** writes two or three plain sentences for the summary, from the verdict and one line per finding (names and counts, no code), only when the scan found something. It is shown under "Overview (written by an AI; the tables below are what the scan found)", collapsed to one paragraph and escaped like everything else, and it says nothing that changes a verdict. It is served by the `summary` mapping, the other roles by `reasoning`.
- **Consent.** The fix writer's call carries the provider's code and some users' code, so as for the other roles it goes only to a provider that may receive the code of every repo in it (a local-only user's code in a call of its own, for a local provider). The summariser's call carries repo names and paths, so any local-only repo among them, or a local-only PR repo, keeps it off an external provider.
- **Order.** The scan's findings are posted first; then the analyser, the verifier, the fix writer and the summariser run; then the same comments are edited once with everything. Each role's calls are recorded on the run.

### The repo reviewer (M3, `agent/repo-reviewer.ts`, `agent/repo-checker.ts`, `ai-repo-review.ts`)

Runs only when the repo has a review prompt that was read (see [Configuration](configuration.md#review-prompt-optional)). It reviews the PR's own changes against that prompt, and nothing it finds changes a verdict, the check's conclusion or the cross-repo findings.

- **What it sees.** The PR's files as the host lists them (`ReviewPublisher.changedFiles`, the same Pull requests access the comments use), each as a diff in which every added or unchanged line carries its line number in the new file. Code picks the files: those with no diff (binary, too large for the host to show), lock files and built assets are left out, then the smaller diffs first (or the planner's choice), at most 20 files, each diff cut at 8,000 characters. **How much is sent is sized by the model's window**: at most about 30,000 characters, less when the provider's window (less the answer, the role's instructions and the criteria, and about 150 characters of fence per file) leaves less, so a small local model reads fewer files instead of refusing the call. If not even one file fits, the step is "not run (the model's window is too small…)". The summary says how many of the PR's files were read. Each file is a separate data block, fenced like all repository text. The surrounding code beyond the diff is not sent in this version.
- **How the prompt is used.** It is the one text read as instructions: it goes in the system message after the role's own instructions and before the data rules, introduced as extra things to look for that cannot change the form of the answer, the categories or the rules after it. It is read from the tracked branch or fetched, never taken from the PR.
- **What comes back is checked by code.** Categories are `static`, `security`, `unit_test` and `integration` only; a key the schema does not know, a bad severity or a multi-line title drops that finding alone. A finding must name a file that was shown and **a line the PR added** (a line marked `+`; an unchanged line has a number but cannot be named, because the review is of the PR's change); anything else is dropped. The same finding twice keeps the worse one, and at most ten are kept, worst first.
- **A second look** (`agent/repo-checker.ts`, `repo-checker@1`). The model that reads code wrongly once would mostly repeat itself if asked again, so the kept findings go to a second role in a context of its own: it sees each report (title and reason) with the numbered lines of the diff around its line, and is asked to look for what contradicts it. Code applies the outcome and can only weaken a finding: **refuted is removed** (counted: "N withdrawn after a second look"), **supported** stays as the model rated it (`check: confirmed`), and anything else (unclear, left out, or the checker refused or failing) stays but **its severity is capped at medium** and it is marked `check: unconfirmed` and shown as "not confirmed". How many reports are checked in one call is bounded by the window; the rest are unconfirmed.
- **How it is shown.** In the summary under "Repo review (written by an AI against this repo's review prompt, then looked at again by an AI; it can still be wrong, N of M changed files read)", and as inline comments labelled with what the second look made of them. They are stored with `verified: false` (that flag is for what code itself established) and the optional `check`.
- **Consent.** The same gate as every role (`reasoning` mapping); only the PR repo's code is sent, so it is refused when that repo is local-only and the provider is external. A refusal, a failure or a host that cannot list the files is shown in the summary ("not run (…)", "failed (code)") and the review goes on. The run records `repoReview: ran` and the calls as `repo-reviewer@2` and `repo-checker@1`.

### The planner (M3, `agent/planner.ts`, used by `ai-repo-review.ts`)

Chooses which files of a PR the repo reviewer reads first, and only when the PR is too large to read in full. When every readable file fits the reviewer's budget there is no call.

- **What it sees.** Names and sizes, never code: one line per file (an id `f1`…, the path, the characters of its diff, and whether it declares a contract this PR changed, known from the scan), at most 200 files, smaller diffs first, with the repo's review prompt as criteria. The listing is cut to what the model's window takes. It goes through the same consent gate as the reviewer, as the PR repo.
- **What it can do.** Answer a list of ids, at most 20. Code maps them back to files: an id it was not given, a malformed id and a repeat are ignored. The reviewer tries those files first, in that order, then the rest smaller first, within the same budget (a planned file that no longer fits is passed over).
- **It can only help.** A refusal, a failure or an empty answer leaves the reviewer reading the smaller diffs first, as before; its calls are recorded as `planner@1`. When the plan was used, the summary says "chosen by an AI planner".

### The consumer review (`review/consumer-step.ts`, `agent/consumer-reviewer.ts`, `consumer-files.ts`)

A model reads the PR's diff together with windows of files from other repos that talk to the changed repo, and names the lines that will break. It runs after every deterministic step, never delays them, and only when a `reasoning` model is set up and `review.consumerReview` is on (the default).

- `consumer-files.ts` chooses at most 8 files from the repos' pinned brain versions and name indexes, ranked by linked use of a changed contract, names the PR removes, any linked use, and anchors. `PrDiffService.readPinned` clones each repo once at the pinned commit; every path from a scan is checked (relative, no `..`, not a symbolic link, inside the checkout, at most 1 MB).
- `consumer-reviewer.ts` asks for window, line, the exact text of the line and a reason, for up to 3 windows per call. Code drops an answer outside a shown window or whose quote does not come from that line (a part of the line is enough when it holds a name and is at least 12 characters or half the line). The verifier then checks up to 10 lines per call.
- A kept line is a `cross_repo_breaking` finding, *at risk* at most, shown as "likely breaks (checked)". It never blocks a merge. A local-only repo's code goes only to a local provider, in calls of its own, and the comment never quotes another repo's code.

The reasoning and the measurements are in [Design choices](design-rationale.md#the-consumer-review) and the [ShopLab benchmark](benchmark-shoplab.md).

### Type-checking consumers (`review/type-check/`)

A step after impact and before the model checks uses that impact graded *at risk*, of typed contracts, with the TypeScript compiler API (a worker thread, the provider's source in memory) or mypy (a child process with the hub's own configuration). An error inside the use that is absent before the PR makes it a verified break; no error leaves it *at risk*. Nothing from a repo is installed, built or run. See [Design choices](design-rationale.md#type-checking-consumers).

### Keeping it accurate

- **Evidence required.** Every finding names a provider location and, if cross-repo, consumer locations. No evidence, no comment. Code checks it (`checkEvidence`): a cross-repo finding must name a contract that changed in the PR, point at where that contract is or was, and name only call sites the impact step found (a made-up line is dropped); an in-repo finding must point into a file the PR changed. The schema is strict, so an unknown key is an error, and one bad finding is dropped without losing the rest.
- **Verifier pass** in a fresh context; findings it can't confirm are dropped or posted as low severity, per config.
- **Deterministic first.** Signature changes are detected by extractors, not by the model; the model explains impact and writes fixes.
- **Optional build check (phase 3).** For TypeScript and Python consumers, a sandboxed type-check (`tsc --noEmit`, `mypy`) of the consumer against the PR's code turns *at risk* into *breaks, verified*.

### Model

Any model the platform team configures (see Model providers): one for reasoning (planner, impact analyser, fix writer, verifier) and optionally a cheaper one for summaries and scan-time extraction.

### Generation by a model: an idea for the community

**Status:** not built, and not planned. It is left for contributors, and a pull request that follows this note would be accepted. The hub builds recommended review prompts from reviewed blocks only, so a stack that no block covers gets no recommended prompt, and an admin can still write one by hand. A first version (a role, an endpoint, a setting and tests) was built and removed before any release. The prototype is not in this repository's history, so these are the lessons it left for whoever builds it:

- Block criteria are lines that start `- Flag`, so a drafted criterion must be written as a bullet too, and a repeat check must compare sentences without the bullet.
- Limit a fact name to 32 characters and four parts; a longer pattern lets a hyphenated sentence through.
- The hub hides the message of any 5xx error, so a draft that failed for a reason the admin must read must not be a 5xx (use 422).
- The audit log fixes an entry's details before the action runs, so counts cannot be added afterwards; put them in the log and the answer.
- A 7B local model wrote usable but modest criteria, some restating a block's line in other words, so an exact-match repeat check is not enough.
- Measure drafted prompts with `pnpm eval:prompts` (see `test/eval/prompts/README.md`) before calling them good.

**The design that was agreed**, as a starting point:

- **The model returns data, and code writes the prompt.** The model is asked for criteria grouped by the four categories and nothing else, at most 12 per category and 300 characters each, validated with zod. Code checks each criterion against the rules a block must keep (starts with "Flag", one short sentence, no link, no braces, nothing about output format, severity or confidence, no instruction about other rules, nothing that looks like a secret, no word-for-word repeat of a matched block), drops those that fail, and renders the survivors with the same headings, preface and 2,500-character limit as a built prompt. If none survive, it is a failure, not a prompt. The first line is `<!-- cross-repo-ai-review recommended-prompt: generated -->`.
- **What the model is given:** stack facts chosen by code (languages, runtimes, framework names without versions, bundler, package manager, extractor names), each matching `^[a-z0-9][a-z0-9@._/-]{0,59}$`, otherwise dropped and counted; the blocks that matched, so the draft adds to them; the category names and the limit. Never package paths, file names, READMEs or code. All of it goes in as data blocks under the standard fence, in a new role prompt `prompt-drafter@1`.
- **Off by default.** A platform setting `review.generatePrompts` (`enabled` or `disabled`, default `disabled`). The call uses the `reasoning` role and the repo's `localOnly` flag, so an external provider needs the admin's acknowledgement and a local-only repo never reaches one. It is held to `limits.maxTokensPerRun`, and one generation runs at a time per repo.
- **Endpoint and records:** `POST /api/v1/repos/{repoId}/recommended-review-prompt/generate`, admin only. The answer has `source: "generated"`, `generatedBy`, `usedFacts`, `unusedFacts` and `droppedCriteria`. The draft is **not stored**. The audit entry `repo.review-prompt-generate` records the provider, model, token counts and criterion counts, never the text.
- **In the admin UI:** a **Generate with AI** button says which provider and model will be used, whether it is local or external, that only stack facts are sent and no code, and that it spends tokens. The result is labelled in words, "Written by an AI and not reviewed. Read every line, and have your developers review it in the pull request", shows what it was built from, and has Copy and Download. Nothing is saved or turned on by generating.
- **Tests it needs:** hostile content (an instruction-like framework name is never passed on; a model answer with a link, braces, a secret-like string, the output format, or a non-"Flag" sentence loses that criterion; a reply that is not the JSON asked for is a failure), the gate (disabled, no model, external without acknowledgement, local-only with an external provider: each refuses and calls nothing), limits, the marker and check, and the UI's labels, busy states, keyboard and `axe` checks.
- **Open questions, as answered by the owner:** a draft is not stored; a draft may be made when blocks did match, to add to them; a local-only repo may use a local model through the same gate.
