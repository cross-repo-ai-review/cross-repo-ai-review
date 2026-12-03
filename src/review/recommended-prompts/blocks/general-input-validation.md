---
id: general-input-validation
version: 2
updatedAt: 2026-11-24
appliesTo:
  - '*'
category: security
priority: 85
sources:
  - url: https://cheatsheetseries.owasp.org/cheatsheets/Input_Validation_Cheat_Sheet.html
    readAt: 2026-11-24
---
- Flag request data that reaches a query, a command, a file path, a redirect, a template string or stored data before it is checked against what the code accepts (type, length, allowed values, nested items). Data only sent back in a response or shown through an escaping template is not flagged.
- Flag validation that tries to spot bad values (a deny list) instead of stating the allowed ones.
