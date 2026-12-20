param(
  [ValidateSet('status','detect','enable','disable','set-pac','set-autostart')]
  [string]$Action = 'status',
  [int]$Port = 0,
  [string]$PacUrl = '',
  [string]$AutoStart = ''
)

$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'

try { [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false) } catch {}
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch {}

function Broadcast-EnvChange {
  try {
    if (-not ('Win32.NativeEnv' -as [type])) {
      Add-Type -Namespace Win32 -Name NativeEnv -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll", SetLastError = true, CharSet = System.Runtime.InteropServices.CharSet.Auto)]
public static extern System.IntPtr SendMessageTimeout(
  System.IntPtr hWnd, uint Msg, System.UIntPtr wParam, string lParam,
  uint fuFlags, uint uTimeout, out System.UIntPtr lpdwResult);
'@
    }
    $res = [System.UIntPtr]::Zero
    [void][Win32.NativeEnv]::SendMessageTimeout([IntPtr]0xffff, 0x001A, [UIntPtr]::Zero, 'Environment', 2, 2000, [ref]$res)
  } catch {}
}

function Notify-WinInetProxyChange {
  try {
    if (-not ('Win32.NativeWinInet' -as [type])) {
      Add-Type -Namespace Win32 -Name NativeWinInet -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("wininet.dll", SetLastError = true)]
public static extern bool InternetSetOption(System.IntPtr hInternet, int dwOption, System.IntPtr lpBuffer, int dwBufferLength);
'@
    }
    [void][Win32.NativeWinInet]::InternetSetOption([IntPtr]::Zero, 39, [IntPtr]::Zero, 0)
    [void][Win32.NativeWinInet]::InternetSetOption([IntPtr]::Zero, 37, [IntPtr]::Zero, 0)
  } catch {}
}

function Get-UserProxyState {
  $http  = [Environment]::GetEnvironmentVariable('HTTP_PROXY', 'User')
  $https = [Environment]::GetEnvironmentVariable('HTTPS_PROXY', 'User')
  $noP   = [Environment]::GetEnvironmentVariable('NO_PROXY', 'User')
  $cfgPort = 0
  if ($http -and ($http -match ':(\d{2,5})\s*$')) {
    $cfgPort = [int]$Matches[1]
  } elseif ($https -and ($https -match ':(\d{2,5})\s*$')) {
    $cfgPort = [int]$Matches[1]
  }
  $inetKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings'
  $pacUrl = ''
  try {
    $inetProps = Get-ItemProperty -LiteralPath $inetKey -ErrorAction SilentlyContinue
    if ($inetProps -and $inetProps.AutoConfigURL) { $pacUrl = [string]$inetProps.AutoConfigURL }
  } catch {}
  $runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
  $autoStart = $false
  try {
    $runProps = Get-ItemProperty -LiteralPath $runKey -Name 'ProxyGuardDaemon' -ErrorAction SilentlyContinue
    if ($runProps -and $runProps.ProxyGuardDaemon) { $autoStart = $true }
  } catch {}
  return [pscustomobject]@{
    configuredPort = $cfgPort
    httpProxy      = $(if ($http) { $http } else { '' })
    httpsProxy     = $(if ($https) { $https } else { '' })
    noProxy        = $(if ($noP) { $noP } else { '' })
    pacUrl         = $pacUrl
    autoStart      = $autoStart
  }
}

function Read-PortFile([string]$Path) {
  if (-not (Test-Path $Path)) { return 0 }
  foreach ($line in (Get-Content -Path $Path -ErrorAction SilentlyContinue)) {
    $s = ($line -replace '#.*$', '').Trim()
    if ($s -match '^(\d{2,5})$') { return [int]$Matches[1] }
  }
  return 0
}

function Test-HttpProxyPort([int]$P, [int]$ConnectTimeoutMs = 700, [int]$ReadTimeoutMs = 1200) {
  if ($P -le 0) { return $null }
  $client = $null
  try {
    $client = New-Object System.Net.Sockets.TcpClient
    if (-not $client.ConnectAsync('127.0.0.1', $P).Wait($ConnectTimeoutMs)) { return $null }
    $stream = $client.GetStream()
    $stream.ReadTimeout  = $ReadTimeoutMs
    $stream.WriteTimeout = 1200
    $req = [Text.Encoding]::ASCII.GetBytes("CONNECT www.gstatic.com:443 HTTP/1.1`r`nHost: www.gstatic.com:443`r`nProxy-Connection: close`r`n`r`n")
    $stream.Write($req, 0, $req.Length)
    $stream.Flush()
    $buf = New-Object byte[] 160
    $n = $stream.Read($buf, 0, 160)
    if ($n -le 0) { return $null }
    $resp = [Text.Encoding]::ASCII.GetString($buf, 0, $n)
    if ($resp -match '^HTTP/1\.[01]\s+(\d{3})') {
      $code = [int]$Matches[1]
      if ($code -eq 200) { return $code }
    }
    return $null
  } catch { return $null }
  finally { if ($client) { try { $client.Close() } catch {} } }
}

