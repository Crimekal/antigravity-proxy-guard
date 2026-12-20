Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
daemonPath = scriptDir & "\daemon.mjs"
appData = sh.ExpandEnvironmentStrings("%APPDATA%")
localAppData = sh.ExpandEnvironmentStrings("%LOCALAPPDATA%")
agyNode = appData & "\Antigravity\bin\agy-node.cmd"
agyExe = localAppData & "\Programs\antigravity\Antigravity.exe"

If fso.FileExists(agyNode) Then
  cmd = "cmd.exe /c """"" & agyNode & """ """ & daemonPath & """"""
  sh.Run cmd, 0, False
ElseIf fso.FileExists(agyExe) Then
  cmd = "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -Command ""$env:ELECTRON_RUN_AS_NODE='1'; & '" & agyExe & "' '" & daemonPath & "'"""
  sh.Run cmd, 0, False
End If
