param(
  [int]$Port = 4317
)

$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path -Parent $PSScriptRoot
$Launcher = Join-Path $RepoRoot 'scripts\start-muse.ps1'
$StartupDir = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup'
$ShortcutPath = Join-Path $StartupDir 'Muse Studio.lnk'

$Shell = New-Object -ComObject WScript.Shell
$Shortcut = $Shell.CreateShortcut($ShortcutPath)
$Shortcut.TargetPath = 'powershell.exe'
$Shortcut.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$Launcher`" -Port $Port -NoBrowser"
$Shortcut.WorkingDirectory = $RepoRoot
$Shortcut.Description = 'Muse Studio Local Fleet Manager'
$Shortcut.Save()

Write-Host "[Muse Studio] Installed Windows Startup shortcut: $ShortcutPath"
Write-Host "[Muse Studio] Control plane will start automatically on login at http://127.0.0.1:$Port"
