$links = @(
  (Join-Path ([Environment]::GetFolderPath('Programs')) 'AIRC Bridge.lnk'),
  (Join-Path ([Environment]::GetFolderPath('Desktop')) 'AIRC Bridge.lnk'),
  (Join-Path ([Environment]::GetFolderPath('Startup')) 'AIRC Bridge.lnk')
)

foreach ($link in $links) {
  if (Test-Path $link) {
    Remove-Item $link -Force
    Write-Host "Removed: $link"
  }
}
