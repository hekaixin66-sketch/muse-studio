import { spawn } from 'node:child_process'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { Settings, type UpdateSettings } from '@muse/shared'
import type { z } from 'zod'

export interface Vault {
  get(key: string): Promise<string | undefined>
  set(key: string, value: string): Promise<void>
  delete(key: string): Promise<void>
}
export class MemoryVault implements Vault {
  private data = new Map<string, string>()
  async get(key: string) {
    return this.data.get(key)
  }
  async set(key: string, value: string) {
    this.data.set(key, value)
  }
  async delete(key: string) {
    this.data.delete(key)
  }
}
async function read(path: string) {
  try {
    return await readFile(path, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
}
async function replace(path: string, value: string) {
  const tmp = path + '.' + randomUUID()
  await writeFile(tmp, value, { mode: 0o600 })
  await rename(tmp, path)
}
// Only fixed code goes on the command line. Both directions use base64 on anonymous pipes.
function dpapi(action: 'Protect' | 'Unprotect', input: Buffer) {
  if (process.platform !== 'win32') throw new Error('需要 Windows DPAPI')
  const script = `$ErrorActionPreference='Stop'
 Add-Type -AssemblyName System.Security
 $data=[Convert]::FromBase64String([Console]::In.ReadToEnd())
 $out=[Security.Cryptography.ProtectedData]::${action}($data,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)
 [Console]::Write([Convert]::ToBase64String($out))`
  return new Promise<Buffer>((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true,
      timeout: 15000,
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    let out = ''
    const fail = () => reject(new Error('DPAPI 操作失败'))
    child.on('error', fail)
    child.stdout.on('data', (chunk) => (out += chunk))
    child.on('close', (code) => (code === 0 ? resolve(Buffer.from(out, 'base64')) : fail()))
    child.stdin.on('error', fail)
    child.stdin.end(input.toString('base64'))
  })
}
/**
 * DPAPI-backed local vault with bounded in-memory read-through cache and single-flight coalescing.
 * Eliminates hot-path powershell.exe spawning during high-frequency Connector token verification,
 * while invalidating immediately on set() or delete().
 */
export class DpapiVault implements Vault {
  private cache = new Map<string, string | undefined>()
  private inflight = new Map<string, Promise<string | undefined>>()
  constructor(private dir: string) {}
  private path(key: string) {
    if (!/^[\w-]+$/.test(key)) throw new Error('密钥名称无效')
    return join(this.dir, key + '.dpapi')
  }
  async get(key: string) {
    if (this.cache.has(key)) return this.cache.get(key)
    const existing = this.inflight.get(key)
    if (existing) return existing
    const job = (async () => {
      const value = await read(this.path(key))
      const decoded =
        value === undefined
          ? undefined
          : (await dpapi('Unprotect', Buffer.from(value, 'base64'))).toString()
      if (this.cache.size >= 512) this.cache.clear()
      this.cache.set(key, decoded)
      return decoded
    })().finally(() => this.inflight.delete(key))
    this.inflight.set(key, job)
    return job
  }
  async set(key: string, value: string) {
    await mkdir(this.dir, { recursive: true })
    await replace(this.path(key), (await dpapi('Protect', Buffer.from(value))).toString('base64'))
    this.cache.set(key, value)
  }
  async delete(key: string) {
    this.cache.delete(key)
    try {
      await unlink(this.path(key))
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    }
  }
}
function isLoopbackBaseUrl(url: string): boolean {
  try {
    const u = new URL(url)
    return ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)
  } catch {
    return false
  }
}

export class Preferences {
  value: Settings = {
    timezone: 'Asia/Shanghai',
    enabled: false,
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    hasKey: false,
    useProxy: true,
  }
  constructor(
    private path: string,
    readonly vault: Vault,
  ) {}
  async load() {
    const raw = await read(this.path)
    if (raw) this.value = Settings.parse(JSON.parse(raw))
  }
  private keyId(baseUrl: string) {
    return 'llm-' + createHash('sha256').update(baseUrl).digest('hex')
  }
  apiKey() {
    return this.vault.get(this.keyId(this.value.baseUrl))
  }
  apiKeyFor(baseUrl: string) {
    return this.vault.get(this.keyId(baseUrl))
  }
  async save(input: z.infer<typeof UpdateSettings>) {
    const { apiKey, ...rest } = input
    const key =
      apiKey ??
      (rest.baseUrl === this.value.baseUrl && this.value.hasKey ? await this.apiKey() : undefined)
    if (rest.enabled && !key && !isLoopbackBaseUrl(rest.baseUrl)) {
      throw new Error('启用前请填写 API Key')
    }
    if (apiKey !== undefined) {
      if (key) await this.vault.set(this.keyId(rest.baseUrl), key)
      else await this.vault.delete(this.keyId(rest.baseUrl))
    }
    if (this.value.hasKey && rest.baseUrl !== this.value.baseUrl)
      await this.vault.delete(this.keyId(this.value.baseUrl))
    const value = Settings.parse({
      ...rest,
      useProxy: rest.useProxy ?? this.value.useProxy ?? true,
      hasKey: !!key,
    })
    await replace(this.path, JSON.stringify(value))
    this.value = value
    return value
  }
}
