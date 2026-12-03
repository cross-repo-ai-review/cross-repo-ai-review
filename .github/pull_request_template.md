## What and why

<!-- What changed, and the issue it fixes or the roadmap item it implements. -->

## How it was tested

<!-- Commands run and their results. -->

## Not tested

<!-- What you did not verify, and why. "Nothing" is a valid answer only if it is true. -->

## Definition of done

See [CLAUDE.md, section 5](https://github.com/cross-repo-ai-review/cross-repo-ai-review/blob/main/CLAUDE.md#5-definition-of-done).

- [ ] I opened or commented on an issue first for anything bigger than a small fix.
- [ ] It does what the issue says and nothing more.
- [ ] Types check, lint and format pass, and there are no new warnings.
- [ ] Tests for the new behaviour and for the failure paths are added, and the full suite passes.
- [ ] No secrets, tokens or customer code are in the diff, logs or fixtures.
- [ ] Inputs are validated and errors are typed; no unhandled promise or empty `catch`.
- [ ] Database queries are indexed and bounded; jobs are idempotent.
- [ ] Docs updated (README, architecture, OpenAPI, `.env.example`) where behaviour or config changed.
- [ ] **Backend:** the OpenAPI spec is regenerated and any breaking change is called out.
- [ ] **UI:** checked at 360, 768, 1024 and 1440 px, in light and dark theme, with keyboard only.
- [ ] A short entry is added to `CHANGELOG.md` under *Unreleased* when users can see the change.
