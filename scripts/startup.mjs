#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const action = (process.argv[2] ?? 'status').toLowerCase()
const port = Number(process.env.MUSE_PORT ?? 4317)
const serverEntry = join(repoRoot, 'apps', 'server', 'dist', 'index.js')

if (!['install', 'uninstall', 'status'].includes(action)) {
  console.error('Usage: node scripts/startup.mjs <install|uninstall|status>')
  process.exit(1)
}

function xmlEscape(s) {
  return s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

function systemdQuote(s) {
  return '"' + s.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%') + '"'
}

export function buildMacOsPlist({ nodePath, entry, cwd, dataDir, portNum, logDir }) {
  const pathEnv = `${dirname(nodePath)}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.muse-studio.server</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(nodePath)}</string>
    <string>${xmlEscape(entry)}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(cwd)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>MUSE_PORT</key>
    <string>${portNum}</string>
    <key>MUSE_DATA_DIR</key>
    <string>${xmlEscape(dataDir)}</string>
    <key>PATH</key>
    <string>${xmlEscape(pathEnv)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>StandardOutPath</key>
  <string>${xmlEscape(join(logDir, 'muse-studio.out.log'))}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(join(logDir, 'muse-studio.err.log'))}</string>
</dict>
</plist>
`
}

export function buildLinuxSystemdUnit({ nodePath, entry, cwd, dataDir, portNum }) {
  const pathEnv = `${dirname(nodePath)}:/usr/local/bin:/usr/bin:/bin`
  return `[Unit]
Description=Muse Studio Local Control Plane
After=network.target

[Service]
Type=simple
WorkingDirectory=${systemdQuote(cwd)}
ExecStart=${systemdQuote(nodePath)} ${systemdQuote(entry)}
Environment=MUSE_PORT=${portNum}
Environment=MUSE_DATA_DIR=${systemdQuote(dataDir)}
Environment=PATH=${systemdQuote(pathEnv)}
UMask=0077
Restart=on-failure
RestartSec=10
TimeoutStopSec=20
KillMode=mixed

[Install]
WantedBy=default.target
`
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]

if (isMain) {
  const dataDir = process.env.MUSE_DATA_DIR ?? join(repoRoot, 'data')

  if (process.platform === 'win32') {
    const startupDir = join(
      process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'),
      'Microsoft',
      'Windows',
      'Start Menu',
      'Programs',
      'Startup',
    )
    const lnkPath = join(startupDir, 'Muse Studio.lnk')
    if (action === 'status') {
      console.log({ platform: 'win32', backend: 'windows-startup', installed: existsSync(lnkPath), path: lnkPath })
    } else if (action === 'install') {
      const ps = join(repoRoot, 'scripts', 'install-startup.ps1')
      const res = spawnSync(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps, '-Port', String(port)],
        { stdio: 'inherit' },
      )
      process.exit(res.status ?? 0)
    } else {
      const ps = join(repoRoot, 'scripts', 'uninstall-startup.ps1')
      const res = spawnSync(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps],
        { stdio: 'inherit' },
      )
      process.exit(res.status ?? 0)
    }
  } else if (process.platform === 'darwin') {
    const plistPath = join(homedir(), 'Library', 'LaunchAgents', 'com.muse-studio.server.plist')
    const logDir = join(homedir(), 'Library', 'Logs', 'MuseStudio')
    const uid = typeof process.getuid === 'function' ? process.getuid() : 501
    if (action === 'status') {
      const loaded =
        spawnSync('launchctl', ['print', `gui/${uid}/com.muse-studio.server`], { stdio: 'ignore' })
          .status === 0
      console.log({
        platform: 'darwin',
        backend: 'macos-launchd',
        installed: existsSync(plistPath),
        loaded,
        path: plistPath,
        logDir,
      })
    } else if (action === 'install') {
      if (!existsSync(serverEntry)) {
        console.error('[startup] Build first with `pnpm build` before installing startup service.')
        process.exit(1)
      }
      mkdirSync(dirname(plistPath), { recursive: true })
      mkdirSync(logDir, { recursive: true })
      writeFileSync(
        plistPath,
        buildMacOsPlist({
          nodePath: process.execPath,
          entry: serverEntry,
          cwd: repoRoot,
          dataDir,
          portNum: port,
          logDir,
        }),
        'utf8',
      )
      spawnSync('launchctl', ['bootout', `gui/${uid}/com.muse-studio.server`], { stdio: 'ignore' })
      const boot = spawnSync('launchctl', ['bootstrap', `gui/${uid}`, plistPath], { stdio: 'inherit' })
      if (boot.status !== 0) {
        spawnSync('launchctl', ['load', '-w', plistPath], { stdio: 'inherit' })
      }
      console.log(`[startup] Installed macOS LaunchAgent: ${plistPath}`)
    } else {
      spawnSync('launchctl', ['bootout', `gui/${uid}/com.muse-studio.server`], { stdio: 'ignore' })
      if (existsSync(plistPath)) unlinkSync(plistPath)
      console.log(`[startup] Removed macOS LaunchAgent: ${plistPath}`)
    }
  } else if (process.platform === 'linux') {
    const unitPath = join(homedir(), '.config', 'systemd', 'user', 'muse-studio.service')
    if (action === 'status') {
      const active =
        spawnSync('systemctl', ['--user', 'is-active', 'muse-studio.service'], { stdio: 'ignore' })
          .status === 0
      console.log({
        platform: 'linux',
        backend: 'linux-systemd-user',
        installed: existsSync(unitPath),
        active,
        path: unitPath,
      })
    } else if (action === 'install') {
      if (!existsSync(serverEntry)) {
        console.error('[startup] Build first with `pnpm build` before installing startup service.')
        process.exit(1)
      }
      mkdirSync(dirname(unitPath), { recursive: true })
      writeFileSync(
        unitPath,
        buildLinuxSystemdUnit({
          nodePath: process.execPath,
          entry: serverEntry,
          cwd: repoRoot,
          dataDir,
          portNum: port,
        }),
        { encoding: 'utf8', mode: 0o600 },
      )
      spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'inherit' })
      const en = spawnSync('systemctl', ['--user', 'enable', '--now', 'muse-studio.service'], {
        stdio: 'inherit',
      })
      if (en.status !== 0) {
        console.warn('[startup] Unit written, but systemd --user session is unavailable in this shell.')
      } else {
        console.log(`[startup] Enabled systemd user service: ${unitPath}`)
        console.log('  Tip for headless VPS: run `loginctl enable-linger $USER` to keep running after logout.')
      }
    } else {
      spawnSync('systemctl', ['--user', 'disable', '--now', 'muse-studio.service'], { stdio: 'ignore' })
      if (existsSync(unitPath)) unlinkSync(unitPath)
      spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' })
      console.log(`[startup] Removed systemd user service: ${unitPath}`)
    }
  } else {
    console.error(`[startup] Unsupported platform: ${process.platform}`)
    process.exit(1)
  }
}
