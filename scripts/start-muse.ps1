param(
  [int]$Port = 4317,
  [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot

$ServerEntry = Join-Path $RepoRoot 'apps\server\dist\index.js'
if (-not (Test-Path $ServerEntry)) {
  Write-Host '[Muse Studio] First launch: building workspace...'
  & pnpm build
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

$env:MUSE_PORT = "$Port"
$Url = "http://127.0.0.1:$Port"

if (-not $NoBrowser) {
  Start-Job -ScriptBlock {
    param($TargetUrl)
    for ($i = 0; $i -lt 30; $i++) {
      try {
        $null = Invoke-WebRequest -Uri "$TargetUrl/api/settings" -UseBasicParsing -TimeoutSec 1
        Start-Process $TargetUrl
        break
      } catch {
        Start-Sleep -Milliseconds 300
      }
    }
  } -ArgumentList $Url | Out-Null
}

Write-Host "[Muse Studio] Starting local control plane on $Url ..."
& node $ServerEntry
