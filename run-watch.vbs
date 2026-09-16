' Launches the bot with no visible console window.
'
' Used by the "HAI Task Bot" scheduled task at logon. It no longer starts node
' directly: it hands off to tools\run-bot.ps1, the supervisor, which restarts
' node whenever it exits and holds a single-instance mutex so a second copy
' (from any launcher) exits immediately instead of fighting over the browser
' profile and the claim lock. That is what stopped the logon double-start of
' 2026-09-15, when this file and the supervisor each launched their own bot.
'
' bWaitOnReturn = True: wscript.exe stays alive for as long as the supervisor
' runs, so Task Scheduler sees the task as Running and its restart-on-failure
' setting engages if the supervisor itself ever dies.
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = scriptDir
rc = sh.Run("powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & scriptDir & "\tools\run-bot.ps1""", 0, True)
WScript.Quit rc
