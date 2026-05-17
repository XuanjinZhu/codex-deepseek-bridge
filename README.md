# Codex DeepSeek 桥接器

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js 18+](https://img.shields.io/badge/Node.js-18%2B-green.svg)](https://nodejs.org)

一个本地桥接服务，让 [Codex](https://github.com/openai/codex) 通过兼容 OpenAI **Responses API** 的本地端点调用 **DeepSeek V4**。专为在 [CC-Switch](https://github.com/farion1231/cc-switch) 中注册为 Codex 自定义提供商而设计。

> English version: [README.en.md](./README.en.md)

## 为什么需要

- Codex 自定义提供商现在要求 `wire_api = "responses"`（旧的 `chat` 协议已被[弃用](https://github.com/openai/codex/discussions/7782)）
- DeepSeek 官方 API 只公开了 Chat Completions 端点（`POST /chat/completions`），没有 `POST /responses`
- 把 Codex 直接指向 `https://api.deepseek.com` 会在 `/responses` 上收到 404

本桥接器在本地提供：
- `POST /v1/responses`（兼容 Codex）
- `GET /v1/models`（模型列表）

并将请求实时转换为 DeepSeek 可接收的格式。

## 快速开始

### 1. 克隆

```powershell
git clone https://github.com/XuanjinZhu/codex-deepseek-bridge.git
cd codex-deepseek-bridge
```

无需安装任何依赖，只需要 Node.js 18+。

### 2. 启动桥接器

```powershell
.\start-deepseek-codex-bridge.ps1
```

### 3. 配置 CC-Switch

| 字段 | 值 |
|------|-----|
| API 请求地址 | `http://127.0.0.1:17890/v1` |
| 完整 URL | 关闭 |
| 模型名称 | `deepseek-v4-pro` |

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

## 推理强度映射

| Codex | DeepSeek |
|-------|----------|
| `low` / `medium` / `high` | `high` |
| `xhigh` | `max` |

## 运行方式

**后台运行：**
```powershell
.\start-deepseek-codex-bridge-background.ps1
.\deepseek-codex-bridge-status.ps1
.\stop-deepseek-codex-bridge.ps1
```

**开机自启：**
```powershell
.\install-deepseek-codex-bridge-startup-task.ps1
.\uninstall-deepseek-codex-bridge-startup-task.ps1
```

## 超时与流式连接

桥接器默认只对非流式请求设置 120 秒超时。流式请求不再设置固定总时长超时，并会定期发送 SSE heartbeat，避免长时间思考或工具参数生成时 Codex 误判连接中断。

可选环境变量：

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `DEEPSEEK_REQUEST_TIMEOUT_MS` | `120000` | 非流式请求超时，设为 `0` 可关闭 |
| `DEEPSEEK_STREAM_CONNECT_TIMEOUT_MS` | `120000` | 流式请求等待上游响应头的超时，响应头到达后不再限制总时长 |
| `DEEPSEEK_STREAM_HEARTBEAT_MS` | `15000` | 流式 SSE heartbeat 间隔，设为 `0` 可关闭 |

## 运行测试

```powershell
node --test .\deepseek-codex-responses-bridge.test.mjs
```

## 参考

- [Codex wire_api 弃用讨论](https://github.com/openai/codex/discussions/7782)
- [CC-Switch DeepSeek 404 问题](https://github.com/farion1231/cc-switch/issues/2553)
- [DeepSeek Chat Completion API](https://api-docs.deepseek.com/api/create-chat-completion)

## 许可证

[MIT](./LICENSE)