function Test-Generate204ViaProxy([int]$P) {
  try {
    $r = Invoke-WebRequest -Uri 'https://www.google.com/generate_204' -Proxy "http://127.0.0.1:$P" -UseBasicParsing -TimeoutSec 5 -ErrorAction Stop
    return ($r.StatusCode -eq 204 -or $r.StatusCode -eq 200)
  } catch {
    return $false
  }
}

function Get-ProxyExitCountry([int]$P) {
  try {
    $r = Invoke-WebRequest -Uri 'https://www.cloudflare.com/cdn-cgi/trace' -Proxy "http://127.0.0.1:$P" -UseBasicParsing -TimeoutSec 6 -ErrorAction Stop
    foreach ($line in ($r.Content -split "`n")) {
      if ($line -match '^loc=(.+)$') { return $Matches[1].Trim().ToUpper() }
    }
  } catch {}
  return ''
}

function Find-BestProxyPort {
  $candidates = New-Object System.Collections.Generic.List[object]

  $pluginRoot = Split-Path -Parent $PSScriptRoot
  $runtimeDir = Join-Path $pluginRoot '.runtime'
  $pinned = Read-PortFile (Join-Path $runtimeDir 'port.txt')
  if ($pinned) { $candidates.Add([pscustomobject]@{ Port = $pinned; Rank = 1; Source = '手动指定(port.txt)' }) }
  $cached = Read-PortFile (Join-Path $runtimeDir 'last-port.txt')
  if ($cached -and $cached -ne $pinned) { $candidates.Add([pscustomobject]@{ Port = $cached; Rank = 5; Source = '上次成功端口' }) }

  $reg = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings' -ErrorAction SilentlyContinue
  if ($reg -and $reg.ProxyServer) {
    $enabled = ($reg.ProxyEnable -eq 1)
    foreach ($tok in ($reg.ProxyServer -split '[;\s]+')) {
      if ($tok -match '^(?:[a-zA-Z]+=)?(?:127\.0\.0\.1|localhost):(\d{2,5})$') {
        $p    = [int]$Matches[1]
        $rank = if ($enabled) { 10 } else { 18 }
        $src  = if ($enabled) { '系统代理(已启用)' } else { '系统代理(未启用)' }
        $candidates.Add([pscustomobject]@{ Port = $p; Rank = $rank; Source = $src })
      }
    }
  }

  $knownNames = @('core','sakuracat','clash','clash-verge','clashverge','mihomo','verge-mihomo',
                  'verge-mihomo-alpha','v2ray','v2rayn','xray','sing-box','hiddify','hiddify-core',
                  'nekobox','nekoray','flclash','shadowsocks','ss-local','trojan','tun2socks',
                  'com.vortex.helper','vortex.helper')
  $knownDir = '(?i)(sakuracat|clash|v2ray|sing-box|xray|hiddify|nekoray|nekobox|flclash|shadowsocks|mihomo|vortex)'
  $listens = Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
             Where-Object { $_.LocalAddress -eq '127.0.0.1' -or $_.LocalAddress -eq '::1' -or $_.LocalAddress -eq '0.0.0.0' -or $_.LocalAddress -eq '::' }
  foreach ($c in $listens) {
    $proc = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue
    if (-not $proc) { continue }
    $name = $proc.ProcessName.ToLower()
    $dir  = ''
    try { if ($proc.Path) { $dir = Split-Path $proc.Path -Parent } } catch {}
    if (($knownNames -contains $name) -or ($dir -and $dir -match $knownDir)) {
      $candidates.Add([pscustomobject]@{ Port = [int]$c.LocalPort; Rank = 30; Source = "进程 $($proc.ProcessName)" })
    }
  }

  foreach ($p in 7897,7890,7891,10808,10809,1080,2080,20171) {
    $candidates.Add([pscustomobject]@{ Port = [int]$p; Rank = 60; Source = '常见端口' })
  }

  $skipNames = @('svchost','system','services','lsass','wininit','spoolsv','dllhost')
  $loopbackCount = 0
  foreach ($c in $listens) {
    if ($c.LocalPort -lt 1024) { continue }
    $proc = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue
    if ($proc -and ($skipNames -contains $proc.ProcessName.ToLower())) { continue }
    $candidates.Add([pscustomobject]@{ Port = [int]$c.LocalPort; Rank = 90; Source = '全端口扫描' })
    $loopbackCount++
    if ($loopbackCount -ge 60) { break }
  }

  $tried = New-Object System.Collections.Generic.List[string]
  $done  = @{}
  foreach ($c in ($candidates | Sort-Object Rank, Port)) {
    if ($done.ContainsKey($c.Port)) { continue }
    $done[$c.Port] = $true
    $connMs = if ($c.Rank -ge 90) { 450 } else { 700 }
    $readMs = if ($c.Rank -ge 90) { 800 } else { 1200 }
    $code = Test-HttpProxyPort $c.Port $connMs $readMs
    if (-not $code) {
      $tried.Add("$($c.Port) ($($c.Source)) -> 不可用")
      continue
    }
    if (-not (Test-Generate204ViaProxy $c.Port)) {
      $tried.Add("$($c.Port) ($($c.Source)) -> 无法连通 Google 204")
      continue
    }
    $loc = Get-ProxyExitCountry $c.Port
    if ($loc -eq 'CN') {
      $tried.Add("$($c.Port) ($($c.Source)) -> 出口 CN 直连")
      continue
    }
    $tried.Add("$($c.Port) ($($c.Source)) -> 可用 ($loc)")
    return [pscustomobject]@{
      foundPort   = $c.Port
      source      = $c.Source
      exitCountry = $loc
      tried       = @($tried)
    }
  }

  return [pscustomobject]@{
    foundPort   = 0
    source      = ''
    exitCountry = ''
    tried       = @($tried)
  }
}

