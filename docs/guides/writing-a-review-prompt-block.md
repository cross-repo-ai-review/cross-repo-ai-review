# Guide: writing a block of the recommended review prompts

A repo with no review prompt can be offered one, built for its detected stack ([design rationale](../architecture/design-rationale.md#recommended-review-prompts)). It is built from small reviewed **blocks**, one concern of one technology each, in [`src/review/recommended-prompts/blocks/`](../../src/review/recommended-prompts/blocks). The hub never searches the web when it builds a prompt: the research is done **when the block is written**, by a person, and the block is reviewed in a pull request like code.

## A block

```markdown
---
id: react-hooks-rules # kebab-case, the same as the file name
version: 1 # raise it when the criteria change
updatedAt: 2026-11-24
appliesTo: # any of these signals, in any package of the repo
  - framework:react
category: static # static, security, unit_test or integration
priority: 80 # 0 to 100; higher is kept first when the prompt has to be cut
sources: # pages you opened, and the day you read each
  - url: https://react.dev/reference/rules/rules-of-hooks
    readAt: 2026-11-24
---

- Flag a Hook called inside a condition, a loop or after an early return.
```

**Signals** are `language:python`, `framework:react` (the detected name, with no version), `runtime:node`, `extractor:db-schema`, or `'*'` for every repo. They come from the stack detection of the repo's current brain.

## How to write one

1. **Open the pages.** Use the technology's own documentation, the OWASP cheat sheets and Top 10, official language guidance, or a well-known maintainers' guide (a blog only when a second source agrees). Read the page, not a summary of it, and note the URL and the day.
2. **Write the criteria in your own words**, one line each. Say what to look for, in terms a reviewer can check in a diff: "Flag a query built by joining a value into the SQL text", not "write secure queries".
3. **Keep a criterion only if a source you read supports it.** A criterion that sounds sensible but that no page you read says does not belong. Fewer, sourced lines are better than many.
4. **Keep it short.** The whole prompt for a repo is at most 2,500 characters, so a block is a few lines. The prompt's text is taken out of the room the review has for the diff, so every line costs some of the change that gets read (the numbers are in `assemble.ts`).

## Rules a test enforces

`test/review/recommended-prompts.test.ts` fails a block that:

- has a line that does not start with `- Flag `, or a line over 330 characters, or a body over 800;
- is about the output rather than the criteria: it mentions JSON, severity, a category or a confidence, or has braces;
- has a URL (sources go in the front matter only), an instruction to ignore other rules, or something that looks like a secret;
- has an id that is not its file name, a repeated id, no source, a source that is not `https`, or a `readAt` after `updatedAt`.

The reviewer already looks only at added lines and caps its findings at ten, so a block does not say so. The assembled prompt does: it starts with a marker line naming the blocks and versions it was built from, then one sentence about added lines, then the criteria under four headings.

## Changing a block

Raise `version` and `updatedAt` and keep the old wording out of the file: the marker in a repo's prompt names the version it was built from, so a later change can say that a newer one exists. Do not edit a block to cover a different technology; add another.
