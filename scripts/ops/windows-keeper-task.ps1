<#
Registers the AegisFi keeper as a Windows scheduled task: one round
(`keeper.ts --once --mock-feed`) every 5 minutes while this user is logged on,
output appended to scripts/testnet/deployments/keeper-task.local.log. Testnet only.

  powershell -ExecutionPolicy Bypass -File scripts/ops/windows-keeper-task.ps1                 # install or update
  powershell -ExecutionPolicy Bypass -File scripts/ops/windows-keeper-task.ps1 -NoMockFeed     # without --mock-feed
  powershell -ExecutionPolicy Bypass -File scripts/ops/windows-keeper-task.ps1 -Remove         # uninstall

The task runs as the current user, needs no elevation and no password, and only
runs while the PC is on and the user is logged on: it is the keeper of a
workstation, not of a server (docs/operations/RUNBOOK.md, section 1). The key is
KEEPER_SECRET from .env; a second keeper (the GitHub backup) uses another key.

--mock-feed (testnet): the mock oracles have no feeder of their own and GitHub's
cron runs hours apart, so the task keeps their price fresh. The mock admin is the
FEEDER_SECRET key: the task reads it from .env at run time (it is never written
into the task) and hands it to the keeper as ADMIN_SECRET.
#>
param([switch]$Remove, [int]$EveryMinutes = 5, [switch]$NoMockFeed)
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
$envFile = Join-Path $root '.env'
$mock = if ($NoMockFeed) { '' } else { '--mock-feed' }
# One round, stdout and stderr appended to the log, a time stamp first. The lock file keeps two rounds from overlapping.
$cmd = @"
Set-Location '$root'
'--- ' + (Get-Date -Format o) | Add-Content '$log'
if ('$mock') {
  `$f = ((Select-String -Path '$envFile' -Pattern '^FEEDER_SECRET=' | Select-Object -First 1).Line -replace '^FEEDER_SECRET=', '').Trim()
  if (`$f) { `$env:ADMIN_SECRET = `$f }
}
& '$node' scripts/testnet/src/keeper.ts --once $mock 2>&1 | Out-File -Append -Encoding utf8 '$log'
"@
$enc = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($cmd))
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -WindowStyle Hidden -EncodedCommand $enc" -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes $EveryMinutes)
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 4) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Description 'AegisFi keeper: poke the adapter, feed the mocks (testnet).' -Force | Out-Null
Write-Output "registered '$name': every $EveryMinutes min$(if ($mock) { ', with --mock-feed' }), log $log"
