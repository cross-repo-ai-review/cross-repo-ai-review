---
id: general-authorization
version: 2
updatedAt: 2026-11-24
appliesTo:
  - '*'
category: security
priority: 88
sources:
  - url: https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html
    readAt: 2026-11-24
---
- Flag a new route or action that reads or changes a record by an id taken from the request, when the lines shown do not check that the caller may use that record. A sign-in check alone is not that check, and an id taken from the signed-in session needs none.
- Flag a check done only for some entry points, or one that allows access when no rule matched.
- Flag a valid id or role taken as proof of permission.
