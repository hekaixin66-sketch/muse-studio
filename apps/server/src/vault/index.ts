import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { readdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { Settings, type UpdateSettings } from '@muse/shared'
import type { z } from 'zod'
import {
  atomicWriteSecure,
  defaultKeyfilePath,
  DpapiMasterKeyBackend,
  dpapiTransform,
  ensureSecureDir,
  EnvKeyBackend,
  KeyfileBackend,
  LinuxSecretServiceBackend,
  MacOsKeychainBackend,
  parseKeyMaterial,
  PassphraseBackend,
  readOptionalUtf8,
  sanitizeChildEnv,
  VaultError,
  type VaultBackend,
  type VaultBackendId,
  type VaultSecurityLevel,
} from './backends.js'

export {
  atomicWriteSecure,
  defaultKeyfilePath,
  dpapiTransform,
  ensureSecureDir,
  parseKeyMaterial,
  sanitizeChildEnv,
  VaultError,
  type VaultBackend,
  type VaultBackendId,
  type VaultSecurityLevel,
}

export interface VaultStatusInfo {
  backend: VaultBackendId | 'memory'
  label: string
  securityLevel: VaultSecurityLevel | 'memory'
  available: boolean
  detail?: string
}

export interface Vault {
  get(key: string): Promise<string | undefined>
  set(key: string, value: string): Promise<void>
  delete(key: string): Promise<void>
  status?(): Promise<VaultStatusInfo>
  close?(): void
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
  async status(): Promise<VaultStatusInfo> {
    return {
      backend: 'memory',
      label: '内存临时凭据库',
      securityLevel: 'memory',
      available: true,
    }
  }
}

interface VaultMeta {
  version: 1
  vaultId: string
  backend: VaultBackendId
  cipher: 'aes-256-gcm'
  kid: string
}

interface VaultEnvelope {
  v: 1
  alg: 'aes-256-gcm'
  kid: string
  iv: string
  tag: string
  ct: string
}

function keyFingerprint(key: Buffer): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 16)
}

function isLoopbackBaseUrl(url: string): boolean {
  try {
    const u = new URL(url)
    return ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)
  } catch {
    return false
  }
}

export interface LocalVaultOptions {
  backend?: VaultBackend
  backendId?: VaultBackendId | 'auto'
  env?: NodeJS.ProcessEnv
}

function makeBackendById(
  id: VaultBackendId,
  vaultDir: string,
  env: NodeJS.ProcessEnv,
): VaultBackend {
  switch (id) {
    case 'dpapi':
      return new DpapiMasterKeyBackend(vaultDir)
    case 'macos-keychain':
      return new MacOsKeychainBackend()
    case 'secret-service':
      return new LinuxSecretServiceBackend()
    case 'env': {
      const raw = env.MUSE_VAULT_KEY
      if (!raw) {
        throw new VaultError('VAULT_KEY_INVALID', '已指定 env 后端但未提供 MUSE_VAULT_KEY', 500)
      }
      return new EnvKeyBackend(parseKeyMaterial(raw))
    }
    case 'passphrase':
      return new PassphraseBackend(
        vaultDir,
        env.MUSE_VAULT_PASSPHRASE_FILE,
        env.MUSE_VAULT_PASSPHRASE,
      )
    case 'keyfile':
      return new KeyfileBackend(env.MUSE_VAULT_KEY_FILE || defaultKeyfilePath())
  }
}

