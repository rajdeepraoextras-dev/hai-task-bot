# Supervisor for the HAI task bot.
#
# The bot died silently overnight on 2026-09-14 because it had been started
# from inside a Claude Code session, so it lived in that app's process tree and
# went down with it when the app updated itself. Eight hours of drops were
# missed. This script exists so the bot's lifetime is tied to the logon session
# and nothing else, and so an exit for any reason is followed by a restart
# rather than silence.

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$log = Join-Path $root 'data\supervisor.log'
function Write-Log($m) {
    $line = "[{0}] {1}" -f [DateTime]::UtcNow.ToString('o'), $m
    try { Add-Content -Path $log -Value $line -Encoding utf8 } catch { }
}

# Single instance. A mutex is released by the OS even if this process is killed,
# so it cannot go stale the way a pid file can.
$mutex = New-Object System.Threading.Mutex($false, 'Local\HaiTaskBotSupervisor')
if (-not $mutex.WaitOne(0)) {
    Write-Log 'another supervisor already holds the mutex; exiting'
    exit 0
}

# Resolve node explicitly: a scheduled task does not necessarily inherit the
# interactive PATH.
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { $node = 'C:\Program Files\nodejs\node.exe' }
if (-not (Test-Path $node)) {
    Write-Log "node not found at '$node'; cannot start"
    exit 1
}

Write-Log "supervisor started (pid $PID), node '$node'"

# Back off after repeated fast exits so a genuinely broken build does not spin.
$fastExits = 0
try {
    while ($true) {
        $startedAt = Get-Date
        $p = Start-Process -FilePath $node -ArgumentList 'src\watch.mjs' `
            -WorkingDirectory $root -WindowStyle Hidden -PassThru `
            -RedirectStandardOutput 'data\watch.out.log' `
            -RedirectStandardError 'data\watch-err.log'
        Write-Log "started node pid $($p.Id)"
        $p.WaitForExit()

        $ranSec = [int]((Get-Date) - $startedAt).TotalSeconds
        if ($ranSec -lt 60) { $fastExits++ } else { $fastExits = 0 }
        $delay = [Math]::Min(300, 5 * [Math]::Pow(2, [Math]::Min($fastExits, 6)))
        # A force-killed process reports no exit code, which would otherwise
        # log as a blank and read like a bug in this script rather than the
        # normal shape of an external kill.
        $code = if ($null -ne $p.ExitCode) { $p.ExitCode } else { 'killed (no exit code)' }
        Write-Log "node exited: $code after ${ranSec}s; restarting in ${delay}s (fastExits=$fastExits)"
        Start-Sleep -Seconds $delay
    }
}
finally {
    $mutex.ReleaseMutex()
    $mutex.Dispose()
}
