---
id: node-http-reliability
version: 1
updatedAt: 2026-11-24
appliesTo:
  - framework:express
  - framework:nestjs
category: static
priority: 60
sources:
  - url: https://expressjs.com/en/advanced/best-practice-performance.html
    readAt: 2026-11-24
---
- Flag a synchronous call (file system, crypto, compression) inside a request handler.
- Flag an exception or a failed callback that nothing handles: an uncaught exception ends the process.
