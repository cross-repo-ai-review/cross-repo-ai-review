## Model providers

The model is bring-your-own. The platform team adds one or more providers in Setup and maps each agent role to one; the engine is not tied to any vendor. During development the reference provider is Claude through the Anthropic API, with a local Ollama model as the second tested option.

### Supported provider types (v1)

| Provider type | Examples | Base URL | Auth |
| --- | --- | --- | --- |
| Local, OpenAI-compatible | Ollama, vLLM, LM Studio | `http://<host>:11434/v1` (Ollama), `http://<host>:8000/v1` (vLLM) | None, or a bearer token |
| Anthropic API | Claude models | `https://api.anthropic.com` | `x-api-key` header + `anthropic-version` header |
| OpenAI API | GPT models | `https://api.openai.com/v1` | Bearer token |
| Azure OpenAI | GPT models in your Azure tenant | `https://<resource>.openai.azure.com` | `api-key` header + API version + deployment name |
| AWS Bedrock | Claude and other models in your AWS account | Regional endpoint | IAM role or access keys + region |
| OpenAI-compatible gateway | LiteLLM, OpenRouter, an internal AI gateway | Gateway URL | Bearer token |
| Agent CLI (delegated agent) | Cursor CLI, Claude Code headless | None: the hub runs the CLI in a worker or the repo's CI step | The product's API key (e.g. `CURSOR_API_KEY`); the hub hands it the review prompt (when the repo has one) plus the cross-repo context from the brain |

