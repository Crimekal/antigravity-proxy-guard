$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false) } catch {}

$SourceRoot = Split-Path -Parent $PSScriptRoot
$TargetRoot = Join-Path $env:USERPROFILE '.gemini\config\plugins\proxy-guard'
$RuntimeDir = Join-Path $TargetRoot '.runtime'

Write-Host '[1/5] 停止旧版 ProxyPanel 托盘进程...'
Get-CimInstance Win32_Process -Filter "Name LIKE 'powershell%'" | Where-Object {
  $_.ProcessId -ne $PID -and $_.CommandLine -match 'ProxyPanel\.ps1'
} | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }

Write-Host '[2/5] 安装并同步 proxy-guard 插件目录...'
New-Item -ItemType Directory -Path $TargetRoot -Force | Out-Null
New-Item -ItemType Directory -Path $RuntimeDir -Force | Out-Null
if ((Resolve-Path $SourceRoot).Path -ne (Resolve-Path $TargetRoot).Path) {
  foreach ($item in @('plugin.json','mcp_config.json','hooks.json','LICENSE','README.md','install.bat','assets','skills','ui','scripts')) {
    $src = Join-Path $SourceRoot $item
    if (Test-Path -LiteralPath $src) {
      Copy-Item -LiteralPath $src -Destination $TargetRoot -Recurse -Force
    }
  }
}

Write-Host '[3/5] 探测可用本地代理端口并写入用户级环境变量...'
$envHelper = Join-Path $TargetRoot 'scripts\env-helper.ps1'
$rawOut = & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $envHelper -Action enable
$res = $null
try { $res = (($rawOut | Select-Object -Last 1) | ConvertFrom-Json) } catch {}

if ($res -and $res.ok) {
  Write-Host "      $($res.message)（来源：$($res.source)）"
} else {
  $msg = if ($res -and $res.message) { $res.message } else { '未探测到可用 HTTP 代理端口，请先连接代理客户端' }
  Write-Warning $msg
}

Write-Host '[4/5] 为 Antigravity 快捷方式注入 --remote-debugging-port=0...'
$ws = New-Object -ComObject WScript.Shell
foreach ($dir in @([Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('Programs'))) {
  if (-not (Test-Path -LiteralPath $dir)) { continue }
  Get-ChildItem -Path $dir -Recurse -Filter '*Antigravity*.lnk' | ForEach-Object {
    try {
      $sc = $ws.CreateShortcut($_.FullName)
      if ($sc.TargetPath -match 'Antigravity\.exe$' -and $sc.Arguments -notmatch '--remote-debugging-port') {
        $sc.Arguments = ($sc.Arguments + ' --remote-debugging-port=0').Trim()
        $sc.Save()
        Write-Host "      已更新快捷方式：$($_.Name)"
      }
    } catch {}
  }
}

try {
  $desktopDir = [Environment]::GetFolderPath('Desktop')
  $vbsPath = Join-Path $TargetRoot 'scripts\open-local-panel.vbs'
  if ($desktopDir -and (Test-Path -LiteralPath $vbsPath)) {
    $lnkPath = Join-Path $desktopDir 'Proxy Guard 离线面板.lnk'
    $scPanel = $ws.CreateShortcut($lnkPath)
    $scPanel.TargetPath = Join-Path $env:SystemRoot 'System32\wscript.exe'
    $scPanel.Arguments = "`"$vbsPath`""
    $scPanel.WorkingDirectory = Join-Path $TargetRoot 'scripts'
    $scPanel.Description = '打开 Proxy Guard 本地离线控制台（0 外网依赖）'
    $logoIco = Join-Path $TargetRoot 'assets\logo.ico'
    $agExe = Join-Path $env:LOCALAPPDATA 'Programs\antigravity\Antigravity.exe'
    if (Test-Path -LiteralPath $logoIco) {
      $scPanel.IconLocation = "$logoIco,0"
    } elseif (Test-Path -LiteralPath $agExe) {
      $scPanel.IconLocation = "$agExe,0"
    } else {
      $scPanel.IconLocation = "$env:SystemRoot\System32\shell32.dll,14"
    }
    $scPanel.Save()
    Write-Host '      已创建桌面快捷方式：Proxy Guard 离线面板.lnk'
  }
} catch {}

Write-Host '[5/5] 启动/重启 Antigravity 使环境变量与插件立即生效...'
$restartPs1 = Join-Path $TargetRoot 'scripts\restart-antigravity.ps1'
if (Test-Path -LiteralPath $restartPs1) {
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $restartPs1 -DelaySec 1
}
Write-Host '全部完成！以后直接正常打开 Antigravity 即可。'