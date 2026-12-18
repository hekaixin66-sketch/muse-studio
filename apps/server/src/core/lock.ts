import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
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

export function acquireDirLock(dir: string): DirLock {
  mkdirSync(dir, { recursive: true })
  const lockPath = join(dir, 'fleet.lock')
  const payload = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })

  const tryCreate = () => writeFileSync(lockPath, payload, { flag: 'wx', encoding: 'utf8' })

  try {
    tryCreate()
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
    let holderPid = 0
    try {
      const existing = JSON.parse(readFileSync(lockPath, 'utf8')) as { pid?: number }
      holderPid = Number(existing.pid ?? 0)
    } catch {
      holderPid = 0
    }
    if (holderPid && holderPid !== process.pid && isProcessAlive(holderPid)) {
      throw new Error(
        `数据目录已被另一 Muse 实例占用（PID ${holderPid}），请先关闭旧实例或使用不同的 MUSE_DATA_DIR`,
      )
    }
    try {
      unlinkSync(lockPath)
    } catch {}
    tryCreate()
  }

  let released = false
  const release = () => {
    if (released) return
    released = true
    try {
      const current = JSON.parse(readFileSync(lockPath, 'utf8')) as { pid?: number }
      if (current.pid === process.pid) unlinkSync(lockPath)
    } catch {}
  }

  return { path: lockPath, release }
}
