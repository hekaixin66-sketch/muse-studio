import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { accessSync, constants as fsConstants, existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { sanitizeChildEnv } from '../../vault/index.js'

export class BridgeError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly preSend = false,
  ) {
    super(message)
    this.name = 'BridgeError'
  }
}

export function isTransientBridgeError(error: unknown): boolean {
  return (
    error instanceof BridgeError &&
    ['VM_UNAVAILABLE', 'RATE_LIMITED', 'TIMEOUT', 'NETWORK_ERROR'].includes(error.code)
  )
}

export type BridgeParams = Record<string, unknown> & { vmId?: string }

export interface BridgeTransport {
  call<T = Record<string, unknown>>(
    proxyUrl: string,
    method: string,
    params: BridgeParams,
    timeoutMs?: number,
  ): Promise<T>
  closeAccount(accountId: string): Promise<void>
  closeAll(): Promise<void>
}

interface PendingCall {
  resolve: (value: any) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

function isExecutable(p: string): boolean {
  if (!existsSync(p)) return false
  if (process.platform === 'win32') return true
  try {
    accessSync(p, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

function findSystemPython(): string | null {
  const names =
    process.platform === 'win32' ? ['python.exe', 'python3.exe'] : ['python3', 'python']
  const pathEnv = process.env.PATH ?? ''
  for (const name of names) {
    for (const dir of pathEnv.split(delimiter)) {
      if (!dir) continue
      const full = join(dir, name)
      if (isExecutable(full)) return full
    }
  }
  return null
}

export function detectPythonRuntime(): {
  available: boolean
  source: 'env' | 'venv' | 'system' | 'missing'
  executable: string | null
} {
  const envBin = process.env.MUSE_PYTHON_BIN?.trim()
  if (envBin) {
    return isExecutable(envBin)
      ? { available: true, source: 'env', executable: envBin }
      : { available: false, source: 'missing', executable: envBin }
  }
  const winVenv = fileURLToPath(new URL('../../../python/.venv/Scripts/python.exe', import.meta.url))
  const posixVenv3 = fileURLToPath(new URL('../../../python/.venv/bin/python3', import.meta.url))
  const posixVenv = fileURLToPath(new URL('../../../python/.venv/bin/python', import.meta.url))
  const ordered =
    process.platform === 'win32'
      ? [winVenv, posixVenv3, posixVenv]
      : [posixVenv3, posixVenv, winVenv]

  for (const c of ordered) {
    if (isExecutable(c)) return { available: true, source: 'venv', executable: c }
  }
  const sys = findSystemPython()
  if (sys) return { available: true, source: 'system', executable: sys }
  return { available: false, source: 'missing', executable: null }
}

function resolvePythonBin(): string {
  const info = detectPythonRuntime()
  if (info.executable && info.available) return info.executable
  if (process.env.MUSE_PYTHON_BIN?.trim()) return process.env.MUSE_PYTHON_BIN.trim()
  return process.platform === 'win32' ? 'python' : 'python3'
}

function resolveBridgeScript(): string {
  return fileURLToPath(new URL('../../../python/muse_bridge.py', import.meta.url))
}

export function buildIsolatedEnv(proxyUrl: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = sanitizeChildEnv(process.env)
  for (const key of [
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'NO_PROXY',
    'http_proxy',
    'https_proxy',
    'all_proxy',
    'no_proxy',
  ]) {
    delete env[key]
  }
  env.PYTHONUTF8 = '1'
  env.PYTHONIOENCODING = 'utf-8'
  env.PYTHONUNBUFFERED = '1'
  if (proxyUrl) {
    env.HTTP_PROXY = proxyUrl
    env.HTTPS_PROXY = proxyUrl
    env.ALL_PROXY = proxyUrl
    env.http_proxy = proxyUrl
    env.https_proxy = proxyUrl
    env.all_proxy = proxyUrl
  }
  return env
}

const activeWorkers = new Set<ChildProcessWithoutNullStreams>()
let exitHookRegistered = false

function forceKillProcessTree(proc: ChildProcessWithoutNullStreams, signal: 'SIGTERM' | 'SIGKILL') {
  const pid = proc.pid
  if (!pid || proc.exitCode !== null) return
  if (process.platform === 'win32') {
    if (signal === 'SIGKILL') {
      try {
        spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
        })
      } catch {
        try {
          proc.kill()
        } catch {}
      }
    } else {
      try {
        proc.kill()
      } catch {}
    }
    return
  }
  try {
    // Kill entire POSIX process group created via detached: true
    process.kill(-pid, signal)
  } catch {
    try {
      proc.kill(signal)
    } catch {}
  }
}

function registerExitHook() {
  if (exitHookRegistered) return
  exitHookRegistered = true
  process.once('exit', () => {
    for (const proc of activeWorkers) {
      forceKillProcessTree(proc, 'SIGKILL')
    }
    activeWorkers.clear()
  })
}

/**
 * One persistent stdio NDJSON Python worker bound to a single immutable proxy URL.
 * Zero open TCP ports, zero global os.environ mutation, automatic exit on stdin EOF.
 */
class BucketWorker {
  private proc: ChildProcessWithoutNullStreams | null = null
  private pending = new Map<string, PendingCall>()
  private seq = 0
  private closed = false
  lastUsedAt = Date.now()

  get pendingCount() {
    return this.pending.size
  }

  constructor(
    readonly proxyUrl: string,
    private pythonBin: string,
    private scriptPath: string,
  ) {}

  private ensureStarted() {
    if (this.closed) throw new BridgeError('BRIDGE_CLOSED', '协议桥接器已关闭')
    if (this.proc && this.proc.exitCode === null && !this.proc.killed) return
    if (!existsSync(this.scriptPath)) {
      throw new BridgeError('BRIDGE_MISSING', '未找到 Python 协议桥接脚本 muse_bridge.py')
    }
    registerExitHook()
    const proc = spawn(this.pythonBin, [this.scriptPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
      env: buildIsolatedEnv(this.proxyUrl),
    })
    this.proc = proc
    activeWorkers.add(proc)

    const rl = createInterface({ input: proc.stdout })
    rl.on('line', (line) => {
      const trimmed = line.trim()
      if (!trimmed) return
      let msg: { id?: string; ok?: boolean; result?: unknown; error?: { code?: string; message?: string } }
      try {
        msg = JSON.parse(trimmed)
      } catch {
        return
      }
      if (!msg.id) return
      const item = this.pending.get(String(msg.id))
      if (!item) return
      clearTimeout(item.timer)
      this.pending.delete(String(msg.id))
      if (msg.ok) item.resolve(msg.result)
      else
        item.reject(
          new BridgeError(msg.error?.code ?? 'BRIDGE_ERROR', msg.error?.message ?? '协议调用失败'),
        )
    })

    proc.stderr.on('data', () => {
      // Suppress noisy third-party stderr to prevent secret leakage into server logs
    })

    const failAll = (code: string, reason: string) => {
      activeWorkers.delete(proc)
      if (this.proc !== proc) return
      for (const [id, item] of this.pending) {
        clearTimeout(item.timer)
        item.reject(new BridgeError(code, reason))
        this.pending.delete(id)
      }
      this.proc = null
    }

    proc.stdin.on('error', () => {
      failAll('BRIDGE_UNAVAILABLE', 'Python 协议桥接管道已断开（请检查 pnpm setup:python）')
    })

    proc.once('error', (err) => {
      const isMissing = (err as NodeJS.ErrnoException).code === 'ENOENT'
      failAll(
        isMissing ? 'PYTHON_NOT_FOUND' : 'BRIDGE_UNAVAILABLE',
        `无法启动 Python 协议桥接进程（请先运行 pnpm setup:python）：${err.message}`,
      )
    })
    proc.once('exit', (code) => {
      failAll('BRIDGE_UNAVAILABLE', `协议桥接进程已退出 (code=${code ?? 'signal'})`)
    })
  }

  call<T>(method: string, params: BridgeParams, timeoutMs = 30000): Promise<T> {
    this.lastUsedAt = Date.now()
    this.ensureStarted()
    const proc = this.proc!
    const id = `r_${++this.seq}`
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new BridgeError('TIMEOUT', `协议调用 ${method} 超时`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        proc.stdin.write(JSON.stringify({ id, method, params }) + '\n')
      } catch {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new BridgeError('BRIDGE_UNAVAILABLE', '无法写入协议桥接管道'))
      }
    })
  }

  async close(): Promise<void> {
    this.closed = true
    const proc = this.proc
    this.proc = null
    for (const [, item] of this.pending) {
      clearTimeout(item.timer)
      item.reject(new BridgeError('BRIDGE_CLOSED', '协议桥接器已关闭'))
    }
    this.pending.clear()
    if (!proc || proc.exitCode !== null) {
      if (proc) activeWorkers.delete(proc)
      return
    }
    await new Promise<void>((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(termTimer)
        clearTimeout(killTimer)
        activeWorkers.delete(proc)
        resolve()
      }
      proc.once('close', finish)
      proc.once('exit', finish)
      const termTimer = setTimeout(() => {
        if (process.platform !== 'win32') forceKillProcessTree(proc, 'SIGTERM')
      }, 1500)
      const killTimer = setTimeout(() => {
        forceKillProcessTree(proc, 'SIGKILL')
        setTimeout(finish, 250)
      }, 2500)
      try {
        proc.stdin.end()
      } catch {
        forceKillProcessTree(proc, 'SIGTERM')
      }
    })
  }
}

