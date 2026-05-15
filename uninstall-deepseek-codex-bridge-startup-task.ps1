$ErrorActionPreference = "Stop"

$TaskName = "DeepSeek Codex Responses Bridge"

try {
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction Stop
  Write-Output "Startup task removed: $TaskName"
} catch {
  Write-Output "Startup task not found: $TaskName"
}
