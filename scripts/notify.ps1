param(
  [string]$Title = 'Antigravity 代理守护',
  [string]$Body = '代理状态通知',
  [ValidateSet('info','warning','error')]
  [string]$Level = 'warning',
  [switch]$Silent,
  [string]$ActionUrl = '',
  [string]$ActionLabel = '打开离线面板'
)

$ErrorActionPreference = 'SilentlyContinue'

function Play-NotifySound([string]$Lvl) {
  if ($Silent) { return }
  $mediaDir = Join-Path $env:SystemRoot 'Media'
  $candidates = if ($Lvl -eq 'info') {
    @(
      (Join-Path $mediaDir 'Windows Notify Messaging.wav'),
      (Join-Path $mediaDir 'Windows Notify System Generic.wav'),
      (Join-Path $mediaDir 'notify.wav')
    )
  } else {
    @(
      (Join-Path $mediaDir 'Windows Foreground.wav'),
      (Join-Path $mediaDir 'Windows Exclamation.wav'),
      (Join-Path $mediaDir 'Windows Ding.wav')
    )
  }

  $wav = $candidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
  if ($wav) {
    $sp = $null
    try {
      $sp = New-Object System.Media.SoundPlayer($wav)
      $sp.PlaySync()
      return
    } catch {} finally {
      if ($sp) { try { $sp.Dispose() } catch {} }
    }
  }

  try {
    if ($Lvl -eq 'info') {
      [System.Media.SystemSounds]::Asterisk.Play()
    } else {
      [System.Media.SystemSounds]::Exclamation.Play()
    }
  } catch {}
}

$safeTitle = if ($Title) { $Title.Trim() } else { 'Antigravity 代理守护' }
$safeBody  = if ($Body)  { $Body.Trim() }  else { '代理状态通知' }
if ($safeTitle.Length -gt 80) { $safeTitle = $safeTitle.Substring(0, 77) + '...' }
if ($safeBody.Length -gt 240) { $safeBody  = $safeBody.Substring(0, 237) + '...' }

$sent = $false
try {
  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
  [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null

  $escTitle = [System.Security.SecurityElement]::Escape($safeTitle)
  $escBody  = [System.Security.SecurityElement]::Escape($safeBody)
  $validActionUrl = ($ActionUrl -and ($ActionUrl -match '^http://127\.0\.0\.1:\d{2,5}/?$'))
  $toastAttrs = 'duration="short"'
  $actionsXml = ''
  if ($validActionUrl) {
    $escUrl = [System.Security.SecurityElement]::Escape($ActionUrl)
    $safeActionLabel = if ($ActionLabel) { $ActionLabel.Trim() } else { '打开离线面板' }
    $escActionLabel = [System.Security.SecurityElement]::Escape($safeActionLabel)
    $toastAttrs = "duration=`"short`" launch=`"$escUrl`" activationType=`"protocol`""
    $actionsXml = "`n  <actions><action content=`"$escActionLabel`" arguments=`"$escUrl`" activationType=`"protocol`" /></actions>"
  }
  $template = @"
<toast $toastAttrs>
  <audio silent="true" />
  <visual>
    <binding template="ToastGeneric">
      <text>$escTitle</text>
      <text>$escBody</text>
    </binding>
  </visual>$actionsXml
</toast>
"@
  $xml = New-Object Windows.Data.Xml.Dom.XmlDocument
  $xml.LoadXml($template)
  $toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
  $appIds = @(
    'electron.app.Antigravity',
    '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
  )
  foreach ($aid in $appIds) {
    try {
      [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($aid).Show($toast)
      $sent = $true
      Write-Output "OK:toast:$aid"
      break
    } catch {
      $sent = $false
    }
  }
} catch {
  $sent = $false
}

Play-NotifySound $Level

if (-not $sent) {
  try {
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    $ni = New-Object System.Windows.Forms.NotifyIcon
    $iconExe = Join-Path $env:LOCALAPPDATA 'Programs\antigravity\Antigravity.exe'
    if (Test-Path $iconExe) {
      $ni.Icon = [Drawing.Icon]::ExtractAssociatedIcon($iconExe)
    } else {
      $ni.Icon = [Drawing.SystemIcons]::Warning
    }
    $tipIcon = switch ($Level) {
      'info'  { [Windows.Forms.ToolTipIcon]::Info }
      'error' { [Windows.Forms.ToolTipIcon]::Error }
      default { [Windows.Forms.ToolTipIcon]::Warning }
    }
    $ni.Visible = $true
    $ni.ShowBalloonTip(5000, $safeTitle, $safeBody, $tipIcon)
    Write-Output 'OK:balloon'
    Start-Sleep -Milliseconds 5200
    $ni.Visible = $false
    $ni.Dispose()
  } catch {}
}