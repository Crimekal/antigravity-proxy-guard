$ErrorActionPreference = 'SilentlyContinue'

$pluginRoot = Split-Path -Parent $PSScriptRoot
$urlFile = Join-Path $pluginRoot '.runtime\local-ui.url'
$daemonVbs = Join-Path $PSScriptRoot 'start-daemon.vbs'
$url = 'http://127.0.0.1:24580'
if (Test-Path -LiteralPath $urlFile) {
  $raw = (Get-Content -LiteralPath $urlFile -Raw).Trim()
  if ($raw -match '^http://127\.0\.0\.1:\d{2,5}/?$') {
    $url = $raw
  }
}

function Test-PanelHealth([string]$BaseUrl) {
  try {
    $req = [System.Net.HttpWebRequest]::Create("$BaseUrl/api/health")
    $req.Timeout = 1000
    $req.Method = 'GET'
    $resp = $req.GetResponse()
    if ($resp) {
      $resp.Close()
      return $true
    }
  } catch {}
  return $false
}

$reachable = Test-PanelHealth $url
if (-not $reachable -and (Test-Path -LiteralPath $daemonVbs)) {
  try {
    $psiStart = New-Object System.Diagnostics.ProcessStartInfo
    $psiStart.UseShellExecute = $true
    $psiStart.FileName = Join-Path $env:SystemRoot 'System32\wscript.exe'
    $psiStart.Arguments = "`"$daemonVbs`""
    [void][System.Diagnostics.Process]::Start($psiStart)
  } catch {}
  for ($i = 0; $i -lt 15; $i++) {
    Start-Sleep -Milliseconds 300
    if (Test-Path -LiteralPath $urlFile) {
      $raw = (Get-Content -LiteralPath $urlFile -Raw).Trim()
      if ($raw -match '^http://127\.0\.0\.1:\d{2,5}/?$') { $url = $raw }
    }
    if (Test-PanelHealth $url) {
      $reachable = $true
      break
    }
  }
}

if (-not $reachable) {
  try {
    Add-Type -AssemblyName System.Windows.Forms
    [System.Windows.Forms.MessageBox]::Show(
      'Proxy Guard 后台守护启动超时，请先打开一次 Antigravity 检查插件状态。',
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
