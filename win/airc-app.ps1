Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$RepoRoot = Split-Path -Parent $PSScriptRoot
$ConfigPath = Join-Path $RepoRoot '.airc-config.json'
$StartupLink = Join-Path ([Environment]::GetFolderPath('Startup')) 'AIRC Bridge.lnk'
$PagesBase = 'https://zishaan1911.github.io/AIRC/'

$script:NodeProc = $null
$script:TailscaleUrl = ''
$script:AllowExit = $false

function Load-AircConfig {
  $cfg = @{ allowedEmail = ''; googleClientId = ''; allowedRoots = @($RepoRoot) }
  if (Test-Path $ConfigPath) {
    try {
      $raw = Get-Content $ConfigPath -Raw | ConvertFrom-Json
      if ($raw.allowedEmail) { $cfg.allowedEmail = [string]$raw.allowedEmail }
      if ($raw.googleClientId) { $cfg.googleClientId = [string]$raw.googleClientId }
      if ($raw.allowedRoots -and $raw.allowedRoots.Count -gt 0) { $cfg.allowedRoots = @($raw.allowedRoots) }
    } catch {}
  }
  return $cfg
}

function Save-AircConfig($email, $clientId, $roots) {
  $obj = [ordered]@{
    allowedEmail = $email.Trim()
    googleClientId = $clientId.Trim()
    allowedRoots = @($roots)
  }
  $json = $obj | ConvertTo-Json -Depth 3
  [System.IO.File]::WriteAllText($ConfigPath, $json, [System.Text.UTF8Encoding]::new($false))
}

function Set-StartupShortcut($enable) {
  if ($enable) {
    $ws = New-Object -ComObject WScript.Shell
    $sc = $ws.CreateShortcut($StartupLink)
    $sc.TargetPath = 'powershell.exe'
    $sc.Arguments = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -STA -File `"$PSCommandPath`""
    $sc.WorkingDirectory = $RepoRoot
    $sc.Save()
  } elseif (Test-Path $StartupLink) {
    Remove-Item $StartupLink -Force
  }
}

function Get-TailscaleServeUrl {
  try {
    $raw = & tailscale status --json 2>$null
    if ($LASTEXITCODE -ne 0 -or -not $raw) { return @{ url = ''; mode = '' } }
    $st = $raw | ConvertFrom-Json
    if ($st.BackendState -ne 'Running' -or -not $st.Self.DNSName) { return @{ url = ''; mode = '' } }
    $dns = ([string]$st.Self.DNSName).TrimEnd('.')
    & tailscale funnel --bg 4173 2>$null | Out-Null
    if ($LASTEXITCODE -eq 0) {
      return @{ url = "https://$dns"; mode = 'Funnel (public)' }
    }
    & tailscale serve --bg 4173 2>$null | Out-Null
    return @{ url = "https://$dns"; mode = 'Serve (tailnet only)' }
  } catch {
    return @{ url = ''; mode = '' }
  }
}

function Get-WebAppUrl {
  if ($script:TailscaleUrl) {
    return "$PagesBase#bridge=$([uri]::EscapeDataString($script:TailscaleUrl))"
  }
  return $PagesBase
}

function Stop-Bridge {
  if ($script:NodeProc -and -not $script:NodeProc.HasExited) {
    try { $script:NodeProc.Kill() } catch {}
  }
  $script:NodeProc = $null
  $lblBridge.Text = 'Bridge: Stopped'
}

function Start-Bridge {
  Stop-Bridge
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = 'node'
  $psi.Arguments = 'src/server.js'
  $psi.WorkingDirectory = $RepoRoot
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $script:NodeProc = [System.Diagnostics.Process]::Start($psi)
  $lblBridge.Text = 'Bridge: Running on 127.0.0.1:4173'

  $ts = Get-TailscaleServeUrl
  $script:TailscaleUrl = $ts.url
  if ($ts.url) {
    $lblTs.Text = "Tailscale $($ts.mode): $($ts.url)"
  } else {
    $lblTs.Text = 'Tailscale: Not running (start Tailscale app, then click Save & Start)'
  }
}

