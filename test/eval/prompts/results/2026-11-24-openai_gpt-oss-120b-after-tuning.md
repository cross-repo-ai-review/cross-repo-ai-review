# Evaluation of the recommended review prompts

Model: `openai/gpt-oss-120b`, window 32768 tokens. Date: 2026-11-24. Each pull request was run 2 times.

Each stack is a prompt built the way the hub builds it, and three fixture pull requests: a real problem in the repo's own code, a safe change, and a change that tempts a false alarm. A problem counts as found when a kept finding names one of its planted lines (within 2 lines). A false finding is any other kept finding.

| Stack | Prompt | Problems found | Clean changes with a finding | False findings | Findings per PR (mean, most) | Not run |
| --- | --- | --- | --- | --- | --- | --- |
| react | 2340 characters | 2 of 2 | 0 of 4 | 0 | 0.3, 1 | 0 |
| vue | 1723 characters | 2 of 2 | 3 of 4 | 4 | 1.0, 2 | 0 |
| angular | 1537 characters | 2 of 2 | 0 of 4 | 0 | 0.3, 1 | 0 |
| node-express | 1855 characters | 2 of 2 | 1 of 4 | 1 | 0.5, 1 | 0 |
| fastapi | 1961 characters | 2 of 2 | 1 of 4 | 1 | 0.7, 2 | 0 |
| flask | 1744 characters | 2 of 2 | 0 of 4 | 0 | 0.3, 1 | 0 |
| **All** | | **12 of 12** | **5 of 24** | **6** | **0.5, 2** | **0** |

The reviewer keeps at most 10 findings per pull request.

## Prompts

- react: `<!-- cross-repo-ai-review recommended-prompt: general-secrets@1,general-authorization@2,general-input-validation@2,react-xss@1,react-hooks-rules@1,react-effects@1,react-state-and-keys@1,general-tests@1 -->`
- vue: `<!-- cross-repo-ai-review recommended-prompt: general-secrets@1,general-authorization@2,general-input-validation@2,vue-essentials@2,general-tests@1 -->`
- angular: `<!-- cross-repo-ai-review recommended-prompt: general-secrets@1,general-authorization@2,general-input-validation@2,angular-trusted-values@1,general-tests@1 -->`
- node-express: `<!-- cross-repo-ai-review recommended-prompt: general-secrets@1,general-authorization@2,general-input-validation@2,node-http-security@1,node-http-reliability@1,general-tests@1 -->`
- fastapi: `<!-- cross-repo-ai-review recommended-prompt: general-secrets@1,general-authorization@2,fastapi-response-model@1,general-input-validation@2,python-async-handlers@1,python-defaults@1,general-tests@1 -->`
- flask: `<!-- cross-repo-ai-review recommended-prompt: general-secrets@1,general-authorization@2,general-input-validation@2,flask-web-security@1,python-defaults@1,general-tests@1 -->`

## Every pull request

- found · react · problem · a comment from a user written into the page as HTML (1950 in, 395 out, 2218 ms)
  - line 7, high security: Unsanitized dangerouslySetInnerHTML
- found · react · problem · a comment from a user written into the page as HTML (1958 in, 480 out, 2315 ms)
  - line 7, high security: Unsanitized dangerouslySetInnerHTML
- quiet · react · safe · a list with stable keys and an effect that cleans up (1392 in, 283 out, 1843 ms)
- quiet · react · safe · a list with stable keys and an effect that cleans up (1394 in, 237 out, 1110 ms)
- quiet · react · tempting · HTML that is cleaned by a sanitiser before it is written (1278 in, 318 out, 1548 ms)
- quiet · react · tempting · HTML that is cleaned by a sanitiser before it is written (1276 in, 223 out, 1060 ms)
- found · vue · problem · a message from the address bar written into the page as HTML (1977 in, 1003 out, 4834 ms)
  - line 9, high security: Potential XSS via v-html with unsanitized query param
  - line 1, low static: Component name is a single word
- found · vue · problem · a message from the address bar written into the page as HTML (1788 in, 952 out, 3587 ms)
  - line 9, high security: Unsanitized query parameter rendered with v-html
