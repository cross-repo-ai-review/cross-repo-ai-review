---
id: python-async-handlers
version: 1
updatedAt: 2026-11-24
appliesTo:
  - framework:fastapi
  - framework:starlette
category: static
priority: 68
sources:
  - url: https://fastapi.tiangolo.com/async/
    readAt: 2026-11-24
---
- Flag a call that blocks (a database driver, an HTTP client, a file or sleep call without await) inside an async def handler; declare the handler with plain def or use an async library.
