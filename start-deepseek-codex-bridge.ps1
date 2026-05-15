$env:DEEPSEEK_BRIDGE_PORT = if ($env:DEEPSEEK_BRIDGE_PORT) { $env:DEEPSEEK_BRIDGE_PORT } else { "17890" }
node "$PSScriptRoot\deepseek-codex-responses-bridge.mjs"
