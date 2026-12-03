---
id: flask-web-security
version: 1
updatedAt: 2026-11-24
appliesTo:
  - framework:flask
category: security
priority: 76
sources:
  - url: https://flask.palletsprojects.com/en/stable/web-security/
    readAt: 2026-11-24
---
- Flag user data marked safe or built into HTML by hand, which turns off Jinja escaping.
- Flag a state-changing route that relies on a login cookie and has no CSRF protection.
