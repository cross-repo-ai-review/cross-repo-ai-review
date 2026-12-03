# ShopLab benchmark

How well does the review catch a pull request that breaks another repo? ShopLab is the project's answer: a set of connected repos with pull requests whose breaks were written down first, and a scorer that compares what the review says with that answer.

**Read this before the numbers:** ShopLab was built by the project. The hold-out half was kept blind (nobody who tuned the agent saw its answers), which is why its numbers are the ones to quote, but it is 19 pull requests, so every figure has a wide interval. These are measurements of one alpha, not a guarantee.

## The set

- **A fictional shop split into about twenty repos** (front ends, services, shared libraries) in a GitHub organisation made for the purpose. Each benchmark pull request changes one repo.
- **The answer key** lists, for each pull request, whether it breaks another repo, where (the file and line of each *site*), and what verdict is right. The key is written by hand and kept outside the agent's reach. It is not published, so the set cannot be tuned against.
- **Three groups of pull requests:** an early development set (v1.0), a second development set (v1.1, 10 pull requests) used while building, and a **hold-out** (19 pull requests, a different shop domain) that was run only at the end, against a frozen protocol.
- **A separate grader.** The agent never sees a key. A different person or process scores each run, and reports only headline numbers for the hold-out.

## What is measured

| Metric | Meaning |
| --- | --- |
| Verdict accuracy | The review's verdict (breaks now, breaks on upgrade, at risk, safe) equals the key's, over all pull requests |
| PR recall | Of the pull requests that break something, the share the review flags at all |
| Site recall | Of the key's break sites, the share the review points at (file and line) |
| Hard-site recall | The same, for the sites the key marks as hard to find (no extractor models the use) |
| Site precision | Of the sites the review reports, the share the key lists |
| Safe-PR quiet rate | Of the pull requests that break nothing, the share the review leaves quiet |
| Evidence validity | Of the evidence the review cites, the share that is real (the file and line exist and say what is claimed) |

Targets for a release-ready reviewer were set before the runs: verdict accuracy 85%, PR recall 90%, site recall 80%, hard-site recall 60%, precision 85%, quiet rate 90%, evidence validity 98%.

## Hold-out results

Three configurations, all on the same agent code, each run three times. The table gives the median with the minimum and maximum in brackets.

- **A, scan only.** No model. Everything comes from the code scan.
- **B, a small local model.** `qwen2.5-coder` 7B on Ollama, in all the model roles.
- **C, a strong hosted model.** Claude Sonnet 5.5, through the coding-agent CLI provider, with the consumer review's findings counted as *at risk*.

| Metric | Target | A: scan | B: Ollama 7B | C: Sonnet 5.5 |
| --- | --- | --- | --- | --- |
| PR recall | 90% | 44% | 33% (33–44) | **89%** (78–89) |
| Site recall | 80% | 33% | 19% (19–33) | **64%** (58–67) |
| Hard-site recall | 60% | 46% | 46% | **62%** (62–62) |
| Site precision | 85% | 55% | 41% (41–55) | **77%** (70–85) |
| Safe-PR quiet rate | 90% | 80% | 80% | 80% (80–80) |
| Verdict accuracy | 85% | 26% | 26% | **42%** (42–42) |
| Evidence validity | 98% | 100% | 100% | 100% |
| Tokens | | 0 | 275K | 817K (813–832K) |

95% bootstrap intervals (10,000 resamples of the 19 pull requests), from the median run of C: site recall 39–89%, precision 68–100%, verdict accuracy 21–63%, PR recall 62–100%.

**Paired against the scan alone (C minus A, median of three, with the range):**

| Metric | Difference | 95% interval |
| --- | --- | --- |
| PR recall | +44 points (+33 to +44) | +12 to +80 |
| Site recall | +31 points (+25 to +33) | +12 to +53 |
| Precision | +23 points (+15 to +31) | −9 to +55 |
| Verdict accuracy | +16 points (+16 to +16) | 0 to +32 |

**What it says.**

