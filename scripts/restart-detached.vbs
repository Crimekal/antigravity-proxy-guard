' restart-detached.vbs
' Launches restart-antigravity.ps1 completely detached from Antigravity/MCP.
Option Explicit

Dim fso, sh, here, ps1, psExe, delaySec, cmd
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh  = CreateObject("WScript.Shell")

here = fso.GetParentFolderName(WScript.ScriptFullName)
ps1  = fso.BuildPath(here, "restart-antigravity.ps1")

delaySec = 2
If WScript.Arguments.Count >= 1 Then
  If IsNumeric(WScript.Arguments(0)) Then
    delaySec = CInt(WScript.Arguments(0))
  End If
End If

If Not fso.FileExists(ps1) Then
  WScript.Quit 1
End If

psExe = sh.ExpandEnvironmentStrings("%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe")
cmd = """" & psExe & """ -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & ps1 & """ -DelaySec " & delaySec

On Error Resume Next
sh.Run cmd, 0, False