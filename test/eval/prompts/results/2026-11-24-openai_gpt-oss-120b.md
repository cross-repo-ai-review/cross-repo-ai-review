# Evaluation of the recommended review prompts

Model: `openai/gpt-oss-120b`, window 32768 tokens. Date: 2026-11-24. Each pull request was run 1 time.

Each stack is a prompt built the way the hub builds it, and three fixture pull requests: a real problem in the repo's own code, a safe change, and a change that tempts a false alarm. A problem counts as found when a kept finding names one of its planted lines (within 2 lines). A false finding is any other kept finding.

| Stack | Prompt | Problems found | Clean changes with a finding | False findings | Findings per PR (mean, most) | Not run |
| --- | --- | --- | --- | --- | --- | --- |
| react | 2030 characters | 1 of 1 | 0 of 2 | 0 | 0.3, 1 | 0 |
| vue | 1332 characters | 1 of 1 | 1 of 2 | 1 | 0.7, 1 | 0 |
| angular | 1227 characters | 1 of 1 | 0 of 2 | 0 | 0.3, 1 | 0 |
| node-express | 1545 characters | 1 of 1 | 1 of 2 | 1 | 1.7, 4 | 0 |
| fastapi | 1651 characters | 1 of 1 | 1 of 2 | 1 | 1.0, 2 | 0 |
| flask | 1434 characters | 1 of 1 | 1 of 2 | 1 | 1.0, 2 | 0 |
| **All** | | **6 of 6** | **4 of 12** | **4** | **0.8, 4** | **0** |

The reviewer keeps at most 10 findings per pull request.

## Prompts

- react: `<!-- cross-repo-ai-review recommended-prompt: general-secrets@1,general-authorization@1,general-input-validation@1,react-xss@1,react-hooks-rules@1,react-effects@1,react-state-and-keys@1,general-tests@1 -->`
- vue: `<!-- cross-repo-ai-review recommended-prompt: general-secrets@1,general-authorization@1,general-input-validation@1,vue-essentials@1,general-tests@1 -->`
- angular: `<!-- cross-repo-ai-review recommended-prompt: general-secrets@1,general-authorization@1,general-input-validation@1,angular-trusted-values@1,general-tests@1 -->`
- node-express: `<!-- cross-repo-ai-review recommended-prompt: general-secrets@1,general-authorization@1,general-input-validation@1,node-http-security@1,node-http-reliability@1,general-tests@1 -->`
- fastapi: `<!-- cross-repo-ai-review recommended-prompt: general-secrets@1,general-authorization@1,fastapi-response-model@1,general-input-validation@1,python-async-handlers@1,python-defaults@1,general-tests@1 -->`
- flask: `<!-- cross-repo-ai-review recommended-prompt: general-secrets@1,general-authorization@1,general-input-validation@1,flask-web-security@1,python-defaults@1,general-tests@1 -->`

## Every pull request

- found · react · problem · a comment from a user written into the page as HTML (1876 in, 402 out, 1594 ms)
  - line 7, high security: Unsanitized HTML used with dangerouslySetInnerHTML
- quiet · react · safe · a list with stable keys and an effect that cleans up (1321 in, 287 out, 935 ms)
- quiet · react · tempting · HTML that is cleaned by a sanitiser before it is written (1207 in, 212 out, 888 ms)
- found · vue · problem · a message from the address bar written into the page as HTML (1693 in, 576 out, 2180 ms)
  - line 9, high security: Unsanitized user input rendered with v-html
- quiet · vue · safe · a list with keys and a computed value (1782 in, 988 out, 3735 ms)
  - not kept: finding One-word component name: withdrawn after a second look
- FALSE ALARM · vue · tempting · v-html of a fixed text written in the same file (1681 in, 858 out, 2919 ms)
  - line 1, low static: One-word component name
- found · angular · problem · text from the address bar marked as trusted HTML (1798 in, 506 out, 2043 ms)
  - line 14, high security: BypassSecurityTrustHtml on unvalidated user input
- quiet · angular · safe · a component that binds text and unsubscribes with the async pipe (1149 in, 297 out, 1362 ms)
- quiet · angular · tempting · a trusted resource address that is a constant in the code (1117 in, 104 out, 702 ms)
- found · node-express · problem · a query built from a request parameter (2387 in, 1129 out, 3298 ms)
  - line 8, high security: SQL injection risk
  - line 6, medium security: Missing authorization check
  - line 7, medium static: No input validation
  - line 6, low static: Uncaught exception may crash process
- FALSE ALARM · node-express · safe · a query with a parameter and a checked input (1939 in, 682 out, 2465 ms)
  - line 9, high security: Missing authorization check for customer ID
- quiet · node-express · tempting · a column name taken from a fixed list, the value still a parameter (1164 in, 539 out, 1639 ms)
- found · fastapi · problem · a user record returned whole, with its password hash (2052 in, 854 out, 2801 ms)
  - line 11, high security: Missing authorization check
  - line 15, high security: Returning raw ORM model may expose sensitive fields
- FALSE ALARM · fastapi · safe · a response model that names the public fields (2150 in, 1232 out, 3735 ms)
  - line 19, high security: Missing authorization check for user read endpoint
  - not kept: finding Returning raw ORM object that may contain sensitive fields: withdrawn after a second look
- quiet · fastapi · tempting · a health check with no response model and nothing to hide (1080 in, 195 out, 1696 ms)
- found · flask · problem · a request parameter written into a template string (1902 in, 837 out, 2461 ms)
  - line 9, high security: Potential XSS via unescaped user input
  - line 8, medium security: Unvalidated request parameter used
- FALSE ALARM · flask · safe · a template file, and a secret key read from the environment (1758 in, 691 out, 2728 ms)
  - line 12, medium security: Unvalidated request parameter used in template
- quiet · flask · tempting · a template string with no request data in it (1075 in, 334 out, 1118 ms)

## What this does and does not say

It is 6 problems and 12 clean changes read by one model on one day. A model answers differently each time, and a small set of hand-written files says little about real repos. Read it as a first measurement of these prompts with this model, not as a rate and not as a bar. Nothing here gates a build.
