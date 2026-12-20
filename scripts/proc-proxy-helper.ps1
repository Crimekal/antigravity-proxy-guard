param(
  [ValidateSet('status', 'start', 'stop')]
  [string]$Action = 'status',
  [string]$CliPath = '',
  [string]$ProfilePath = ''
)

$ErrorActionPreference = 'Stop'

function Get-ProxyBridgePid {
  $p = Get-Process -Name 'ProxyBridge_CLI' -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($null -ne $p) { return [int]$p.Id }
  return 0
}

if ($Action -eq 'status') {
  $procId = Get-ProxyBridgePid
  if ($procId -gt 0) {
    Write-Output "RUNNING:$procId"
  } else {
    Write-Output 'STOPPED'
  }
  exit 0
}

if ($Action -eq 'stop') {
  $procId = Get-ProxyBridgePid
  if ($procId -eq 0) {
    Write-Output 'STOPPED'
    exit 0
  }
  try {
    Stop-Process -Name 'ProxyBridge_CLI' -Force -ErrorAction Stop
  } catch {}
  Start-Sleep -Milliseconds 350
  if ((Get-ProxyBridgePid) -gt 0) {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = 'taskkill.exe'
    $psi.Arguments = '/F /IM ProxyBridge_CLI.exe'
    $psi.UseShellExecute = $true
    $psi.Verb = 'runas'
    $psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
    try {
      $kp = [System.Diagnostics.Process]::Start($psi)
      if ($kp) { [void]$kp.WaitForExit(8000) }
    } catch {
      Write-Output ("FAILED:" + $_.Exception.Message)
      exit 1
    }
    Start-Sleep -Milliseconds 350
  }
  if ((Get-ProxyBridgePid) -eq 0) {
    Write-Output 'STOPPED'
    exit 0
  }
  Write-Output 'FAILED:still_running'
  exit 1
}

if ($Action -eq 'start') {
  if ([string]::IsNullOrWhiteSpace($CliPath) -or -not (Test-Path -LiteralPath $CliPath)) {
    Write-Output 'FAILED:cli_not_found'
    exit 1
  }
  if ([string]::IsNullOrWhiteSpace($ProfilePath) -or -not (Test-Path -LiteralPath $ProfilePath)) {
    Write-Output 'FAILED:profile_not_found'
    exit 1
  }
  $existing = Get-ProxyBridgePid
  if ($existing -gt 0) {
    Write-Output "ALREADY_RUNNING:$existing"
    exit 0
  }
  $workDir = Split-Path -Parent $CliPath
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $CliPath
  $psi.WorkingDirectory = $workDir
  $psi.Arguments = "--profile `"$ProfilePath`" --verbose 0"
  $psi.UseShellExecute = $true
  $psi.Verb = 'runas'
  $psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
  try {
    [void][System.Diagnostics.Process]::Start($psi)
  } catch {
    Write-Output ("FAILED:" + $_.Exception.Message)
    exit 1
  }
  Start-Sleep -Milliseconds 1200
  $procId = Get-ProxyBridgePid
  if ($procId -gt 0) {
    Write-Output "STARTED:$procId"
    exit 0
  }
  Write-Output 'FAILED:not_running'
  exit 1
}