async function resolveDefaultBackend(
  vaultDir: string,
  env: NodeJS.ProcessEnv,
  forced?: VaultBackendId | 'auto',
): Promise<VaultBackend> {
  const mode = (forced ?? (env.MUSE_VAULT_BACKEND as VaultBackendId | 'auto' | undefined) ?? 'auto')
    .trim()
    .toLowerCase()

  if (mode !== 'auto') {
    const normalized = mode === 'keychain' ? 'macos-keychain' : mode
    if (
      normalized === 'dpapi' ||
      normalized === 'macos-keychain' ||
      normalized === 'secret-service' ||
      normalized === 'env' ||
      normalized === 'passphrase' ||
      normalized === 'keyfile'
    ) {
      return makeBackendById(normalized, vaultDir, env)
    }
    throw new VaultError('VAULT_BACKEND_UNAVAILABLE', `未知的凭据库后端：${mode}`, 500)
  }

  // Explicit env secrets take highest priority across all platforms (CI / Docker / VPS)
  if (env.MUSE_VAULT_KEY) {
    return new EnvKeyBackend(parseKeyMaterial(env.MUSE_VAULT_KEY))
  }
  if (env.MUSE_VAULT_PASSPHRASE_FILE || env.MUSE_VAULT_PASSPHRASE) {
    return new PassphraseBackend(vaultDir, env.MUSE_VAULT_PASSPHRASE_FILE, env.MUSE_VAULT_PASSPHRASE)
  }
  if (env.MUSE_VAULT_KEY_FILE) {
    return new KeyfileBackend(env.MUSE_VAULT_KEY_FILE)
  }

  if (process.platform === 'win32') return new DpapiMasterKeyBackend(vaultDir)
  if (process.platform === 'darwin') return new MacOsKeychainBackend()

  if (process.platform === 'linux') {
    const ss = new LinuxSecretServiceBackend()
    const probe = await ss.probe()
    if (probe.available) return ss
    // Headless Linux out-of-the-box fallback: 0600 keyfile OUTSIDE data/
    return new KeyfileBackend(defaultKeyfilePath())
  }

  return new KeyfileBackend(defaultKeyfilePath())
}

/**
 * Cross-platform encrypted local credential vault:
 * - Envelope Encryption (AES-256-GCM + 12B IV + 16B tag + AAD bound to vaultId & key)
 * - OS-native masterKey storage: Windows DPAPI, macOS Keychain, Linux Secret Service,
 *   and Headless VPS/Docker passphrase/env/0600 keyfile
 * - Zero-migration read compatibility for existing Windows `*.dpapi` files
 * - Bounded versioned read-through cache with single-flight coalescing (prevents stale overwrite races)
 */
export class LocalVault implements Vault {
  private cache = new Map<string, string | undefined>()
  private inflight = new Map<string, Promise<string | undefined>>()
  private versions = new Map<string, number>()
  private masterPromise: Promise<{ key: Buffer; meta: VaultMeta; backend: VaultBackend }> | null = null
  private resolvedMaster: { key: Buffer; meta: VaultMeta; backend: VaultBackend } | null = null
  private readonly env: NodeJS.ProcessEnv

  constructor(
    readonly dir: string,
    private opts: LocalVaultOptions = {},
  ) {
    this.env = opts.env ?? process.env
  }

  private assertKeyName(key: string) {
    if (!/^[\w-]+$/.test(key)) throw new Error('密钥名称无效')
  }

  private vaultPath(key: string) {
    this.assertKeyName(key)
    return join(this.dir, key + '.vault')
  }

  private legacyDpapiPath(key: string) {
    this.assertKeyName(key)
    return join(this.dir, key + '.dpapi')
  }

  private metaPath() {
    return join(this.dir, 'vault.meta.json')
  }

  private bumpVersion(key: string): number {
    const next = (this.versions.get(key) ?? 0) + 1
    this.versions.set(key, next)
    return next
  }

  private cacheSet(key: string, value: string | undefined) {
    if (!this.cache.has(key) && this.cache.size >= 512) {
      const oldest = this.cache.keys().next().value
      if (oldest !== undefined) this.cache.delete(oldest)
    }
    this.cache.set(key, value)
  }

  private async hasAnyVaultFiles(): Promise<boolean> {
    try {
      const entries = await readdir(this.dir)
      return entries.some((name) => name.endsWith('.vault'))
    } catch {
      return false
    }
  }

  private async loadMeta(): Promise<VaultMeta | null> {
    const raw = await readOptionalUtf8(this.metaPath())
    if (!raw) return null
    try {
      const parsed = JSON.parse(raw) as VaultMeta
      if (parsed.version !== 1 || !parsed.vaultId || !parsed.backend || !parsed.kid) {
        throw new Error('invalid meta')
      }
      return parsed
    } catch {
      throw new VaultError('VAULT_CORRUPT', '凭据库元数据 vault.meta.json 已损坏', 500)
    }
  }

