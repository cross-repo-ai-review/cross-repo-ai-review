# Evaluation of the recommended review prompts

This answers one question with numbers instead of opinion: when the repo reviewer reads a pull request against a prompt the hub built for a stack, does it find the real problem, and how often does it raise a false alarm?

## How it works

- `cases.ts` has six stacks (React, Vue, Angular, Node with Express, FastAPI, Flask). Each has the stack profile the hub's detection would give, and three fixture pull requests, each one new file: **a real problem** in the repo's own code, **a safe change**, and **a change that tempts a false alarm** (it looks like the problem and is not).
- The prompt for each stack is built by the hub's own assembler from the real blocks, so a change to a block changes the measurement.
- The repo reviewer (`reviewRepo`, the same step a review runs) reads each file as a new-file patch. A problem is **found** when a kept finding names a planted line (within 2 lines). Any other kept finding is **false**. A finding on a safe or tempting change is always false.
- The reviewer keeps at most 10 findings per pull request. The report shows the mean and the most.

## Running it

```bash
pnpm eval:prompts --model qwen2.5-coder:7b --runs 3 --write
```

It needs a model that speaks the OpenAI API (Ollama by default, `--base-url` to change it). `--external` marks an endpoint outside the network: the cases are synthetic code, so nothing real leaves. `--pause auto` reads the provider's own count of tokens left from each answer and waits only when the next run might not fit, which is much faster than a fixed pause. `--pause <seconds>` waits that long between runs, for a hosted free tier that limits tokens per minute (a refused call shows as "not run" in the report, never as a miss). `--only <stack id>` runs one stack, `--label <text>` is added to the saved file's name, and `--write` saves the report and its data in `results/`.

It never changes the exit code and nothing gates a build on it: a model answers differently every time.

## Reading the results

The first measurement in `results/` is the **baseline**. No bar has been agreed, so nothing is called good or bad against it. Later runs are compared with it, with the same model, and a change to a block is judged by whether its stack's numbers move. Eighteen hand-written files say little about real repos: claim nothing beyond what a run shows.

When you add a stack or a case, keep the problem free of hints in the code (no comments that say what is wrong), plant a text that appears in the file once, and add a safe and a tempting case with it. `prompts.test.ts` checks these rules.
