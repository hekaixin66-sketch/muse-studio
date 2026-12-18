#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const pyDir = join(repoRoot, 'apps', 'server', 'python')
const venvDir = join(pyDir, '.venv')
const reqFile = join(pyDir, 'requirements.txt')
const isWin = process.platform === 'win32'
const recreate = process.argv.includes('--recreate')

function probePython(cmd, prefixArgs = []) {
  const res = spawnSync(
    cmd,
    [
      ...prefixArgs,
      '-c',
      'import sys, platform; print(f"{sys.version_info[0]}.{sys.version_info[1]}.{sys.version_info[2]}|{sys.executable}|{platform.machine()}")',
    ],
    { encoding: 'utf8', windowsHide: true },
  )
  if (res.status !== 0 || !res.stdout) return null
  const [verStr, exe, arch] = res.stdout.trim().split('|')
  const [maj, min] = (verStr || '').split('.').map(Number)
  if (!maj || maj < 3 || (maj === 3 && min < 10)) {
    return { cmd, prefixArgs, verStr, exe, arch, tooOld: true }
  }
  return { cmd, prefixArgs, verStr, exe, arch, tooOld: false }
}

function findSuitablePython() {
  const candidates = []
  if (process.env.MUSE_PYTHON_BIN) {
    candidates.push([process.env.MUSE_PYTHON_BIN, []])
  }
  if (isWin) {
    candidates.push(['py', ['-3']], ['python', []], ['python3', []])
  } else {
    candidates.push(
      ['/opt/homebrew/bin/python3', []],
      ['/usr/local/bin/python3', []],
      ['python3', []],
      ['python', []],
    )
  }

  let oldFound = null
  for (const [cmd, args] of candidates) {
    const info = probePython(cmd, args)
    if (!info) continue
    if (info.tooOld) {
      oldFound = oldFound ?? info
      continue
    }
    return info
  }

  if (oldFound) {
    console.error(
      `[setup:python] Found Python ${oldFound.verStr} (${oldFound.exe}), but muse-cli requires Python >= 3.10.`,
    )
    if (process.platform === 'darwin') {
      console.error('  Hint (macOS): brew install python@3.12')
    } else if (process.platform === 'linux') {
      console.error('  Hint (Ubuntu/Debian): sudo apt update && sudo apt install -y python3.12 python3.12-venv')
    }
    process.exit(1)
  }

  console.error('[setup:python] No Python >= 3.10 executable found.')
  if (isWin) {
    console.error('  Hint (Windows): Install Python 3.12+ from https://www.python.org/downloads/ (check "Add to PATH").')
  } else if (process.platform === 'darwin') {
    console.error('  Hint (macOS): brew install python@3.12')
  } else {
    console.error('  Hint (Linux): sudo apt update && sudo apt install -y python3 python3-venv python3-pip')
  }
  process.exit(1)
}

function runOrFail(cmd, args, label) {
  const res = spawnSync(cmd, args, { stdio: 'inherit', windowsHide: true })
  if (res.status !== 0) {
    console.error(`[setup:python] Failed at step: ${label}`)
    process.exit(res.status ?? 1)
  }
}

const py = findSuitablePython()
console.log(`[setup:python] Using Python ${py.verStr} (${py.arch}) -> ${py.exe}`)

const venvPy = isWin
  ? join(venvDir, 'Scripts', 'python.exe')
  : join(venvDir, 'bin', 'python')

if (recreate && existsSync(venvDir)) {
  console.log(`[setup:python] Removing existing venv at ${venvDir} ...`)
  rmSync(venvDir, { recursive: true, force: true })
}

if (!existsSync(venvPy)) {
  console.log(`[setup:python] Creating isolated virtualenv at ${venvDir} ...`)
  const res = spawnSync(py.cmd, [...py.prefixArgs, '-m', 'venv', venvDir], {
    encoding: 'utf8',
    windowsHide: true,
  })
  if (res.status !== 0) {
    if (res.stdout) process.stdout.write(res.stdout)
    if (res.stderr) process.stderr.write(res.stderr)
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`.toLowerCase()
    if (process.platform === 'linux' && (combined.includes('ensurepip') || combined.includes('venv'))) {
      console.error('\n[setup:python] Missing system venv package on Linux.')
      console.error('  Ubuntu/Debian: sudo apt update && sudo apt install -y python3-venv python3-pip')
      console.error('  Fedora/RHEL:   sudo dnf install -y python3-pip')
    }
    process.exit(res.status ?? 1)
  }
}

// Prefer uv if installed for fast deterministic installs; fallback to standard pip
const hasUv = spawnSync('uv', ['--version'], { stdio: 'ignore', windowsHide: true }).status === 0
if (hasUv) {
  console.log('[setup:python] Installing protocol dependencies via uv ...')
  runOrFail(
    'uv',
    ['pip', 'install', '--python', venvPy, '--only-binary=curl_cffi', '-r', reqFile],
    'uv pip install',
  )
} else {
  runOrFail(venvPy, ['-m', 'pip', 'install', '--upgrade', 'pip'], 'upgrade pip')
  runOrFail(
    venvPy,
    ['-m', 'pip', 'install', '--only-binary=curl_cffi', '-r', reqFile],
    'pip install requirements',
  )
}

runOrFail(
  venvPy,
  [
    '-c',
    'import platform, muse_cli, muse_cli.gateway, curl_cffi; print("OK muse-cli", getattr(muse_cli, "__version__", "installed"), "curl_cffi", curl_cffi.__version__, platform.system(), platform.machine())',
  ],
  'verify imports',
)
