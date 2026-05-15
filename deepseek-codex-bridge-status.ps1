$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$RuntimeDir = Join-Path $Root ".runtime"
$PidFile = Join-Path $RuntimeDir "deepseek-codex-bridge.pid"
$StdoutLog = Join-Path $RuntimeDir "deepseek-codex-bridge.out.log"
$StderrLog = Join-Path $RuntimeDir "deepseek-codex-bridge.err.log"

if (-not (Test-Path $PidFile)) {
  Write-Output "Bridge status: stopped"
  Write-Output "Logs: $StdoutLog"
  exit 0
}

$PidText = (Get-Content $PidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
if (-not $PidText) {
  Write-Output "Bridge status: stopped (empty PID file)"
  exit 0
}

try {
  $Proc = Get-Process -Id ([int]$PidText) -ErrorAction Stop
  Write-Output "Bridge status: running"
  Write-Output "PID: $($Proc.Id)"
  Write-Output "Logs: $StdoutLog"
} catch {
  Write-Output "Bridge status: stopped (stale PID file)"
}
