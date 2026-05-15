$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$RuntimeDir = Join-Path $Root ".runtime"
$PidFile = Join-Path $RuntimeDir "deepseek-codex-bridge.pid"
$StdoutLog = Join-Path $RuntimeDir "deepseek-codex-bridge.out.log"
$StderrLog = Join-Path $RuntimeDir "deepseek-codex-bridge.err.log"

New-Item -ItemType Directory -Path $RuntimeDir -Force | Out-Null

function Get-BridgeProcess {
  if (-not (Test-Path $PidFile)) {
    return $null
  }

  $PidText = (Get-Content $PidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
  if (-not $PidText) {
    return $null
  }

  try {
    return Get-Process -Id ([int]$PidText) -ErrorAction Stop
  } catch {
    return $null
  }
}

$Existing = Get-BridgeProcess
if ($Existing) {
  Write-Output "Bridge is already running in background. PID: $($Existing.Id)"
  Write-Output "Logs: $StdoutLog"
  exit 0
}

$Proc = Start-Process `
  -FilePath "node" `
  -ArgumentList @("$Root\deepseek-codex-responses-bridge.mjs") `
  -WorkingDirectory $Root `
  -WindowStyle Hidden `
  -RedirectStandardOutput $StdoutLog `
  -RedirectStandardError $StderrLog `
  -PassThru

Set-Content -Path $PidFile -Value $Proc.Id -Encoding ascii
Start-Sleep -Milliseconds 600

if ($Proc.HasExited) {
  $ErrorText = ""
  if (Test-Path $StderrLog) {
    $ErrorText = Get-Content $StderrLog -Raw -ErrorAction SilentlyContinue
  }
  Remove-Item -LiteralPath $PidFile -ErrorAction SilentlyContinue
  if ($ErrorText -match "EADDRINUSE") {
    throw "Bridge could not start because port 17890 is already in use. You probably already have a foreground or background bridge running."
  }
  throw "Bridge exited immediately. Check $StderrLog"
}

Write-Output "Bridge started in background. PID: $($Proc.Id)"
Write-Output "Logs: $StdoutLog"
