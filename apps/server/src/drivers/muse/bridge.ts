import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

export class BridgeError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'BridgeError'
  }
}

export interface BridgeTransport {
  call<T = Record<string, unknown>>(
    proxyUrl: string,
    method: string,
    params: Record<string, unknown>,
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

function resolvePythonBin(): string {
  if (process.env.MUSE_PYTHON_BIN && existsSync(process.env.MUSE_PYTHON_BIN)) {
    return process.env.MUSE_PYTHON_BIN
  }
  const candidates = [
    fileURLToPath(new URL('../../../python/.venv/Scripts/python.exe', import.meta.url)),
    fileURLToPath(new URL('../../../python/.venv/bin/python', import.meta.url)),
  ]
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  return process.platform === 'win32' ? 'python' : 'python3'
}

function resolveBridgeScript(): string {
  return fileURLToPath(new URL('../../../python/muse_bridge.py', import.meta.url))
}

function buildIsolatedEnv(proxyUrl: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']) {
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
    const proc = spawn(this.pythonBin, [this.scriptPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: buildIsolatedEnv(this.proxyUrl),
    })
    this.proc = proc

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

    const failAll = (reason: string) => {
      for (const [id, item] of this.pending) {
        clearTimeout(item.timer)
        item.reject(new BridgeError('BRIDGE_UNAVAILABLE', reason))
        this.pending.delete(id)
      }
      if (this.proc === proc) this.proc = null
    }

    proc.once('error', (err) => {
      failAll(
        `无法启动 Python 协议桥接进程（请先运行 scripts/setup-muse-python.ps1）：${err.message}`,
      )
    })
    proc.once('exit', (code) => {
      failAll(`协议桥接进程已退出 (code=${code ?? 'signal'})`)
    })
  }

  call<T>(method: string, params: Record<string, unknown>, timeoutMs = 30000): Promise<T> {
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
    if (!proc || proc.exitCode !== null) return
    await new Promise<void>((resolve) => {
      const killTimer = setTimeout(() => {
        try {
          proc.kill('SIGKILL')
        } catch {}
        resolve()
      }, 1500)
      proc.once('exit', () => {
        clearTimeout(killTimer)
        resolve()
      })
      try {
        proc.stdin.end()
      } catch {
        try {
          proc.kill()
        } catch {}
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
  private pythonBin: string
  private scriptPath: string
  private maxBuckets: number

  constructor(opts?: { pythonBin?: string; scriptPath?: string; maxBuckets?: number }) {
    this.pythonBin = opts?.pythonBin ?? resolvePythonBin()
    this.scriptPath = opts?.scriptPath ?? resolveBridgeScript()
    this.maxBuckets = opts?.maxBuckets ?? 16
  }

  private getWorker(proxyUrl: string): BucketWorker {
    const key = proxyUrl.trim()
    let worker = this.workers.get(key)
    if (worker) return worker
    if (this.workers.size >= this.maxBuckets) {
      // Evict least-recently-used worker bucket
      let oldestKey = ''
      let oldestTs = Infinity
      for (const [k, w] of this.workers) {
        if (w.lastUsedAt < oldestTs) {
          oldestTs = w.lastUsedAt
          oldestKey = k
        }
      }
      if (oldestKey !== '') {
        const old = this.workers.get(oldestKey)
        this.workers.delete(oldestKey)
        void old?.close()
      }
    }
    worker = new BucketWorker(key, this.pythonBin, this.scriptPath)
    this.workers.set(key, worker)
    return worker
  }

  call<T = Record<string, unknown>>(
    proxyUrl: string,
    method: string,
    params: Record<string, unknown>,
    timeoutMs = 30000,
  ): Promise<T> {
    return this.getWorker(proxyUrl).call<T>(method, params, timeoutMs)
  }

  async closeAccount(accountId: string): Promise<void> {
    await Promise.all(
      [...this.workers.values()].map((w) => w.call('account.close', { accountId }, 3000).catch(() => {})),
    )
  }

  async closeAll(): Promise<void> {
    const all = [...this.workers.values()]
    this.workers.clear()
    await Promise.all(all.map((w) => w.close()))
  }
}
