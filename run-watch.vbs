' Launches the watcher with no visible console window.
' Used by the Windows scheduled task (see install-task.ps1).
'
' bWaitOnReturn = True: wscript.exe stays alive for as long as node runs, so
' Task Scheduler sees the task as Running and its "restart on failure" setting
' actually engages when node exits non-zero (a crash). With False (fire and
' forget) the task "completes" in ~1s and never auto-restarts.
'
' All normal output goes through the app's own logger to data\bot.log; here we
' only capture stderr (uncaught exceptions / startup failures) to a small file.
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = scriptDir
rc = sh.Run("cmd /c node ""src\watch.mjs"" 2>> ""data\watch-err.log""", 0, True)
WScript.Quit rc
