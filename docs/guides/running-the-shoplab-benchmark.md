# Running the ShopLab benchmark

The ShopLab benchmark (a set of about twenty repos with planted pull requests and hidden answer keys) measures how well the review finds what a pull request breaks in other repos. This is how to run the agent side. The benchmark's own `RUNNING.md` is the contract, and this guide follows it.

## What `pnpm bench:run` does

It is the **offline replay** (the benchmark design's mode 1, the only one that produces published numbers):

1. Reads only the work directory that the benchmark's `npm run materialize -- --out <dir>` writes: each repo at its pinned baseline under `repos/<repo>/`, and per PR `prs/<id>/request.json` and `prs/<id>/diff.patch`.
2. Scans every repo, with the same scanner the hub uses, into a fresh brain held in memory. Nothing is carried over from an earlier run, and the hub's database is not used.
3. Replays each PR as a review, step for step as the real review does it (`review/pr-diff.ts`, `review/executor.ts`):
   - scans the PR's repo with the PR's patch applied, and diffs its contracts against the baseline;
   - judges the impact of every changed contract on the other repos' uses (npm ranges are judged against the version the PR leaves);
   - links the uses the PR adds against the other repos, and finds a use of something its provider does not expose, which makes the verdict at least `at-risk`.
4. Writes one result per PR (`<id>.json`: `verdict`, `sites`, `coverageGaps`, `cost`) and a `run.json` (agent commit and whether the tree was clean, mode, model, benchmark version, extractor versions, and for each PR how many sites came from a changed contract and how many from a new use).

No model is called, so the numbers are repeatable and `cost.tokens` is 0. Nothing is posted to GitHub: there are no comments and no checks.

```bash
cd ../shoplab-bench && npm run materialize -- --out /tmp/shoplab-work   # the benchmark's own command
cd ../cross-repo-ai-review
pnpm bench:run --work /tmp/shoplab-work --out ./results --benchmark-version 1.0 --run-id my-run
```

`--only A-01,B-02` runs some PRs, and `--run-id` names the folder (it is created under `--out` and never overwritten by another run id).

## Running with a model

Add `--provider` and `--model` and the product's own AI review also runs on the uses the scan was unsure about (*at risk*): the impact analyser judges each one, and a second look at the code supports or refutes the judgement, with the same prompts, schemas and consent gate as a real review. The fixes and the overview are written too, so the token cost is what a real review spends.

```bash
# A local model (Ollama's OpenAI-compatible address is the default; --base-url changes it)
pnpm bench:run --work /tmp/shoplab-work --out ./results --run-id local-qwen --provider ollama --model qwen2.5-coder:14b

# Claude. This sends the code of the work directory to an outside service, so it needs --allow-external
# and the key in the environment (never on the command line)
ANTHROPIC_API_KEY=... pnpm bench:run --work /tmp/shoplab-work --out ./results --run-id sonnet --provider anthropic --model claude-sonnet-5-5 --allow-external

# Groq, also an outside service. Its free plan allows 8,000 tokens a minute, so every call is sized to
# fit (an 8,000-token window, as for a small local model) and a 429 waits as long as Groq says
GROQ_API_KEY=... pnpm bench:run --work /tmp/shoplab-work --out ./results --run-id groq --provider groq --model openai/gpt-oss-120b --allow-external
```

**Groq's daily limit.** The free plan also allows 200,000 tokens a day for `gpt-oss-120b`, and one run of 19 PRs needs about 200,000 to 290,000. When Groq answers 429, the run waits as long as Groq's `retry-after` says, for the daily limit too: at most 3 hours a wait, and 24 hours of waits in one call. A wait over a minute is printed, with the time it ends. Each attempt has its own 2-minute timeout, and the waits do not count against it. So a run can take more than a day: keep the machine awake and on power (`caffeinate -i` on a Mac), and do not use the same key for anything else meanwhile.

**Claude Code with your own login (`--provider claude-cli`).** Asks Claude through the `claude` CLI in headless mode, signed in with your Claude account, so no API key is needed: `pnpm bench:run … --provider claude-cli --model claude-sonnet-5-5 --allow-external`. It is the product's `agent-cli` provider: each call is a fresh process with every tool, hook, setting file and MCP server switched off, in an empty folder, so the model sees only the prompt. A key in the environment is never passed to it. Code goes to Anthropic, hence `--allow-external`. The calls count against your plan's usage limits (shared with anything else you use Claude for). When the CLI cannot answer a call, whatever its words (a usage limit among them), the call waits 1, 2, 4 … minutes (at most 30 a wait, 12 hours a call) and asks again, printing each wait with the CLI's reason; once one call has used up its 12 hours, later calls are not waited for. **A run with failed model calls is not clean:** each PR with one gets a warning in `run.json` naming the reason, and the run exits with code 3 (its results are still written). Token counts include Claude Code's own instructions, a few thousand tokens a call. One v1.1 PR takes about 15 seconds.

**What changes the result.** The product's verdicts stay what the scan computed, and a run with a model asks what a reader of the notes would conclude. A note counts only when the second look supports it: an *at risk* use judged *breaking* is counted as a break (and so makes the PR a `break`), and one judged *safe* is dropped from the sites. A note that is unsure, refuted or not checked changes nothing. `run.json` says the mode and the model, the tokens of every call, and for each PR how many uses the notes turned into breaks and how many they dropped (`noteEffects`), so the grader and the analysis can tell the model's part from the scan's. `cost.tokens` and `cost.toolCalls` count the model's calls.

**The repo reviewer runs too.** With a model, the product's repo reviewer reads each PR's changes, as it does on a real PR. The benchmark has no review prompt of its own, so each repo gets the product's **recommended prompt** for its detected stack ([design rationale](../architecture/design-rationale.md#recommended-review-prompts)), the one an admin accepts on setup. No text is written for the benchmark. Its findings are sites in the PR's own repo, as the PR comment lists them, and the verdict stays the scan's, as in the product, where an in-repo finding reaches only the gate. `run.json` lists, for each PR, what the step did and the blocks of its prompt (`repoReviews`), and how many sites came from it (`siteSources.<id>.repoReview`), so its effect on precision can be seen. Its calls count in `cost`. Owner's choices, 27 November 2026.

**Where breaks are lost (`funnel` in `run.json`).** For every PR, and in total, the run counts its contract changes by severity and sorts each breaking or risky change into one of three groups:
- `noConsumers`: no other repo has a linked use of it. The linking lost the use, or nothing uses it.
- `linkedNotHit`: it has linked uses, but no impact rule judged any of them hit. The rules missed it, or it is truly safe.
- `hit`: at least one use was judged hit.

The first two are also counted by contract kind. No answer key is read, so the funnel shows where recall can be lost before anyone scores the run.

**The name search is information only.** In the product its places never change the verdict, so the replay leaves them out. With `--name-search` it reports them as sites, counted in `siteSources.<id>.nameSearch`, still without changing the verdict, so their precision can be graded on its own. `run.json`'s `mode` says which run is which.

**Sites in the PR's own repo quote the baseline.** The scorer checks a site's text against the pinned baseline. So a site in the PR's own repo (a missing use, a use mismatch, a repo-reviewer note) is reported where the baseline has that same line, nearest the head line number. A line the PR adds has no baseline place: it still counts for the verdict and in `siteSources`, but it is not reported as a site.

**The consumer review runs in every model run.** The model reads the PR's diff with windows of the chosen files (`--candidate-files`, 8 by default). The lines it keeps, after the quote check and the second look, are sites, counted in `siteSources.<id>.consumerReview`, with what each step kept under `consumerReviews` in `run.json`. They change the verdict only with `--consumer-at-risk`, which matches the rule the review follows (point 6): pass it unless you are comparing with a run made without it. Expect about 6 minutes per PR with a 14b model on a laptop.

**Ceiling mode (`--candidates`).** Every file the consumer review would give a model is reported with its reading windows, as sites every 10 lines, which the scorer's ±5 lines turns into the whole window. The grader's **site recall** on such a run is the most the consumer review could ever find. Precision means nothing in this mode, and `run.json` says so in `mode`, with the files and reasons under `candidates`. Two flags vary what is read: `--candidate-files <n>` (8 by default) and `--whole-files <lines>` (read a chosen file whole when it is no longer than that).

## The rules that keep the number honest

- **The run never reads the answer keys** and never reads GitHub PR pages or comments. It reads the work directory only. Score it with the benchmark's `validate-run` and `score`, which are the grader's job.
- **Do not tune to the dev PRs.** A change that helps one benchmark PR and nothing else inflates the dev score and does not help on the hold-out set. Build general capabilities, test them on your own fixtures, and use the benchmark to measure.
- **Reruns add a folder.** Old results are never overwritten, so progress is visible over time.
- Official numbers are the median of three runs. The deterministic replay gives the same result every time, so the three agree.

## What it does not do yet

- `coverageGaps` is always empty: it does not say that a consumer repo exists but is not registered (the benchmark's category I).
- Only direct consumers are listed, not consumers of consumers.
- Without a model, the repo reviewer does not run, so a change that is only a behaviour change, or a bug inside one repo, comes out as `safe`. With a model its findings are sites, but they never change the verdict.
- The model only judges uses the scan marked *at risk* (at most 20 a PR). A break the scan did not find at all is not found by the model.

The test of the replay is `test/eval/bench-run.test.ts`, which builds a small work directory the way `materialize` does and checks the verdicts and sites.
