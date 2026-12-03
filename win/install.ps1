param([switch]$NoLaunch)

$RepoRoot = Split-Path -Parent $PSScriptRoot
$AppScript = Join-Path $PSScriptRoot 'airc-app.ps1'
$Args = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -STA -File `"$AppScript`""

$StartMenuLink = Join-Path ([Environment]::GetFolderPath('Programs')) 'AIRC Bridge.lnk'
$DesktopLink = Join-Path ([Environment]::GetFolderPath('Desktop')) 'AIRC Bridge.lnk'

$ws = New-Object -ComObject WScript.Shell
foreach ($linkPath in @($StartMenuLink, $DesktopLink)) {
  $sc = $ws.CreateShortcut($linkPath)
  $sc.TargetPath = 'powershell.exe'
  $sc.Arguments = $Args
  $sc.WorkingDirectory = $RepoRoot
  $sc.Save()
}

Write-Host "Installed AIRC Bridge shortcuts:"
Write-Host "  Start Menu: $StartMenuLink"
Write-Host "  Desktop:    $DesktopLink"

if (-not $NoLaunch) {
  Start-Process powershell.exe -ArgumentList $Args -WorkingDirectory $RepoRoot
}
