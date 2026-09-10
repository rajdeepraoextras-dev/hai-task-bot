# Registers a Windows Scheduled Task that runs the watcher at logon and
# restarts it if it stops. Run this in PowerShell from the project folder:
#
#   powershell -ExecutionPolicy Bypass -File .\install-task.ps1
#
# Remove it later with:
#   Unregister-ScheduledTask -TaskName "HAI Task Bot" -Confirm:$false

$ErrorActionPreference = 'Stop'

$root    = $PSScriptRoot
$vbs     = Join-Path $root 'run-watch.vbs'
$taskName = 'HAI Task Bot'

if (-not (Test-Path $vbs)) { throw "run-watch.vbs not found in $root" }

$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "`"$vbs`"" -WorkingDirectory $root

$trigger = New-ScheduledTaskTrigger -AtLogOn

$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -RestartInterval (New-TimeSpan -Minutes 2) `
    -RestartCount 999 `
    -ExecutionTimeLimit ([TimeSpan]::Zero)

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger `
    -Settings $settings -Description 'Watches Handshake AI portal for claimable tasks' -Force

Write-Host ""
Write-Host "Registered scheduled task '$taskName'." -ForegroundColor Green
Write-Host "Start it now with:  Start-ScheduledTask -TaskName '$taskName'"
Write-Host "Logs: $root\data\bot.log  and  $root\data\watch.out.log"
