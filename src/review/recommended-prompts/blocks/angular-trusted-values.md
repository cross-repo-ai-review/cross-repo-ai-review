---
id: angular-trusted-values
version: 1
updatedAt: 2026-11-24
appliesTo:
  - framework:angular
category: security
priority: 82
sources:
  - url: https://angular.dev/best-practices/security
    readAt: 2026-11-24
---
- Flag a bypassSecurityTrust call on a value that comes from a user, a URL or a server response, not one the code builds and has checked itself.
