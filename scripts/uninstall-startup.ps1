$ErrorActionPreference = 'Stop'
$StartupDir = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup'
$ShortcutPath = Join-Path $StartupDir 'Muse Studio.lnk'

if (Test-Path $ShortcutPath) {
  Remove-Item $ShortcutPath -Force
  Write-Host "[Muse Studio] Removed Windows Startup shortcut: $ShortcutPath"
} else {
  Write-Host "[Muse Studio] No Windows Startup shortcut found at: $ShortcutPath"
}