/**
 * Per-proxy-bucket sidecar supervisor.
 * Accounts sharing the same proxy (or direct) share one persistent Python worker;
 * accounts with distinct static IPs get strictly isolated OS child processes.
 */
export class BridgePool implements BridgeTransport {
  private workers = new Map<string, BucketWorker>()
  // An inherited proxy can change while the previous bucket still has a cached gateway.
  private accountBuckets = new Map<string, Set<string>>()
  private pythonBin: string
  private scriptPath: string
  private maxBuckets: number
  private closed = false

  constructor(opts?: { pythonBin?: string; scriptPath?: string; maxBuckets?: number }) {
    this.pythonBin = opts?.pythonBin ?? resolvePythonBin()
    this.scriptPath = opts?.scriptPath ?? resolveBridgeScript()
    const configured = Number(process.env.MUSE_BRIDGE_MAX_BUCKETS?.trim() || 64)
    this.maxBuckets =
      opts?.maxBuckets ??
      (Number.isFinite(configured) ? Math.max(4, Math.min(128, Math.trunc(configured))) : 64)
  }

  private trimIdle(limit: number) {
    while (this.workers.size > limit) {
      let oldest: BucketWorker | undefined
      for (const worker of this.workers.values()) {
        if (!worker.pendingCount && (!oldest || worker.lastUsedAt < oldest.lastUsedAt))
          oldest = worker
      }
      if (!oldest) break // All busy. Reclaim overflow when a call settles.
      this.workers.delete(oldest.proxyUrl)
      for (const [id, keys] of this.accountBuckets) {
        keys.delete(oldest.proxyUrl)
        if (!keys.size) this.accountBuckets.delete(id)
      }
      void oldest.close()
    }
  }

