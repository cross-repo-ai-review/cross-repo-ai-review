---
id: sql-injection
version: 1
updatedAt: 2026-11-24
appliesTo:
  - extractor:db-schema
  - framework:sqlalchemy
  - framework:prisma
  - framework:django
category: security
priority: 92
sources:
  - url: https://cheatsheetseries.owasp.org/cheatsheets/SQL_Injection_Prevention_Cheat_Sheet.html
    readAt: 2026-11-24
---
- Flag a query built by joining or formatting a value into the SQL text instead of binding it as a parameter, also in an ORM raw-query call.
- Flag a table, column or sort order taken from the request instead of chosen from a fixed list.
