# omp-cliproxyapi-provider

Use [OMP](https://github.com/can1357/oh-my-pi)'s native providers with [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI). The extension discovers models and sets their destinations. OMP still builds requests, runs tools and manages history. The gateway selects accounts, shapes requests and handles upstream credentials. No OMP Auth Gateway or management key is needed.

## Setup

Install on a recent OMP 19.x with the extension settings registry. Set the client key and optional gateway root in your environment or the active agent directory's `.env`:

```sh
omp install github:jackjinke/omp-cliproxyapi-provider
export CLIPROXYAPI_BASE_URL=http://127.0.0.1:8317
export CLIPROXYAPI_API_KEY='your-gateway-client-key'
```

The URL above is the default. Use HTTPS off loopback. Reverse-proxy prefixes are preserved; a trailing `/v1` or `/backend-api` is optional. Without the key the extension does nothing.

**Use a separate OMP profile if you also call vendors directly.** For each discovered family the extension takes over the native provider's endpoint and config key, ahead of stored logins. Remove overlapping `models.yml` routes, credentials and discovery settings from that profile. This is not a network sandbox: unrelated providers and other OMP features keep their own settings.

Select a listed model with `/model` or `omp --model anthropic/claude-opus-4-6`. Use `/cliproxyapi-refresh` to reload the roster. A failed fetch leaves the current registrations intact. Warm startups register immediately from the local cache under `cache/cliproxyapi` and refresh in the background; cold startups query the gateway with `CLIPROXYAPI_STARTUP_TIMEOUT_MS` (default 15000 ms).

## Routing

`GET /v1/models?client_version=pi` supplies the model IDs, limits, modalities and effort levels. A standard `data` list is accepted too. Each managed folder contains only IDs advertised by the gateway. Hidden entries are skipped and each distinct public ID appears once. OMP's bundled catalog supplies metadata and prices, never additional models.

The extension matches family prefixes on the last component of the ID, ignoring case. For example, `team/claude-…` goes to `anthropic` even when served by Antigravity. The gateway receives the full ID unchanged. The account in `owned_by` does not determine the folder. Unrecognized IDs stay in `cliproxyapi` unless you assign them explicitly.

| OMP provider | Gateway route |
| --- | --- |
| `anthropic` | `/v1/messages`; server compaction is disabled, so OMP uses the next available compaction method |
| `openai-codex` | `/backend-api/codex/responses`, including streaming compaction, with `/compact` for V1 |
| `google` | `/v1beta/models/...:streamGenerateContent` |
| `zai` | `/v1/messages` |
| `deepseek`, `moonshot`, `xai`, `mistral` | `/v1/chat/completions` |
| `cliproxyapi` | `/v1/chat/completions` for unrecognized models and aliases |
| `openai` | `/v1/chat/completions` only when explicitly selected in `cliproxyapi.yml` |

With Codex models present, `/live` routes through a shared local loopback bridge (one per gateway URL on the machine) to the gateway's Codex Live endpoints (`/v1/live` and `/v1/live/:call_id`), unless you configured `live.provider`, `live.endpoint` or `live.apiKey`. It forwards `CLIPROXYAPI_API_KEY` directly and translates OMP's `live.endpoint` protocol to CLIProxyAPI's Codex Live protocol using your gateway's Codex OAuth credentials. These defaults are in memory only. Audio is direct unless the gateway enables media relay. Model-specific features still depend on the route and upstream account.
