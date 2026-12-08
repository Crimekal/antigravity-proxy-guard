$ErrorActionPreference = 'SilentlyContinue'

$pluginRoot = Split-Path -Parent $PSScriptRoot
$urlFile = Join-Path $pluginRoot '.runtime\local-ui.url'
$url = 'http://127.0.0.1:24580'
if (Test-Path -LiteralPath $urlFile) {
  $raw = (Get-Content -LiteralPath $urlFile -Raw).Trim()
  if ($raw -match '^http://127\.0\.0\.1:\d{2,5}/?$') {
    $url = $raw
  }
}

$reachable = $false
try {
  $req = [System.Net.HttpWebRequest]::Create("$url/api/health")
  $req.Timeout = 1500
  $req.Method = 'GET'
  $resp = $req.GetResponse()
  if ($resp) {
    $resp.Close()
    $reachable = $true
  }
} catch {
  $reachable = $false
}

if (-not $reachable) {
  try {
    Add-Type -AssemblyName System.Windows.Forms
    [System.Windows.Forms.MessageBox]::Show(
      'Proxy Guard 后台服务未运行，请先启动 Antigravity。',
      'Proxy Guard 代理守护',
      [System.Windows.Forms.MessageBoxButtons]::OK,
      [System.Windows.Forms.MessageBoxIcon]::Information
    ) | Out-Null
  } catch {}
  exit 1
}

$browserCandidates = @(
  (Join-Path $env:ProgramFiles 'Microsoft\Edge\Application\msedge.exe'),
  (Join-Path ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application\msedge.exe'),
  (Join-Path $env:LOCALAPPDATA 'Microsoft\Edge\Application\msedge.exe'),
  (Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe'),
  (Join-Path ${env:ProgramFiles(x86)} 'Google\Chrome\Application\chrome.exe'),
  (Join-Path $env:LOCALAPPDATA 'Google\Chrome\Application\chrome.exe')
)

$browserExe = $browserCandidates | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -First 1

$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.UseShellExecute = $true
if ($browserExe) {
  $psi.FileName = $browserExe
  $psi.Arguments = "--app=$url --window-size=460,740"
} else {
  $psi.FileName = $url
}
[void][System.Diagnostics.Process]::Start($psi)