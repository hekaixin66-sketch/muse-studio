#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const args = process.argv.slice(2)

let port = Number(process.env.MUSE_PORT ?? 4317)
let noBrowser = Boolean(process.env.CI)

for (let i = 0; i < args.length; i++) {
  const a = args[i].toLowerCase()
  if ((a === '--port' || a === '-port') && args[i + 1]) {
    port = Number(args[++i]) || 4317
  } else if (a === '--no-browser' || a === '-nobrowser') {
    noBrowser = true
  }
}

const serverEntry = join(repoRoot, 'apps', 'server', 'dist', 'index.js')
const webEntry = join(repoRoot, 'apps', 'web', 'dist', 'index.html')

if (!existsSync(serverEntry) || !existsSync(webEntry)) {
  console.log('[Muse Studio] First launch: building workspace...')
  const pnpmCmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
  const build = spawnSync(pnpmCmd, ['build'], {
    cwd: repoRoot,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  })
  if (build.status !== 0) process.exit(build.status ?? 1)
}

function openBrowser(url) {
  if (process.platform === 'win32') {
    spawn('cmd.exe', ['/d', '/c', 'start', '', url], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    }).unref()
  } else if (process.platform === 'darwin') {
    spawn('open', [url], { detached: true, stdio: 'ignore' }).unref()
  } else if (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) {
    spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref()
  }
}

const url = `http://127.0.0.1:${port}`
console.log(`[Muse Studio] Starting local control plane on ${url} ...`)

const child = spawn(process.execPath, [serverEntry], {
  cwd: repoRoot,
  stdio: 'inherit',
  env: { ...process.env, MUSE_PORT: String(port) },
})

if (!noBrowser) {
  ;(async () => {
    for (let i = 0; i < 35; i++) {
      if (child.exitCode !== null) return
      try {
        const res = await fetch(`${url}/api/settings`, { signal: AbortSignal.timeout(800) })
        if (res.ok) {
          openBrowser(url)
          return
        }
      } catch {}
      await wait(300)
    }
  })()
}

for (const sig of ['SIGINT', 'SIGTERM', ...(process.platform === 'win32' ? [] : ['SIGHUP'])]) {
  process.on(sig, () => {
    if (child.exitCode === null) {
      try {
        child.kill(sig)
      } catch {}
    }
  })
}

child.on('exit', (code) => {
  process.exit(code ?? 0)
})
