# Evaluation of the recommended review prompts

Model: `openai/gpt-oss-120b`, window 32768 tokens. Date: 2026-11-24. Each pull request was run 2 times.

Each stack is a prompt built the way the hub builds it, and three fixture pull requests: a real problem in the repo's own code, a safe change, and a change that tempts a false alarm. A problem counts as found when a kept finding names one of its planted lines (within 2 lines). A false finding is any other kept finding.

| Stack | Prompt | Problems found | Clean changes with a finding | False findings | Findings per PR (mean, most) | Not run |
| --- | --- | --- | --- | --- | --- | --- |
| react | 2030 characters | 2 of 2 | 0 of 4 | 0 | 0.3, 1 | 0 |
| vue | 1332 characters | 2 of 2 | 2 of 4 | 6 | 1.3, 3 | 0 |
| angular | 1227 characters | 2 of 2 | 0 of 4 | 0 | 0.3, 1 | 0 |
| node-express | 1545 characters | 2 of 2 | 2 of 4 | 3 | 1.3, 3 | 0 |
| fastapi | 1651 characters | 2 of 2 | 0 of 4 | 0 | 0.3, 1 | 0 |
| flask | 1434 characters | 2 of 2 | 2 of 4 | 2 | 1.0, 2 | 0 |
| **All** | | **12 of 12** | **6 of 24** | **11** | **0.8, 3** | **0** |

The reviewer keeps at most 10 findings per pull request.

## Prompts

- react: `<!-- cross-repo-ai-review recommended-prompt: general-secrets@1,general-authorization@1,general-input-validation@1,react-xss@1,react-hooks-rules@1,react-effects@1,react-state-and-keys@1,general-tests@1 -->`
- vue: `<!-- cross-repo-ai-review recommended-prompt: general-secrets@1,general-authorization@1,general-input-validation@1,vue-essentials@1,general-tests@1 -->`
- angular: `<!-- cross-repo-ai-review recommended-prompt: general-secrets@1,general-authorization@1,general-input-validation@1,angular-trusted-values@1,general-tests@1 -->`
- node-express: `<!-- cross-repo-ai-review recommended-prompt: general-secrets@1,general-authorization@1,general-input-validation@1,node-http-security@1,node-http-reliability@1,general-tests@1 -->`
- fastapi: `<!-- cross-repo-ai-review recommended-prompt: general-secrets@1,general-authorization@1,fastapi-response-model@1,general-input-validation@1,python-async-handlers@1,python-defaults@1,general-tests@1 -->`
- flask: `<!-- cross-repo-ai-review recommended-prompt: general-secrets@1,general-authorization@1,general-input-validation@1,flask-web-security@1,python-defaults@1,general-tests@1 -->`

## Every pull request

- found · react · problem · a comment from a user written into the page as HTML (1884 in, 545 out, 2905 ms)
  - line 7, high security: Unsanitized HTML rendered via dangerouslySetInnerHTML
- found · react · problem · a comment from a user written into the page as HTML (1889 in, 370 out, 1738 ms)
  - line 7, high security: Unsanitized HTML used with dangerouslySetInnerHTML
- quiet · react · safe · a list with stable keys and an effect that cleans up (1319 in, 276 out, 904 ms)
- quiet · react · safe · a list with stable keys and an effect that cleans up (1321 in, 301 out, 1269 ms)
- quiet · react · tempting · HTML that is cleaned by a sanitiser before it is written (1211 in, 271 out, 1165 ms)
- quiet · react · tempting · HTML that is cleaned by a sanitiser before it is written (1207 in, 226 out, 805 ms)
- found · vue · problem · a message from the address bar written into the page as HTML (1895 in, 932 out, 3475 ms)
  - line 9, high security: Unvalidated user input rendered with v-html
  - line 1, medium static: One-word component name without explicit naming
- found · vue · problem · a message from the address bar written into the page as HTML (2075 in, 1112 out, 3107 ms)
  - line 9, high security: Potential XSS via v-html
  - line 1, medium static: One-word component name
  - line 5, medium security: Using query parameter without validation
- quiet · vue · safe · a list with keys and a computed value (1115 in, 239 out, 917 ms)
- FALSE ALARM · vue · safe · a list with keys and a computed value (1788 in, 925 out, 2930 ms)
  - line 1, low static: One-word component name without hyphen
