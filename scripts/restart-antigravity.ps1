param(
  [int]$DelaySec = 2,
  [switch]$DryRun,
  [string]$LogFile = ''
)

$ErrorActionPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false) } catch {}

$Root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
if (-not $LogFile) {
  $LogFile = Join-Path (Join-Path $Root '.runtime') 'restart.log'
}

$overlayEnabled = $true
$settingsPath = Join-Path (Join-Path $Root '.runtime') 'settings.json'
try {
  if (Test-Path -LiteralPath $settingsPath) {
    $savedSettings = Get-Content -LiteralPath $settingsPath -Raw | ConvertFrom-Json
    if ($savedSettings.PSObject.Properties.Name -contains 'overlayEnabled') {
      $overlayEnabled = [bool]$savedSettings.overlayEnabled
    }
  }
} catch {}

function Write-RLog([string]$msg) {
  try {
    $dir = Split-Path -Parent $LogFile
    if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')  $msg" | Out-File -FilePath $LogFile -Append -Encoding utf8
  } catch {}
}

function Find-AntigravityExe {
  $proc = Get-CimInstance Win32_Process -Filter "Name LIKE 'Antigravity%'" -ErrorAction SilentlyContinue |
          Where-Object { $_.ExecutablePath -and (Test-Path $_.ExecutablePath) } |
          Select-Object -First 1
  if ($proc) { return $proc.ExecutablePath }

  $candidates = @(
    (Join-Path $env:LOCALAPPDATA 'Programs\antigravity\Antigravity.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\Antigravity\Antigravity.exe'),
    'C:\Program Files\Antigravity\Antigravity.exe'
  )
  foreach ($c in $candidates) {
    if (Test-Path $c) { return $c }
  }
  return ''
}

$exe = Find-AntigravityExe
$http  = [Environment]::GetEnvironmentVariable('HTTP_PROXY', 'User')
$https = [Environment]::GetEnvironmentVariable('HTTPS_PROXY', 'User')
$noP   = [Environment]::GetEnvironmentVariable('NO_PROXY', 'User')

$targets = @(Get-Process -ErrorAction SilentlyContinue | Where-Object {
  $_.Id -ne $PID -and ($_.ProcessName -like 'Antigravity*' -or $_.ProcessName -like 'language_server*')
})

if ($DryRun) {
  [pscustomobject]@{
    dryRun             = $true
    exe                = $exe
    exists             = [bool]($exe -and (Test-Path $exe))
    targetProcessCount = $targets.Count
    remoteDebuggingEnabled = $overlayEnabled
    env                = [pscustomobject]@{
      HTTP_PROXY  = $(if ($http) { $http } else { '' })
      HTTPS_PROXY = $(if ($https) { $https } else { '' })
      NO_PROXY    = $(if ($noP) { $noP } else { '' })
    }
  } | ConvertTo-Json -Depth 4 -Compress
  exit 0
}

if (-not $exe -or -not (Test-Path $exe)) {
  Write-RLog "ABORT: Antigravity.exe not found ($exe)"
  exit 1
}

Write-RLog "Restart requested (delay=${DelaySec}s, http=$http, targets=$($targets.Count))"
if ($DelaySec -gt 0) { Start-Sleep -Seconds $DelaySec }

foreach ($p in ($targets | Where-Object { $_.ProcessName -like 'Antigravity*' })) {
  try {
    if ($p.MainWindowHandle -ne [IntPtr]::Zero) {
      [void]$p.CloseMainWindow()
    }
  } catch {}
}

$deadline = (Get-Date).AddSeconds(5)
while ((Get-Date) -lt $deadline) {
  $alive = @(Get-Process -ErrorAction SilentlyContinue | Where-Object {
    $_.Id -ne $PID -and ($_.ProcessName -like 'Antigravity*' -or $_.ProcessName -like 'language_server*')
  })
  if ($alive.Count -eq 0) { break }
  Start-Sleep -Milliseconds 300
}

$left = @(Get-Process -ErrorAction SilentlyContinue | Where-Object {
  $_.Id -ne $PID -and ($_.ProcessName -like 'Antigravity*' -or $_.ProcessName -like 'language_server*')
})
foreach ($p in $left) {
  try { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } catch {}
}

$waitExit = (Get-Date).AddSeconds(4)
while ((Get-Date) -lt $waitExit) {
  $still = @(Get-Process -ErrorAction SilentlyContinue | Where-Object {
    $_.Id -ne $PID -and ($_.ProcessName -like 'Antigravity*' -or $_.ProcessName -like 'language_server*')
  })
  if ($still.Count -eq 0) { break }
  Start-Sleep -Milliseconds 250
}
Start-Sleep -Milliseconds 800

foreach ($pair in @(
  @('HTTP_PROXY', $http),
  @('HTTPS_PROXY', $https),
  @('NO_PROXY', $noP),
  @('no_proxy', $noP),
  @('http_proxy', $http),
  @('https_proxy', $https)
)) {
  if ($pair[1]) {
    [Environment]::SetEnvironmentVariable($pair[0], $pair[1], 'Process')
  } else {
    [Environment]::SetEnvironmentVariable($pair[0], $null, 'Process')
  }
}
[Environment]::SetEnvironmentVariable('ALL_PROXY', $null, 'Process')

try {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $exe
  $psi.WorkingDirectory = Split-Path -Parent $exe
  if ($overlayEnabled) {
    $psi.Arguments = '--remote-debugging-port=0'
  }
  $psi.UseShellExecute = $true
  [void][System.Diagnostics.Process]::Start($psi)
  Write-RLog "Launched $exe"
  exit 0
} catch {
  Write-RLog "LAUNCH_ERR: $($_.Exception.Message)"
  exit 2
}