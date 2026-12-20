<#
Registers the AegisFi keeper as a Windows scheduled task: one round
(`keeper.ts --once`) every 5 minutes while this user is logged on, output
appended to scripts/testnet/deployments/keeper-task.local.log. Testnet only.

  powershell -ExecutionPolicy Bypass -File scripts/ops/windows-keeper-task.ps1          # install or update
  powershell -ExecutionPolicy Bypass -File scripts/ops/windows-keeper-task.ps1 -Remove  # uninstall

The task runs as the current user, needs no elevation and no password, and only
runs while the PC is on and the user is logged on: it is the keeper of a
workstation, not of a server (docs/operations/RUNBOOK.md, section 1). The key is
KEEPER_SECRET from .env; a second keeper (the GitHub backup) uses another key.
#>
param([switch]$Remove, [int]$EveryMinutes = 5)
$ErrorActionPreference = 'Stop'
$name = 'AegisFi Keeper'
if ($Remove) {
  Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction SilentlyContinue
  Write-Output "removed '$name'"
  exit 0
}
$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$node = (Get-Command node).Source
$log = Join-Path $root 'scripts\testnet\deployments\keeper-task.local.log'
# One round, stdout and stderr appended to the log, a time stamp first. The lock file keeps two rounds from overlapping.
$cmd = "Set-Location '$root'; '--- ' + (Get-Date -Format o) | Add-Content '$log'; & '$node' scripts/testnet/src/keeper.ts --once 2>&1 | Out-File -Append -Encoding utf8 '$log'"
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -WindowStyle Hidden -Command `"$cmd`"" -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes $EveryMinutes)
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 4) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Description 'AegisFi keeper: poke the adapter (testnet).' -Force | Out-Null
Write-Output "registered '$name': every $EveryMinutes min, log $log"
