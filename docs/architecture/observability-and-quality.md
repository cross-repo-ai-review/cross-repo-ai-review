## Observability and quality

The measure of success is breaks caught before merge without blocking good PRs, so quality metrics sit next to uptime.

| Metric | Definition | Starting target (to confirm in pilot) |
| --- | --- | --- |
| Cross-repo catch rate | Breaks flagged before merge ÷ all cross-repo breaks found later | > 80% |
| False block rate | Failed checks overridden or proven wrong ÷ failed checks | < 10% |
| Comment acceptance | Findings fixed or marked useful ÷ findings posted | > 60% |
| Brain freshness | Time from push on tracked branch to brain `fresh` | p95 < 10 min |
| Time to verdict | PR event to check result | p50 < 5 min, p95 < 15 min |
| Pending due to lock | Reviews that waited on a brain update | Track; investigate if > 5% |

Per extractor and version, every scan records the files read, the duration, the problems and the mix of `high` and `possible` results, so a regression after an extractor or framework upgrade shows up as a metric change before anyone reports it.

Evaluation: a golden set of past PRs that broke a consumer, plus seeded breaking changes (remove a prop, rename an API field, drop a column) injected into copies of real repos. Every model, prompt or extractor change is replayed against it before release.

The offline part exists as `test/golden/`: synthetic PRs over in-memory repo trees (npm, Module Federation, Vue, Angular, several PRs at once, stacked PRs), each with the verdict and the consumer sites it must name, run through the real review executor with only GitHub faked. `pnpm eval:golden` (and the `review` test group) prints every PR and three rates. **Catch rate**: breaks flagged (verdict other than safe) with every expected `repo:path` site named, over all breaks; at least 90%. **False-block rate**: PRs the default blocking policy (only `breaks-now`) would fail but that should not be blocked, over all PRs that should not be blocked; at most 10%. **False-alarm rate**: safe PRs that got any finding or a verdict other than safe, over safe PRs; reported, no threshold. A case marked `knownGap` is reported but does not fail; the test fails when it starts passing, so the note gets removed.

`pnpm eval:golden --model <name>` also replays four in-repo review cases (two files with a planted problem at a known line, two clean files) through the repo reviewer with a real OpenAI-compatible model (Ollama by default; `--base-url`, `--window`, `--max-output`, `--api-key-env`, `--external`). It prints, per case, the findings, the answers code did not keep and why (such as withdrawn after the second look), the tokens and the time, then how many planted problems were named within two lines and how many clean files got no finding. A model's answers vary, so the replay is for reading, never a gate, and is not part of `pnpm test` or CI. One OpenTelemetry trace per run links every tool call and model call.