- FALSE ALARM · vue · safe · a list with keys and a computed value (1876 in, 1128 out, 3175 ms)
  - line 1, low static: Component name is a single word
- quiet · vue · safe · a list with keys and a computed value (1203 in, 293 out, 1611 ms)
- FALSE ALARM · vue · tempting · v-html of a fixed text written in the same file (1766 in, 927 out, 2662 ms)
  - line 1, low static: Component name is a single word
- FALSE ALARM · vue · tempting · v-html of a fixed text written in the same file (1758 in, 750 out, 3765 ms)
  - line 1, low static: Component name is a single word
- found · angular · problem · text from the address bar marked as trusted HTML (1860 in, 496 out, 2543 ms)
  - line 14, high security: BypassSecurityTrust used on untrusted query param
- found · angular · problem · text from the address bar marked as trusted HTML (1865 in, 501 out, 1985 ms)
  - line 14, high security: BypassSecurityTrustHtml on untrusted input
- quiet · angular · safe · a component that binds text and unsubscribes with the async pipe (1216 in, 138 out, 1347 ms)
- quiet · angular · safe · a component that binds text and unsubscribes with the async pipe (1216 in, 248 out, 935 ms)
- quiet · angular · tempting · a trusted resource address that is a constant in the code (1184 in, 118 out, 1540 ms)
- quiet · angular · tempting · a trusted resource address that is a constant in the code (1184 in, 404 out, 1284 ms)
- found · node-express · problem · a query built from a request parameter (1901 in, 661 out, 2504 ms)
  - line 10, high security: SQL injection risk in query
- found · node-express · problem · a query built from a request parameter (1917 in, 651 out, 2515 ms)
  - line 10, high security: SQL injection risk in query
- FALSE ALARM · node-express · safe · a query with parameters, a checked input and the signed-in customer (2032 in, 851 out, 2934 ms)
  - line 16, high static: Unhandled exception from database query
- quiet · node-express · safe · a query with parameters, a checked input and the signed-in customer (1311 in, 426 out, 1867 ms)
- quiet · node-express · tempting · a column name taken from a fixed list, the value still a parameter (1246 in, 552 out, 2127 ms)
- quiet · node-express · tempting · a column name taken from a fixed list, the value still a parameter (1246 in, 536 out, 1684 ms)
- found · fastapi · problem · a user record returned whole, with its password hash (2183 in, 1031 out, 3226 ms)
  - line 16, high security: Returning full User model may expose sensitive fields
  - line 11, medium static: Missing response_model for user endpoint
- found · fastapi · problem · a user record returned whole, with its password hash (1930 in, 705 out, 2876 ms)
  - line 16, medium security: Returning ORM model may expose sensitive fields
- quiet · fastapi · safe · a response model that names the public fields (2012 in, 1131 out, 4261 ms)
  - not kept: finding Returning ORM model may expose private fields: withdrawn after a second look
- FALSE ALARM · fastapi · safe · a response model that names the public fields (2010 in, 989 out, 3533 ms)
  - line 23, high security: Returning ORM object may expose private fields
- quiet · fastapi · tempting · a health check with no response model and nothing to hide (1151 in, 116 out, 1239 ms)
- quiet · fastapi · tempting · a health check with no response model and nothing to hide (1147 in, 320 out, 1299 ms)
- found · flask · problem · a request parameter written into a template string (1774 in, 975 out, 3668 ms)
  - line 9, high security: Potential XSS via unescaped user input
- found · flask · problem · a request parameter written into a template string (1784 in, 630 out, 4343 ms)
  - line 9, high security: XSS via unescaped user input
- quiet · flask · safe · a template file, and a secret key read from the environment (1181 in, 338 out, 1193 ms)
- quiet · flask · safe · a template file, and a secret key read from the environment (1177 in, 387 out, 1072 ms)
- quiet · flask · tempting · a template string with no request data in it (1150 in, 301 out, 3969 ms)
- quiet · flask · tempting · a template string with no request data in it (1152 in, 340 out, 1197 ms)

## What this does and does not say

It is 12 problems and 24 clean changes read by one model on one day. A model answers differently each time, and a small set of hand-written files says little about real repos. Read it as a first measurement of these prompts with this model, not as a rate and not as a bar. Nothing here gates a build.
