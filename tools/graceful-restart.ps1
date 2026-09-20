# Restart the bot without stranding the claim lock.
#
#   powershell -ExecutionPolicy Bypass -File tools\graceful-restart.ps1
#
# Why this exists. The obvious move is `taskkill /F`, and it very nearly always
# works - about a hundred supervisor restarts between 2026-09-14 and 09-20 with
# no bad outcome. But it runs no cleanup, so it leaves data/claim.lock behind
# holding a dead pid. Takeover is gated on `pidAlive(pid) && heartbeatFresh`
# (src/lib/lock.mjs), and a dead pid fails the liveness half, so the replacement
# normally reclaims it at once. The hole is pid reuse: if Windows hands that
# number to any live process during the ~8s between the kill and the new
# process reaching acquireClaimLock(), the bot comes up notify-only - and stays
# that way for its entire life, because watch.mjs binds `const lock` once at
# line 26 and never re-acquires. Hours of drops, logged as healthy polls.
#
# The graceful path closes that hole completely: the SIGINT handler runs
# lock.release(), which UNLINKS the file, so there is no stale pid left to
# collide with.
#
# How it works on Windows, which has no POSIX signals. Node does raise SIGINT
# for a console CTRL_C_EVENT. run-bot.ps1 starts the bot with Start-Process and
# stream redirection, which gives node its OWN console rather than sharing the
# supervisor's - confirmed with GetConsoleProcessList, which lists node and its
# chrome-headless-shell children but NOT the supervisor. So we borrow that
# console and ring it: the bot and its browser get the event, the supervisor
# does not, and it restarts the bot ~5s later on whatever is committed.
#
# Verified end to end on 2026-09-20: "received SIGINT, shutting down" ->
# supervisor relaunch -> "autoClaim LIVE" nine seconds later.
$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot

# Find the bot rather than trusting a pid pasted from an old session.
$bot = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -like '*watch.mjs*' } |
    Select-Object -First 1
if (-not $bot) { Write-Host 'no running watch.mjs process found - nothing to restart'; exit 0 }
$targetPid = [int]$bot.ProcessId
Write-Host "bot is pid $targetPid"

Add-Type -Namespace W -Name C -MemberDefinition @'
[DllImport("kernel32.dll", SetLastError=true)] public static extern bool FreeConsole();
[DllImport("kernel32.dll", SetLastError=true)] public static extern bool AttachConsole(uint dwProcessId);
[DllImport("kernel32.dll", SetLastError=true)] public static extern bool SetConsoleCtrlHandler(IntPtr HandlerRoutine, bool Add);
[DllImport("kernel32.dll", SetLastError=true)] public static extern bool GenerateConsoleCtrlEvent(uint dwCtrlEvent, uint dwProcessGroupId);
'@

$CTRL_C_EVENT = 0

[void][W.C]::FreeConsole()
if (-not [W.C]::AttachConsole([uint32]$targetPid)) {
    $e = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
    # 5 = ERROR_ACCESS_DENIED (we already have a console), 87 = no such console.
    throw "AttachConsole($targetPid) failed, win32 error $e"
}

# We are attached to the bot's console now, so the event would hit us too.
# A NULL handler with Add=$true means "ignore Ctrl+C in this process".
[void][W.C]::SetConsoleCtrlHandler([IntPtr]::Zero, $true)
$sent = [W.C]::GenerateConsoleCtrlEvent([uint32]$CTRL_C_EVENT, 0)
$err = if ($sent) { 0 } else { [System.Runtime.InteropServices.Marshal]::GetLastWin32Error() }

# Let the handler release the lock and close the browser before we let go.
Start-Sleep -Milliseconds 2500
[void][W.C]::FreeConsole()
[void][W.C]::SetConsoleCtrlHandler([IntPtr]::Zero, $false)

# stdout was detached above, so report through the log the caller can read.
$log = Join-Path $root 'data\supervisor.log'
$msg = if ($sent) { "graceful-restart: CTRL_C delivered to pid $targetPid" }
       else { "graceful-restart: GenerateConsoleCtrlEvent failed, win32 error $err" }
Add-Content -Path $log -Value ("[{0}] {1}" -f [DateTime]::UtcNow.ToString('o'), $msg) -Encoding utf8

if (-not $sent) { exit 1 }