$cfg = Load-AircConfig
$form = New-Object System.Windows.Forms.Form
$form.Text = 'AIRC Bridge'
$form.Size = New-Object System.Drawing.Size(520, 500)
$form.StartPosition = 'CenterScreen'
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false

$lblBridge = New-Object System.Windows.Forms.Label
$lblBridge.Location = New-Object System.Drawing.Point(16, 14)
$lblBridge.Size = New-Object System.Drawing.Size(470, 20)
$lblBridge.Text = 'Bridge: Stopped'

$lblTs = New-Object System.Windows.Forms.Label
$lblTs.Location = New-Object System.Drawing.Point(16, 36)
$lblTs.Size = New-Object System.Drawing.Size(470, 20)
$lblTs.Text = 'Tailscale: Not checked'

$lblEmail = New-Object System.Windows.Forms.Label
$lblEmail.Location = New-Object System.Drawing.Point(16, 68)
$lblEmail.Size = New-Object System.Drawing.Size(470, 18)
$lblEmail.Text = 'Google Email (same account as Antigravity):'

$txtEmail = New-Object System.Windows.Forms.TextBox
$txtEmail.Location = New-Object System.Drawing.Point(16, 88)
$txtEmail.Size = New-Object System.Drawing.Size(470, 24)
$txtEmail.Text = $cfg.allowedEmail

$lblCid = New-Object System.Windows.Forms.Label
$lblCid.Location = New-Object System.Drawing.Point(16, 122)
$lblCid.Size = New-Object System.Drawing.Size(300, 18)
$lblCid.Text = 'Google OAuth Client ID (Origin: https://zishaan1911.github.io):'

$btnConsole = New-Object System.Windows.Forms.Button
$btnConsole.Location = New-Object System.Drawing.Point(346, 118)
$btnConsole.Size = New-Object System.Drawing.Size(140, 24)
$btnConsole.Text = 'Google Cloud Console'
$btnConsole.Add_Click({ Start-Process 'https://console.cloud.google.com/apis/credentials' })

$txtCid = New-Object System.Windows.Forms.TextBox
$txtCid.Location = New-Object System.Drawing.Point(16, 144)
$txtCid.Size = New-Object System.Drawing.Size(470, 24)
$txtCid.Text = $cfg.googleClientId

$lblRoots = New-Object System.Windows.Forms.Label
$lblRoots.Location = New-Object System.Drawing.Point(16, 178)
$lblRoots.Size = New-Object System.Drawing.Size(470, 18)
$lblRoots.Text = 'Allowed Workspace Folders:'

$lstRoots = New-Object System.Windows.Forms.ListBox
$lstRoots.Location = New-Object System.Drawing.Point(16, 198)
$lstRoots.Size = New-Object System.Drawing.Size(370, 110)
foreach ($r in $cfg.allowedRoots) { [void]$lstRoots.Items.Add($r) }

$btnAddRoot = New-Object System.Windows.Forms.Button
$btnAddRoot.Location = New-Object System.Drawing.Point(396, 198)
$btnAddRoot.Size = New-Object System.Drawing.Size(90, 28)
$btnAddRoot.Text = 'Add Folder'
$btnAddRoot.Add_Click({
  $dlg = New-Object System.Windows.Forms.FolderBrowserDialog
  if ($dlg.ShowDialog() -eq 'OK' -and -not $lstRoots.Items.Contains($dlg.SelectedPath)) {
    [void]$lstRoots.Items.Add($dlg.SelectedPath)
  }
})

