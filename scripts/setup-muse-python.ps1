$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$pyDir = Join-Path $root 'apps\server\python'
$venvDir = Join-Path $pyDir '.venv'
$reqFile = Join-Path $pyDir 'requirements.txt'

if (-not (Test-Path $venvDir)) {
  Write-Host "Creating Python venv at $venvDir ..."
  python -m venv $venvDir
}

$pyExe = Join-Path $venvDir 'Scripts\python.exe'
& $pyExe -m pip install --upgrade pip
& $pyExe -m pip install -r $reqFile
& $pyExe -c "import muse_cli, muse_cli.gateway, curl_cffi; print('OK muse-cli', getattr(muse_cli, '__version__', 'installed'), 'curl_cffi', curl_cffi.__version__)"
