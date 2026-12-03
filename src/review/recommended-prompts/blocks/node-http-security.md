---
id: node-http-security
version: 1
updatedAt: 2026-11-24
appliesTo:
  - framework:express
  - framework:nestjs
  - framework:next
category: security
priority: 78
sources:
  - url: https://expressjs.com/en/advanced/best-practice-security.html
    readAt: 2026-11-24
---
- Flag a redirect to a URL taken from the request without checking it is one the app supports.
- Flag a login route with no limit on failed attempts.
- Flag a session cookie that keeps the default name or lacks secure options.