switch ($Action) {
  'status' {
    (Get-UserProxyState) | ConvertTo-Json -Depth 4 -Compress
    exit 0
  }

  'detect' {
    (Find-BestProxyPort) | ConvertTo-Json -Depth 4 -Compress
    exit 0
  }

  'enable' {
    $prev = (Get-UserProxyState).configuredPort
    $targetPort = $Port
    $src = '指定端口'
    $exitCountry = ''
    if ($targetPort -le 0) {
      $det = Find-BestProxyPort
      $targetPort = $det.foundPort
      $src = $det.source
      $exitCountry = $det.exitCountry
      if ($targetPort -le 0) {
        [pscustomobject]@{
          ok           = $false
          changed      = $false
          port         = 0
          previousPort = $prev
          message      = '未探测到可用的 HTTP 代理端口（请先确认代理客户端已连接）'
          tried        = $det.tried
        } | ConvertTo-Json -Depth 4 -Compress
        exit 0
      }
    } else {
      $code = Test-HttpProxyPort $targetPort
      if ($code -ne 200) {
        [pscustomobject]@{
          ok           = $false
          changed      = $false
          port         = $targetPort
          previousPort = $prev
          message      = "端口 127.0.0.1:$targetPort 不可用或不是 HTTP 代理"
        } | ConvertTo-Json -Depth 4 -Compress
        exit 0
      }
    }

    $proxyUrl = "http://127.0.0.1:$targetPort"
    $want = [ordered]@{
      'HTTP_PROXY'  = $proxyUrl
      'HTTPS_PROXY' = $proxyUrl
      'NO_PROXY'    = 'localhost,127.0.0.1,::1,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16'
    }
    $changed = $false
    foreach ($k in $want.Keys) {
      $cur = [Environment]::GetEnvironmentVariable($k, 'User')
      if ($cur -ne $want[$k]) {
        [Environment]::SetEnvironmentVariable($k, $want[$k], 'User')
        $changed = $true
      }
    }
    $curAll = [Environment]::GetEnvironmentVariable('ALL_PROXY', 'User')
    if ($curAll -and $curAll -match '^http://127\.0\.0\.1:\d+$') {
      [Environment]::SetEnvironmentVariable('ALL_PROXY', $null, 'User')
      $changed = $true
    }
    if ($changed) { Broadcast-EnvChange }

    $pluginRoot = Split-Path -Parent $PSScriptRoot
    $runtimeDir = Join-Path $pluginRoot '.runtime'
    try {
      if (-not (Test-Path $runtimeDir)) { New-Item -ItemType Directory -Path $runtimeDir -Force | Out-Null }
      "$targetPort" | Out-File -FilePath (Join-Path $runtimeDir 'last-port.txt') -Encoding ascii -Force
    } catch {}

    [pscustomobject]@{
      ok           = $true
      changed      = $changed
      port         = $targetPort
      previousPort = $prev
      source       = $src
      exitCountry  = $exitCountry
      message      = $(if ($changed) { "已写入用户级代理环境变量：$proxyUrl" } else { "用户级代理环境变量已是 $proxyUrl" })
    } | ConvertTo-Json -Depth 4 -Compress
    exit 0
  }

  'disable' {
    $prev = (Get-UserProxyState).configuredPort
    $removed = New-Object System.Collections.Generic.List[string]
    foreach ($k in 'HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY') {
      if ([Environment]::GetEnvironmentVariable($k, 'User')) {
        [Environment]::SetEnvironmentVariable($k, $null, 'User')
        $removed.Add($k)
      }
    }
    $changed = ($removed.Count -gt 0)
    if ($changed) { Broadcast-EnvChange }
    try {
      $inetKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings'
      $curPac = (Get-ItemProperty -LiteralPath $inetKey -Name 'AutoConfigURL' -ErrorAction SilentlyContinue).AutoConfigURL
      if ($curPac -and $curPac -match '^http://127\.0\.0\.1:\d{2,5}/proxy\.pac$') {
        Remove-ItemProperty -LiteralPath $inetKey -Name 'AutoConfigURL' -ErrorAction SilentlyContinue
        Notify-WinInetProxyChange
      }
    } catch {}
    [pscustomobject]@{
      ok           = $true
      changed      = $changed
      port         = 0
      previousPort = $prev
      removed      = @($removed)
      message      = $(if ($changed) { "已移除用户级代理环境变量：" + ($removed -join ', ') } else { '当前未配置用户级代理环境变量' })
    } | ConvertTo-Json -Depth 4 -Compress
    exit 0
  }

  'set-pac' {
    $inetKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings'
    $trimmed = if ($PacUrl) { $PacUrl.Trim() } else { '' }
    if ($trimmed -match '^http://127\.0\.0\.1:\d{2,5}/proxy\.pac$') {
      Set-ItemProperty -LiteralPath $inetKey -Name 'AutoConfigURL' -Value $trimmed -Type String -Force
      Notify-WinInetProxyChange
      [pscustomobject]@{
        ok      = $true
        pacUrl  = $trimmed
        message = "已启用 Google/Gemini 轻量 PAC 分流：$trimmed"
      } | ConvertTo-Json -Depth 4 -Compress
      exit 0
    } else {
      $curPac = (Get-ItemProperty -LiteralPath $inetKey -Name 'AutoConfigURL' -ErrorAction SilentlyContinue).AutoConfigURL
      if ($curPac) {
        Remove-ItemProperty -LiteralPath $inetKey -Name 'AutoConfigURL' -ErrorAction SilentlyContinue
      }
      Notify-WinInetProxyChange
      [pscustomobject]@{
        ok      = $true
        pacUrl  = ''
        message = '已关闭轻量 PAC 分流'
      } | ConvertTo-Json -Depth 4 -Compress
      exit 0
    }
  }

  'set-autostart' {
    $runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
    $pluginRoot = Split-Path -Parent $PSScriptRoot
    $vbsPath = Join-Path $pluginRoot 'scripts\start-daemon.vbs'
    if ($AutoStart -eq 'on') {
      $cmd = "wscript.exe `"$vbsPath`""
      Set-ItemProperty -LiteralPath $runKey -Name 'ProxyGuardDaemon' -Value $cmd -Type String -Force
      [pscustomobject]@{
        ok        = $true
        autoStart = $true
        message   = '已开启独立后台守护开机自启'
      } | ConvertTo-Json -Depth 4 -Compress
      exit 0
    } else {
      Remove-ItemProperty -LiteralPath $runKey -Name 'ProxyGuardDaemon' -ErrorAction SilentlyContinue
      [pscustomobject]@{
        ok        = $true
        autoStart = $false
        message   = '已关闭独立后台守护开机自启'
      } | ConvertTo-Json -Depth 4 -Compress
      exit 0
    }
  }
}