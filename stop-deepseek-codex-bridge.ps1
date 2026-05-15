$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$PidFile = Join-Path (Join-Path $Root ".runtime") "deepseek-codex-bridge.pid"

if (-not (Test-Path $PidFile)) {
  Write-Output "Bridge is not running."
  exit 0
}

$PidText = (Get-Content $PidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
if (-not $PidText) {
  Remove-Item -LiteralPath $PidFile -ErrorAction SilentlyContinue
  Write-Output "Bridge PID file was empty and has been cleaned up."
  exit 0
}

try {
  $Proc = Get-Process -Id ([int]$PidText) -ErrorAction Stop
  Stop-Process -Id $Proc.Id -Force
  Write-Output "Bridge stopped. PID: $($Proc.Id)"
} catch {
  Write-Output "Bridge process was already gone."
}

Remove-Item -LiteralPath $PidFile -ErrorAction SilentlyContinue
