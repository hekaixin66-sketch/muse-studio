import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    return code === 'EPERM'
  }
}

export interface DirLock {
  path: string
  release: () => void
}

/**
 * Race-hardened cross-platform directory lock using exclusive `wx` creation + unique holder token
 * + atomic tombstone rename for stale lock recovery (prevents two racing processes from deleting
 * each other's fresh lock).
 */
export function acquireDirLock(dir: string): DirLock {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') {
    try {
      chmodSync(dir, 0o700)
    } catch {}
  }

  const lockPath = join(dir, 'fleet.lock')
  const token = randomUUID()
  const payload = JSON.stringify({
    pid: process.pid,
    token,
    startedAt: new Date().toISOString(),
  })

  const tryCreate = () =>
    writeFileSync(lockPath, payload, { flag: 'wx', encoding: 'utf8', mode: 0o600 })

  let acquired = false
  for (let attempt = 0; attempt < 3 && !acquired; attempt++) {
    try {
      tryCreate()
      acquired = true
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      let holderPid = 0
      try {
        const existing = JSON.parse(readFileSync(lockPath, 'utf8')) as { pid?: number }
        holderPid = Number(existing.pid ?? 0)
      } catch {
        holderPid = 0
      }
      if (holderPid && isProcessAlive(holderPid)) {
        throw new Error(
          `数据目录已被另一 Muse 实例占用（PID ${holderPid}），请先关闭旧实例或使用不同的 MUSE_DATA_DIR`,
        )
      }
      // Atomically move stale lock to a unique tombstone before removing it
      const tombstone = `${lockPath}.stale.${randomUUID()}`
      try {
        renameSync(lockPath, tombstone)
        try {
          unlinkSync(tombstone)
        } catch {}
      } catch (renameErr) {
        if ((renameErr as NodeJS.ErrnoException).code !== 'ENOENT') {
          try {
            unlinkSync(lockPath)
          } catch {}
        }
      }
    }
  }

  if (!acquired) {
    throw new Error('数据目录锁定竞争失败，请确认没有其他 Muse 实例正在同时启动')
  }

  let released = false
  const release = () => {
    if (released) return
    released = true
    try {
      const current = JSON.parse(readFileSync(lockPath, 'utf8')) as { pid?: number; token?: string }
      if (current.pid === process.pid && (!current.token || current.token === token)) {
        unlinkSync(lockPath)
      }
    } catch {}
  }

  return { path: lockPath, release }
}