  private async ensureMaster(allowCreate: boolean): Promise<{
    key: Buffer
    meta: VaultMeta
    backend: VaultBackend
  }> {
    if (this.resolvedMaster) return this.resolvedMaster
    if (this.masterPromise) return this.masterPromise

    const job = (async () => {
      await ensureSecureDir(this.dir)
      const existingMeta = await this.loadMeta()
      const hasVaultFiles = await this.hasAnyVaultFiles()

      if (!existingMeta && hasVaultFiles) {
        throw new VaultError(
          'VAULT_CORRUPT',
          '检测到已加密凭据文件，但缺失 vault.meta.json，禁止重新初始化以防止数据丢失',
          500,
        )
      }

      if (existingMeta) {
        const backend =
          this.opts.backend ?? makeBackendById(existingMeta.backend, this.dir, this.env)
        const key = await backend.loadMasterKey(existingMeta.vaultId)
        if (!key) {
          throw new VaultError(
            'VAULT_KEY_MISSING',
            `找不到凭据库主密钥（后端：${backend.label}）。请恢复系统钥匙串/密钥文件，或清空旧凭据后重新登录`,
            503,
          )
        }
        const actualKid = keyFingerprint(key)
        if (actualKid !== existingMeta.kid) {
          throw new VaultError(
            'VAULT_DECRYPT_FAILED',
            `凭据库主密钥指纹不匹配（后端：${backend.label}），拒绝覆盖已有凭据`,
            401,
          )
        }
        const result = { key, meta: existingMeta, backend }
        this.resolvedMaster = result
        return result
      }

      // Brand-new vault directory (no vault.meta.json and no *.vault files yet)
      let backend =
        this.opts.backend ?? (await resolveDefaultBackend(this.dir, this.env, this.opts.backendId))

      const vaultId = randomUUID()
      // If env/keyfile already provides a key, reuse it; otherwise create a fresh 32B key
      let key: Buffer | null = null
      try {
        key = await backend.loadMasterKey(vaultId)
      } catch (err) {
        // On fresh Linux desktop with locked/unavailable secret-service in auto mode, fall back cleanly to 0600 keyfile
        if (
          !this.opts.backend &&
          (!this.opts.backendId || this.opts.backendId === 'auto') &&
          backend.id === 'secret-service' &&
          !hasVaultFiles
        ) {
          backend = new KeyfileBackend(defaultKeyfilePath())
          key = await backend.loadMasterKey(vaultId)
        } else {
          throw err
        }
      }

      if (!key) {
        if (!allowCreate) {
          throw new VaultError('VAULT_KEY_MISSING', '凭据库尚未初始化', 503)
        }
        key = randomBytes(32)
        try {
          await backend.createMasterKey(vaultId, key)
        } catch (err) {
          if (
            !this.opts.backend &&
            (!this.opts.backendId || this.opts.backendId === 'auto') &&
            backend.id === 'secret-service' &&
            !hasVaultFiles
          ) {
            backend = new KeyfileBackend(defaultKeyfilePath())
            const existingKeyfile = await backend.loadMasterKey(vaultId)
            if (existingKeyfile) {
              key = existingKeyfile
            } else {
              await backend.createMasterKey(vaultId, key)
            }
          } else {
            throw err
          }
        }
      }

      const meta: VaultMeta = {
        version: 1,
        vaultId,
        backend: backend.id,
        cipher: 'aes-256-gcm',
        kid: keyFingerprint(key),
      }
      await atomicWriteSecure(this.metaPath(), JSON.stringify(meta, null, 2))
      const result = { key, meta, backend }
      this.resolvedMaster = result
      return result
    })().finally(() => {
      this.masterPromise = null
    })

    this.masterPromise = job
    return job
  }

  async status(): Promise<VaultStatusInfo> {
    if (this.resolvedMaster) {
      const b = this.resolvedMaster.backend
      const probe = await b.probe().catch(() => ({ available: true, detail: undefined }))
      return {
        backend: b.id,
        label: b.label,
        securityLevel: b.securityLevel,
        available: true,
        detail: probe.detail,
      }
    }
    try {
      const existingMeta = await this.loadMeta()
      const backend = existingMeta
        ? (this.opts.backend ?? makeBackendById(existingMeta.backend, this.dir, this.env))
        : (this.opts.backend ?? (await resolveDefaultBackend(this.dir, this.env, this.opts.backendId)))
      const probe = await backend.probe()
      return {
        backend: backend.id,
        label: backend.label,
        securityLevel: backend.securityLevel,
        available: probe.available,
        detail: probe.detail,
      }
    } catch (err) {
      return {
        backend: process.platform === 'win32' ? 'dpapi' : process.platform === 'darwin' ? 'macos-keychain' : 'keyfile',
        label: '凭据库未就绪',
        securityLevel: 'file-0600',
        available: false,
        detail: err instanceof Error ? err.message : '未知错误',
      }
    }
  }