  private getWorker(proxyUrl: string): BucketWorker {
    if (this.closed) throw new BridgeError('BRIDGE_CLOSED', '协议桥接池已关闭')
    const key = proxyUrl.trim()
    let worker = this.workers.get(key)
    if (worker) return worker
    this.trimIdle(this.maxBuckets - 1)
    worker = new BucketWorker(key, this.pythonBin, this.scriptPath)
    this.workers.set(key, worker)
    return worker
  }

  call<T = Record<string, unknown>>(
    proxyUrl: string,
    method: string,
    params: BridgeParams,
    timeoutMs = 30000,
  ): Promise<T> {
    const worker = this.getWorker(proxyUrl)
    const id = params.accountId
    if (typeof id === 'string' && params.usePool !== false) {
      const keys = this.accountBuckets.get(id) ?? new Set<string>()
      keys.add(worker.proxyUrl)
      this.accountBuckets.set(id, keys)
    }
    return worker.call<T>(method, params, timeoutMs).finally(() => this.trimIdle(this.maxBuckets))
  }

  async closeAccount(accountId: string): Promise<void> {
    const keys = this.accountBuckets.get(accountId)
    if (!keys) return
    this.accountBuckets.delete(accountId)
    await Promise.all(
      [...keys].map(async (key) => {
        try {
          await this.workers.get(key)?.call('account.close', { accountId }, 3000)
        } catch {
          // Best effort if the sidecar has already exited.
        }
      }),
    )
    this.trimIdle(this.maxBuckets)
  }

  async closeAll(): Promise<void> {
    this.closed = true
    const all = [...this.workers.values()]
    this.workers.clear()
    this.accountBuckets.clear()
    await Promise.all(all.map((w) => w.close()))
  }
}
