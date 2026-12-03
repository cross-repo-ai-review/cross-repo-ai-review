---
id: react-hooks-rules
version: 1
updatedAt: 2026-11-24
appliesTo:
  - framework:react
  - framework:preact
  - framework:next
category: static
priority: 80
sources:
  - url: https://react.dev/reference/rules/rules-of-hooks
    readAt: 2026-11-24
---
- Flag a Hook (a function named use...) called inside a condition, a loop, after an early return, in an event handler, in a class, in a function passed to useMemo, useReducer or useEffect, or in try/catch.
- Flag a Hook called from a plain function that is neither a component nor a custom Hook.