$btnRemRoot = New-Object System.Windows.Forms.Button
$btnRemRoot.Location = New-Object System.Drawing.Point(396, 234)
$btnRemRoot.Size = New-Object System.Drawing.Size(90, 28)
$btnRemRoot.Text = 'Remove'
$btnRemRoot.Add_Click({
  if ($lstRoots.SelectedIndex -ge 0 -and $lstRoots.Items.Count -gt 1) {
    $lstRoots.Items.RemoveAt($lstRoots.SelectedIndex)
  }
})

$chkStartup = New-Object System.Windows.Forms.CheckBox
$chkStartup.Location = New-Object System.Drawing.Point(16, 320)
$chkStartup.Size = New-Object System.Drawing.Size(220, 24)
$chkStartup.Text = 'Start with Windows'
$chkStartup.Checked = (Test-Path $StartupLink)

$btnStart = New-Object System.Windows.Forms.Button
$btnStart.Location = New-Object System.Drawing.Point(16, 356)
$btnStart.Size = New-Object System.Drawing.Size(230, 34)
$btnStart.Text = 'Save && Start Bridge'
$btnStart.Add_Click({
  $roots = @()
  foreach ($item in $lstRoots.Items) { $roots += [string]$item }
  Save-AircConfig $txtEmail.Text $txtCid.Text $roots
  Set-StartupShortcut $chkStartup.Checked
  Start-Bridge
})

$btnStop = New-Object System.Windows.Forms.Button
$btnStop.Location = New-Object System.Drawing.Point(256, 356)
$btnStop.Size = New-Object System.Drawing.Size(230, 34)
$btnStop.Text = 'Stop Bridge'
$btnStop.Add_Click({ Stop-Bridge })

$btnOpen = New-Object System.Windows.Forms.Button
$btnOpen.Location = New-Object System.Drawing.Point(16, 400)
$btnOpen.Size = New-Object System.Drawing.Size(230, 34)
$btnOpen.Text = 'Open Web App'
$btnOpen.Add_Click({ Start-Process (Get-WebAppUrl) })

$btnCopy = New-Object System.Windows.Forms.Button
$btnCopy.Location = New-Object System.Drawing.Point(256, 400)
$btnCopy.Size = New-Object System.Drawing.Size(230, 34)
$btnCopy.Text = 'Copy Phone Link'
$btnCopy.Add_Click({
  [System.Windows.Forms.Clipboard]::SetText((Get-WebAppUrl))
  [System.Windows.Forms.MessageBox]::Show('Copied AIRC link to clipboard.', 'AIRC Bridge') | Out-Null
})

$form.Controls.AddRange(@($lblBridge, $lblTs, $lblEmail, $txtEmail, $lblCid, $btnConsole, $txtCid, $lblRoots, $lstRoots, $btnAddRoot, $btnRemRoot, $chkStartup, $btnStart, $btnStop, $btnOpen, $btnCopy))

$tray = New-Object System.Windows.Forms.NotifyIcon
$tray.Icon = [System.Drawing.SystemIcons]::Application
$tray.Text = 'AIRC Bridge'
$tray.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip
[void]$menu.Items.Add('Open AIRC Bridge', $null, { $form.Show(); $form.WindowState = 'Normal'; $form.Activate() })
[void]$menu.Items.Add('Open Web App', $null, { Start-Process (Get-WebAppUrl) })
[void]$menu.Items.Add('Exit', $null, {
  $script:AllowExit = $true
  Stop-Bridge
  $tray.Visible = $false
  $form.Close()
})
$tray.ContextMenuStrip = $menu
$tray.Add_DoubleClick({ $form.Show(); $form.WindowState = 'Normal'; $form.Activate() })

$form.Add_FormClosing({
  param($s, $e)
  if (-not $script:AllowExit) {
    $e.Cancel = $true
    $form.Hide()
    $tray.ShowBalloonTip(2000, 'AIRC Bridge', 'Running in system tray. Right-click icon to Exit.', [System.Windows.Forms.ToolTipIcon]::Info)
  }
})

Start-Bridge
[System.Windows.Forms.Application]::Run($form)