  async get(key: string): Promise<string | undefined> {
    this.assertKeyName(key)
    if (this.cache.has(key)) return this.cache.get(key)
    const existing = this.inflight.get(key)
    if (existing) return existing

    const startVer = this.versions.get(key) ?? 0
    const job = (async () => {
      const encRaw = await readOptionalUtf8(this.vaultPath(key))
      let decoded: string | undefined

      if (encRaw !== undefined) {
        const { key: masterKey, meta } = await this.ensureMaster(false)
        let envl: VaultEnvelope
        try {
          envl = JSON.parse(encRaw) as VaultEnvelope
        } catch {
          throw new VaultError('VAULT_DECRYPT_FAILED', `凭据 ${key} 文件已损坏`, 500)
        }
        if (envl.v !== 1 || envl.alg !== 'aes-256-gcm') {
          throw new VaultError('VAULT_DECRYPT_FAILED', `凭据 ${key} 加密版本不支持`, 500)
        }
        if (envl.kid !== meta.kid) {
          throw new VaultError('VAULT_DECRYPT_FAILED', `凭据 ${key} 与当前主密钥不匹配`, 401)
        }
        try {
          const dec = createDecipheriv('aes-256-gcm', masterKey, Buffer.from(envl.iv, 'base64'))
          dec.setAAD(Buffer.from(`muse-vault:v1:${meta.vaultId}:${key}`, 'utf8'))
          dec.setAuthTag(Buffer.from(envl.tag, 'base64'))
          decoded = Buffer.concat([
            dec.update(Buffer.from(envl.ct, 'base64')),
            dec.final(),
          ]).toString('utf8')
        } catch {
          throw new VaultError('VAULT_DECRYPT_FAILED', `凭据 ${key} 解密认证失败（文件可能已被篡改）`, 401)
        }
      } else {
        // Zero-migration compatibility for legacy Windows v0.1.0 `*.dpapi` files
        const legacyRaw = await readOptionalUtf8(this.legacyDpapiPath(key))
        if (legacyRaw !== undefined) {
          if (process.platform !== 'win32') {
            throw new VaultError(
              'VAULT_LEGACY_WINDOWS_ONLY',
              `发现旧版 Windows DPAPI 凭据 (${key}.dpapi)，只能在原 Windows 用户环境下解密，请在原机升级或重新导入凭据`,
              503,
            )
          }
          decoded = (await dpapiTransform('Unprotect', Buffer.from(legacyRaw.trim(), 'base64'))).toString(
            'utf8',
          )
        }
      }

      // Only commit to cache if no concurrent set/delete bumped the key version!
      if ((this.versions.get(key) ?? 0) === startVer) {
        this.cacheSet(key, decoded)
      }
      return decoded
    })().finally(() => this.inflight.delete(key))

    this.inflight.set(key, job)
    return job
  }

  async set(key: string, value: string): Promise<void> {
    this.assertKeyName(key)
    this.bumpVersion(key)
    const { key: masterKey, meta } = await this.ensureMaster(true)
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', masterKey, iv)
    cipher.setAAD(Buffer.from(`muse-vault:v1:${meta.vaultId}:${key}`, 'utf8'))
    const ct = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
    const envl: VaultEnvelope = {
      v: 1,
      alg: 'aes-256-gcm',
      kid: meta.kid,
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      ct: ct.toString('base64'),
    }
    await atomicWriteSecure(this.vaultPath(key), JSON.stringify(envl))
    // Clean up any superseded legacy .dpapi file only AFTER the new .vault write succeeded
    await unlink(this.legacyDpapiPath(key)).catch(() => {})
    this.cacheSet(key, value)
  }

  async delete(key: string): Promise<void> {
    this.assertKeyName(key)
    this.bumpVersion(key)
    this.cache.delete(key)
    for (const p of [this.vaultPath(key), this.legacyDpapiPath(key)]) {
      try {
        await unlink(p)
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
      }
    }
  }

  close() {
    this.cache.clear()
    this.inflight.clear()
    if (this.resolvedMaster) {
      this.resolvedMaster.key.fill(0)
      this.resolvedMaster = null
    }
  }
}

/** Backwards-compatible alias for existing callers/tests importing DpapiVault */
export class DpapiVault extends LocalVault {}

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
    const raw = await readOptionalUtf8(this.path)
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
    await atomicWriteSecure(this.path, JSON.stringify(value))
    this.value = value
    return value
  }
}
