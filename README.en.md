# Codex DeepSeek Bridge

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js 18+](https://img.shields.io/badge/Node.js-18%2B-green.svg)](https://nodejs.org)

A local bridge that lets [Codex](https://github.com/openai/codex) use **DeepSeek V4** through an OpenAI **Responses API**-compatible endpoint. Designed for [CC-Switch](https://github.com/farion1231/cc-switch).

> Chinese docs: [README.md](./README.md)

## Quick Start

```powershell
git clone https://github.com/XuanjinZhu/codex-deepseek-bridge.git
cd codex-deepseek-bridge
.\start-deepseek-codex-bridge.ps1
```

## CC-Switch Config

| Field | Value |
|-------|-------|
| API Request Address | `http://127.0.0.1:17890/v1` |
| Full URL | Off |
| Model | `deepseek-v4-pro` |

```toml
model_provider = "custom"
model = "deepseek-v4-pro"
model_reasoning_effort = "xhigh"

[model_providers.custom]
name = "DeepSeek V4 Pro Bridge"
wire_api = "responses"
requires_openai_auth = true
base_url = "http://127.0.0.1:17890/v1"
```

## Reasoning Mapping

| Codex | DeepSeek |
|-------|----------|
| low / medium / high | high |
| xhigh | max |

## Timeout and Streaming

The bridge keeps the 120-second timeout for non-streaming requests only. Streaming requests no longer use a fixed total-duration timeout, and the bridge sends periodic SSE heartbeats so Codex does not treat long thinking or tool argument generation as a disconnected stream.

Optional environment variables:

| Variable | Default | Description |
|----------|---------|-------------|
| `DEEPSEEK_REQUEST_TIMEOUT_MS` | `120000` | Non-streaming request timeout. Set to `0` to disable. |
| `DEEPSEEK_STREAM_CONNECT_TIMEOUT_MS` | `120000` | Timeout for waiting on streaming upstream response headers. It does not limit total stream duration after headers arrive. |
| `DEEPSEEK_STREAM_HEARTBEAT_MS` | `15000` | Streaming SSE heartbeat interval. Set to `0` to disable. |

## License

[MIT](./LICENSE)
