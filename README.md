# Codex DeepSeek Bridge

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js 18+](https://img.shields.io/badge/Node.js-18%2B-green.svg)](https://nodejs.org)

A local bridge that lets [Codex](https://github.com/openai/codex) use **DeepSeek V4** through an OpenAI **Responses API**-compatible endpoint. Designed to be registered as a Codex custom provider in [CC-Switch](https://github.com/farion1231/cc-switch).

## Why this exists

- Codex custom providers now require `wire_api = "responses"` (the old `chat` wire is [deprecated](https://github.com/openai/codex/discussions/7782)).
- The official DeepSeek API exposes an OpenAI-compatible **Chat Completions** endpoint (`POST /chat/completions`), but **not** `POST /responses`.
- Pointing Codex directly at `https://api.deepseek.com` returns a 404 on `/responses`.

This bridge translates on the fly:

| Codex (Responses API) | DeepSeek (Chat Completions) |
|------------------------|------------------------------|
| `POST /v1/responses` | `POST /chat/completions` |
| `GET /v1/models` | `GET /models` |
| `reasoning.effort` | `reasoning_effort` |
| streaming `response.output_text.delta` | SSE `choices[].delta.content` |

## Quick start

### 1. Clone and install

```powershell
git clone https://github.com/XuanjinZhu/codex-deepseek-bridge.git
cd codex-deepseek-bridge
```

No dependencies to install — Node.js 18+ is all you need.

### 2. Start the bridge

```powershell
.\start-deepseek-codex-bridge.ps1
```

You should see:

```
DeepSeek Codex bridge listening on http://127.0.0.1:17890/v1
Upstream: https://api.deepseek.com
Default model: deepseek-v4-pro
```

### 3. Configure CC-Switch

In CC-Switch, create or edit a Codex custom provider with these values:

| Field | Value |
|-------|-------|
| **Website** | `https://platform.deepseek.com` |
| **API Key** | Your DeepSeek API key |
| **API Request Address** | `http://127.0.0.1:17890/v1` |
| **Full URL** | Off |
| **Model** | `deepseek-v4-pro` |

Config editor content (paste this into the provider config editor):

```toml
model_provider = "custom"
model = "deepseek-v4-pro"
disable_response_storage = true
model_context_window = 1000000
model_auto_compact_token_limit = 900000
model_reasoning_effort = "xhigh"

[model_providers.custom]
name = "DeepSeek V4 Pro Bridge"
wire_api = "responses"
requires_openai_auth = true
base_url = "http://127.0.0.1:17890/v1"
```

### 4. Background mode & auto-start

**Foreground**: closing the PowerShell window or pressing `Ctrl+C` stops the bridge. Restarts required after reboot.

**Background**:

```powershell
.\start-deepseek-codex-bridge-background.ps1
.\deepseek-codex-bridge-status.ps1
.\stop-deepseek-codex-bridge.ps1
```

Background logs are in `.\runtime\`.

**Auto-start on Windows login**:

```powershell
.\install-deepseek-codex-bridge-startup-task.ps1
.\uninstall-deepseek-codex-bridge-startup-task.ps1
```

## Environment variables

All optional — defaults are sufficient for most setups.

| Variable | Default | Description |
|----------|---------|-------------|
| `DEEPSEEK_BRIDGE_PORT` | `17890` | Local bridge listen port |
| `DEEPSEEK_BASE_URL` | `https://api.deepseek.com` | Upstream API base URL |
| `DEEPSEEK_MODEL` | `deepseek-v4-pro` | Default model name |
| `DEEPSEEK_API_KEY` | _(from CC-Switch)_ | API key (not needed if CC-Switch provides it) |

## Reasoning effort mapping

Codex / OpenAI uses `low`→`xhigh`. DeepSeek V4 only supports `high` and `max`. The bridge maps:

| Codex effort | DeepSeek effort |
|--------------|-----------------|
| `low` | `high` |
| `medium` | `high` |
| `high` | `high` |
| `xhigh` | `max` |

## Compatibility & handled edge cases

| Scenario | Handled |
|----------|---------|
| `/responses` → `/chat/completions` | ✅ |
| `/v1/models` transparent proxy | ✅ |
| namespaced tools (`namespace__name`) | ✅ |
| `custom_tool_call` with raw input | ✅ |
| `local_shell_call` → command argv | ✅ |
| `tool_search_call` | ✅ |
| `function_call` with arguments | ✅ |
| Duplicate tool names → unique upstream names | ✅ |
| Multi-tool turns replayed in correct order | ✅ |
| Incomplete tool outputs → clear local error (no bad history sent) | ✅ |
| Large request body protection (10 MB limit) | ✅ |
| Upstream fetch timeout (120 s) | ✅ |
| Streaming incremental output | ✅ |
| Client disconnect during streaming | ✅ |
| Null upstream response body | ✅ |
| `finish_reason: "length"` (max_tokens hit) | ✅ |

## Run tests

```powershell
node --test .\deepseek-codex-responses-bridge.test.mjs
```

## Project structure

```
.
├── deepseek-codex-responses-bridge.mjs    # Main bridge server
├── deepseek-codex-responses-bridge.test.mjs  # Test suite (10 tests)
├── codex-deepseek-provider.toml            # CC-Switch config snippet
├── start-deepseek-codex-bridge.ps1        # Foreground launcher
├── start-deepseek-codex-bridge-background.ps1  # Background launcher
├── stop-deepseek-codex-bridge.ps1         # Stop background bridge
├── deepseek-codex-bridge-status.ps1       # Check running status
├── install-deepseek-codex-bridge-startup-task.ps1   # Install auto-start
├── uninstall-deepseek-codex-bridge-startup-task.ps1 # Remove auto-start
├── LICENSE                                # MIT
└── README.md                              # This file
```

## Related issues & references

- [Codex discussion: `wire_api = "chat"` is gone](https://github.com/openai/codex/discussions/7782)
- [CC-Switch issue: DeepSeek 404 on /responses](https://github.com/farion1231/cc-switch/issues/2553)
- [DeepSeek API: Create Chat Completion](https://api-docs.deepseek.com/api/create-chat-completion)
- [DeepSeek API: Thinking Mode](https://api-docs.deepseek.com/guides/thinking_mode)

## License

[MIT](./LICENSE)