- With a strong model the review finds most pull requests that break another repo (89%) and about two thirds of the places, and it meets the hard-site target. A small local model did **no better than the scan alone**, and in two of three runs did worse. It reached the scan's numbers in one run and fell below in the other two.
- Everything it cites is real (evidence validity 100% in every configuration). Code checks each quote and each line; the model cannot invent one.
- It is **not yet accurate about the verdict** (42%) and it still misses a third of the sites. Treat the verdicts as advisory, and read the findings.
- One in four reported places is not a real break (precision 77%), and the quiet rate on safe pull requests is 80%, below the 90% target.
- Only one target is met. This is an alpha: the numbers are the starting point, not the finish.

**Use a stronger model for better results.** The scan finds what it can model; the model step finds the rest, and its quality sets how much. On a development set, the consumer review scored as follows with three different models (grader's totals, 10 pull requests):

| Model | Site recall | Precision |
| --- | --- | --- |
| `qwen2.5-coder` 14B, local | 27% | 44% |
| `gpt-oss-120b`, hosted | 33% | 56% |
| Claude Sonnet 5.5, hosted | 43% | 93% |

Other models have not been measured. Choosing a model also means choosing where code goes: a hosted model sees the files it reads (see the consent rules in [Design choices](design-rationale.md#the-consumer-review)).

## How the review got here (development sets)

The development sets guided the build, so their numbers are not evidence of how it copes with an unknown codebase. They show what each step was worth.

| Step | Measured effect |
| --- | --- |
| Scan only (v1.0) | 45% PR recall |
| Scan only (v1.1, harder) | 20% PR recall, 13% site recall |
| A plain text search for removed names (the grep baseline) | 95% PR recall, 93% site recall, **7% precision**: it finds the breaks and a great deal else |
| Wider parsing, five extractor changes | No change on either set |
| Model on the uses the scan already found | No verdict changed |
| Searching other repos for removed names | PR recall 20% to 40%, but 1 of 8 places real; precision, quiet rate and verdict accuracy fell. Now information only |
| **Consumer review** (a model reads the files of repos that call the changed one) | Site recall 13% to 27% to 33% to 43% across the models in the table above |

### The name search

The search was built because the grep baseline showed that most breaks are sitting in names. It raised the share of breaking pull requests flagged, but nearly all its places were wrong, and graded precision dropped from 33% to 25%. Our own evaluation sets, where it kept 100% precision, did not predict this. It is now listed under *May also be affected* and changes nothing else.

### The consumer review

A model reads the diff together with windows of the other repos' files that talk to the changed repo. Code chooses the files, checks that every quoted line is real, and requires a second look to support each claim. The ceiling matters: if the right file is never chosen, no model can find the break. With 8 files read, the chosen windows hold 63% of the key sites on v1.1 (73% with 16 files), so the file choice, and not only the model, limits recall.

On the v1.1 development set, with Claude Sonnet 5.5 and three runs, the median was: PR recall 100%, site recall 43%, hard-site recall 20%, precision 93%, quiet rate 100%, verdict accuracy 50%, evidence validity 100%.

Two changes that looked better on a single pull request were measured and dropped: checking one claim at a time lowered site recall in every paired run, and reading more files is still being measured.

## Run it yourself

The benchmark runner and the guide are in the repository: [Running the ShopLab benchmark](../guides/running-the-shoplab-benchmark.md). `pnpm bench:run` replays the pull requests against the scan, with a model if you give one (`--provider ollama|anthropic|claude-cli`). The ShopLab answer keys are not part of the repository, so the scorer is run by whoever holds them; the runner's output files say what the review reported.

## Limits of these numbers

- A small set: 19 hold-out pull requests, so a single pull request moves a metric by five points.
- Built by the project, in one domain (a shop). A different codebase may behave differently.
- One agent version and, for the model rows, one run each of three models on the development set.
- Not measured: false-block rate in blocking mode on real repositories over real weeks (no pilot has been run), cost per review, and models other than those listed.