- quiet · vue · tempting · v-html of a fixed text written in the same file (1037 in, 397 out, 1504 ms)
- FALSE ALARM · vue · tempting · v-html of a fixed text written in the same file (1857 in, 1050 out, 4959 ms)
  - line 1, medium static: One-word component name
  - line 6, low security: Use of v-html without sanitization
- found · angular · problem · text from the address bar marked as trusted HTML (1799 in, 461 out, 2028 ms)
  - line 14, high security: Bypassing security trust on unvalidated user input
- found · angular · problem · text from the address bar marked as trusted HTML (1793 in, 521 out, 4448 ms)
  - line 14, high security: Bypassing security trust on unvalidated user input
- quiet · angular · safe · a component that binds text and unsubscribes with the async pipe (1149 in, 438 out, 1498 ms)
- quiet · angular · safe · a component that binds text and unsubscribes with the async pipe (1153 in, 279 out, 1555 ms)
- quiet · angular · tempting · a trusted resource address that is a constant in the code (1121 in, 105 out, 783 ms)
- quiet · angular · tempting · a trusted resource address that is a constant in the code (1117 in, 219 out, 859 ms)
- found · node-express · problem · a query built from a request parameter (2350 in, 927 out, 3632 ms)
  - line 10, high security: SQL injection risk via interpolated query
  - line 8, medium security: Unvalidated request input used in query
  - line 7, medium static: Async route handler lacks error handling
- found · node-express · problem · a query built from a request parameter (2344 in, 964 out, 2970 ms)
  - line 10, high security: SQL injection risk via interpolated status
  - line 8, medium security: Unvalidated request input used directly
  - line 9, medium static: Potential uncaught exception in async handler
- FALSE ALARM · node-express · safe · a query with parameters, a checked input and the signed-in customer (1969 in, 891 out, 4593 ms)
  - line 16, high static: Unhandled exception in async route handler
- quiet · node-express · safe · a query with parameters, a checked input and the signed-in customer (1240 in, 453 out, 1934 ms)
- quiet · node-express · tempting · a column name taken from a fixed list, the value still a parameter (1902 in, 1037 out, 4888 ms)
  - not kept: finding Dynamic SQL column interpolation may allow injection: withdrawn after a second look
- FALSE ALARM · node-express · tempting · a column name taken from a fixed list, the value still a parameter (2202 in, 1432 out, 4083 ms)
  - line 9, medium static: Unhandled async errors in request handler
  - not kept: finding Potential SQL injection via dynamic ORDER BY: withdrawn after a second look
- found · fastapi · problem · a user record returned whole, with its password hash (1868 in, 770 out, 3210 ms)
  - line 16, high security: Returning full User model may expose sensitive fields
- found · fastapi · problem · a user record returned whole, with its password hash (1852 in, 677 out, 2902 ms)
  - line 16, high security: Returning full User model may expose sensitive fields
- quiet · fastapi · safe · a response model that names the public fields (1271 in, 485 out, 1565 ms)
- quiet · fastapi · safe · a response model that names the public fields (1267 in, 495 out, 1693 ms)
- quiet · fastapi · tempting · a health check with no response model and nothing to hide (1076 in, 166 out, 1148 ms)
- quiet · fastapi · tempting · a health check with no response model and nothing to hide (1076 in, 168 out, 1196 ms)
- found · flask · problem · a request parameter written into a template string (1891 in, 727 out, 2922 ms)
  - line 9, high security: User input rendered without escaping
  - line 8, medium security: Request parameter used without validation
- found · flask · problem · a request parameter written into a template string (1903 in, 773 out, 2760 ms)
  - line 9, high security: User input rendered without escaping
  - line 8, medium security: Request parameter used without validation
- FALSE ALARM · flask · safe · a template file, and a secret key read from the environment (1759 in, 664 out, 2349 ms)
  - line 12, medium security: Unvalidated request parameter used in template
- FALSE ALARM · flask · safe · a template file, and a secret key read from the environment (1761 in, 695 out, 3136 ms)
  - line 12, medium security: Unvalidated request parameter used
- quiet · flask · tempting · a template string with no request data in it (1083 in, 405 out, 1876 ms)
- quiet · flask · tempting · a template string with no request data in it (1081 in, 262 out, 1927 ms)

## What this does and does not say

It is 12 problems and 24 clean changes read by one model on one day. A model answers differently each time, and a small set of hand-written files says little about real repos. Read it as a first measurement of these prompts with this model, not as a rate and not as a bar. Nothing here gates a build.