**About company AI accounts.** ChatGPT and Claude.ai chat subscriptions do not give another app API access; use an API key from the provider's developer platform, a cloud deployment, or a local model. Coding-agent products are different: Cursor's CLI runs headless in CI with a `CURSOR_API_KEY` from the Cursor dashboard ([Cursor docs](https://cursor.com/docs/cli/github-actions.md)), and Claude Code has a similar headless mode. These are agents, not raw model APIs, so they plug in as the *agent CLI* provider type above.

**Data location is always the user's choice.** In Setup, each provider is marked local or external. When an external provider is added, the admin is asked explicitly whether code may leave the network, and repos can still be marked local-only. The hub itself is always self-hosted.

**How an agent CLI gets the cross-repo context.** The hub runs the CLI in an isolated job with the PR checkout plus a context file: the repo's review prompt (when it has one), the changed contracts, each affected consumer usage with a code snippet, and the JSON schema for findings. Later, the agent can query the brain's MCP server instead. The agent returns findings as JSON; the hub validates them, renders the comments and posts them, so the agent never holds a GitHub write token.

**Built so far (M3, `src/providers/`).** The `ModelProvider` interface (`complete`, `testConnection`), the config schema, `completeStructured` (JSON checked against a zod schema, one retry with the problem shown, then `PROVIDER_OUTPUT_INVALID` so the caller falls back to deterministic findings) the OpenAI-compatible adapter, the agent CLI adapter (Claude Code headless: no tools, hooks, skills, MCP servers or settings files, an empty temporary directory, a filtered environment, never a shell; the prompt goes in on stdin; repo access for the review agent comes with the roles) and the Anthropic adapter (it has no JSON mode, so it asks for JSON in the system prompt and relies on the schema check and retry). Calls use plain `fetch` with a time limit, an 8 MB answer limit and no redirects; errors carry the status and a short reason, never a key or the prompt. Every result reports tokens and time. The connection test checks auth (model list), that the model is listed, and a JSON round trip with tokens per second; the tool-call check comes with tool calling. Not built yet: tool calling, the agent CLI with repo access, and storing providers.

**Built so far: stored settings and the consent gate (M3, `src/providers/settings.ts`, `gate.ts`).** Providers live in the `providers` collection and their credentials in the encrypted `secrets` collection (`provider-<name>`, write-only). The rules, enforced in code:

- **External needs an acknowledgement.** Adding a provider marked `external` is refused unless the admin explicitly acknowledges that code will leave the network; who and when are recorded on the provider.
- **No editing, so no quiet redirect.** A provider's fields cannot be changed after it is added. Pointing an acknowledged provider at another URL would send code somewhere nobody agreed to, so the way to change one is to remove it and add it again, and acknowledge again.
- **A repo can be `localOnly`.** Its code never goes to an external provider.
- **The gate, `resolveProvider(role, repo)`.** A provider may receive a repo's code only if it is enabled and is either local, or external with an acknowledgement and the repo is not `localOnly`. The role's provider is tried first, then the `fallback`; if neither may, the answer is "no model" and the review stays deterministic-only. Every use of a model must go through it.
- **Removal is blocked while a role uses the provider.**
- **It covers every repo whose code is sent.** A call that carries a consumer repo's code (the impact analyser reads the code around a use) is allowed only for a provider that may receive the code of the PR repo and of each consumer repo in it, so a `localOnly` consumer's code never goes to an external provider.

**The `pnpm providers` CLI** (`src/providers/cli.ts`, run by `scripts/providers.ts`), used until the admin API and Setup screen exist:

```text
pnpm providers add --file ./provider.json [--credential-file ./key.txt] [--acknowledge-external]
pnpm providers list | test <name> | enable <name> | disable <name> | remove <name>
pnpm providers roles show | roles set [--reasoning <n>] [--summary <n>] [--extraction <n>] [--fallback <n>]
pnpm providers repo local-only <repoId> on|off
```

`provider.json` holds the name and the connection fields only; a `credential` or `acknowledgeExternal` inside it is refused so a key never lands in a file that is shared or committed. The key is read from `--credential-file` and never printed. `--acknowledge-external` is the admin agreeing that code may leave the network and is required for an `external` provider; the person is recorded as `cli:<os user>`. `roles set` replaces the whole mapping, so a role left out is cleared. `test` runs the connection test and, for an external provider, says first that it sends a short test prompt and no repository code. Unknown options and wrong arguments are errors, never ignored.

**The REST endpoints** (API 0.17.0, listed in [The brain](the-brain.md)) do the same for the Setup screen: `GET`/`POST /providers`, `PATCH`/`DELETE /providers/{name}`, `POST /providers/{name}/test`, `GET`/`PUT /provider-roles`, and `localOnly` on `PATCH /repos/{repoId}`. Reads are open to any signed-in role, changes to the admin role (CSRF-checked for a session), and every change is audited under the signed-in person, who is also the one recorded as having acknowledged an external provider. The key is never returned, logged or written into an audit entry.

Not built yet: any role that calls a model.

### Fields the platform team fills in

| Field | Example | Required | Why |
| --- | --- | --- | --- |
| Name | `local-ollama` | Yes | Referenced by the role mapping |
| Provider type | `openai-compatible`, `anthropic`, `azure-openai`, `bedrock` | Yes | Picks the client and auth format |
| Base URL | `http://gpu-box.internal:11434/v1` | Yes (not for Bedrock) | Where requests go |
| Credential | API key, bearer token, IAM role, or none | Yes | Stored encrypted, write-only in the UI |
| Model id | As the provider lists it | Yes | The model to call |
| API version / deployment | Azure `api-version` + deployment; Anthropic version header | Provider-specific | Required by those APIs |
| Region | `ap-south-1` | Bedrock only | Endpoint and data location |
| Context window (tokens) | `32000` | Yes | The agent sizes what it sends to fit |
| Max output tokens | `4096` | Yes | Room for findings and fix snippets |
| Supports tool calling | yes / no | Yes | The agent loop uses tool calls; without them the hub runs a plan-then-fetch mode |
| Supports JSON output | yes / no | Yes | Findings must be valid JSON; otherwise the hub validates and retries |
| Temperature | `0` | Default 0 | Repeatable results |
| Timeout (seconds) | `120` | Default | Local GPUs can be slow |
| Max concurrent requests | `2` | Yes | A single local GPU serves few requests at once |
| Rate limits | Requests and tokens per minute | Provider APIs | Stay under account limits |
| Pricing | Per 1M input / output tokens, or GPU cost per hour | Optional | Feeds the cost estimator |
| Data location | `local` or `external` | Yes | External needs admin acknowledgement; repos marked local-only never go to it |
| Network | Proxy URL, custom CA certificate | Optional | Corporate networks |

### Role mapping

```yaml
models:
  providers:
    - name: local-ollama
      type: openai-compatible
      baseUrl: http://gpu-box.internal:11434/v1
      model: <coder model with tool support>
      contextWindow: 32000
      maxConcurrency: 2
      dataLocation: local
    - name: claude
      type: anthropic
      credential: ${secret:anthropic-key}
      model: <Claude model id>
      dataLocation: external
  roles:
    reasoning: claude          # planner, impact analyser, fix writer, verifier
    summary: local-ollama
    extraction: local-ollama   # ambiguous usages during scans
  fallback: local-ollama
```

**Test connection.** Each provider in Setup has a Test button that checks auth, that the model exists, a tool-call round trip and a JSON-output round trip, and measures tokens per second for the cost estimator.

### Using Ollama on a machine's own GPU

- Ollama listens on `127.0.0.1:11434` by default. If the hub runs on another machine, set `OLLAMA_HOST=0.0.0.0` and restrict access with the firewall.
- The model runs on that machine's GPU; keep `maxConcurrency` at 1–2 for a single GPU.
- **`maxConcurrency` is enforced** (default 1): the hub sends a provider at most that many calls at once, across every worker (Redis slots, leased for the timeout plus 30 s). A call waits in the hub, where no timeout runs, so a busy model does not lose answers to its queue. Set it to what the model server runs in parallel; see the [sizing guide](../guides/sizing-and-performance.md).
- Pick a model that supports tool calling in Ollama. Small models are fine for summaries and extraction but may miss subtle breaks, so benchmark them on the golden set.
- **The context window is sent with every call.** Ollama's OpenAI-compatible endpoint cannot take a context size, so it would serve every request with its default of 4,096 tokens and cut longer prompts silently. The `openai-compatible` provider asks `/api/version` once, and for Ollama it calls the native `/api/chat` with `num_ctx` set to the provider's **Context window**. Set that field to what the machine's memory holds for the model: a larger context needs more memory, and changing it makes Ollama load the model again.
- For a trial, the hub, MongoDB, Redis and Ollama can all run on one machine.
