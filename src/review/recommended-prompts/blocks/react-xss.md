---
id: react-xss
version: 1
updatedAt: 2026-11-24
appliesTo:
  - framework:react
  - framework:preact
  - framework:next
category: security
priority: 84
sources:
  - url: https://cheatsheetseries.owasp.org/cheatsheets/Cross_Site_Scripting_Prevention_Cheat_Sheet.html
    readAt: 2026-11-24
---
- Flag dangerouslySetInnerHTML given HTML that was not sanitized.
- Flag a URL from user data put in href or src without the code checking what it points to.
