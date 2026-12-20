<#
Registers the AegisFi monitor as a Windows scheduled task: one poll
(`monitor.ts --once`) every 5 minutes while this user is logged on. Findings go
to scripts/testnet/deployments/monitor.local.jsonl (and AEGIS_MONITOR_WEBHOOK_URL,
_TELEGRAM_* or _PAGERDUTY_KEY from .env, when set); the poll's output is appended
to monitor-task.local.log. It watches the local keeper's heartbeat file, so a
keeper that stops raises KEEPER_SILENT. When an alert is open (exit code 1) a
Windows notification pops up. Testnet only.

  powershell -ExecutionPolicy Bypass -File scripts/ops/windows-monitor-task.ps1          # install or update
  powershell -ExecutionPolicy Bypass -File scripts/ops/windows-monitor-task.ps1 -Remove  # uninstall

Runs as the current user, no elevation, only while the PC is on and the user is
logged on (docs/operations/RUNBOOK.md, section 1).
#>
param([switch]$Remove, [int]$EveryMinutes = 5)
$ErrorActionPreference = 'Stop'
$name = 'AegisFi Monitor'
if ($Remove) {
  Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction SilentlyContinue
  Write-Output "removed '$name'"
  exit 0
}
$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$node = (Get-Command node).Source
$dir = Join-Path $root 'scripts\testnet\deployments'
$log = Join-Path $dir 'monitor-task.local.log'
$beat = Join-Path $dir 'keeper-heartbeat.local.json'
$cmd = @"
Set-Location '$root'
'--- ' + (Get-Date -Format o) | Add-Content '$log'
& '$node' --env-file=.env scripts/testnet/src/monitor.ts --once --quiet --keeper-heartbeat '$beat' 2>&1 | Out-File -Append -Encoding utf8 '$log'
if (`$LASTEXITCODE -eq 1) {
  Add-Type -AssemblyName System.Windows.Forms
  `$n = New-Object System.Windows.Forms.NotifyIcon
  `$n.Icon = [System.Drawing.SystemIcons]::Warning
  `$n.Visible = `$true
  `$n.ShowBalloonTip(15000, 'AegisFi alert', 'An alert is open: see scripts/testnet/deployments/monitor.local.jsonl', [System.Windows.Forms.ToolTipIcon]::Warning)
  Start-Sleep -Seconds 16
  `$n.Dispose()
}
"@
$enc = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($cmd))
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -WindowStyle Hidden -EncodedCommand $enc" -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes $EveryMinutes)
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 4) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Description 'AegisFi monitor: poll the chain, raise findings (testnet).' -Force | Out-Null
Write-Output "registered '$name': every $EveryMinutes min, log $log"
