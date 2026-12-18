import { execFile, spawn } from 'node:child_process'
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
  scrypt as scryptCb,
} from 'node:crypto'
import { accessSync, constants as fsConstants } from 'node:fs'
import { chmod, lstat, mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'

export type VaultBackendId =
  | 'dpapi'
  | 'macos-keychain'
  | 'secret-service'
  | 'env'
  | 'passphrase'
  | 'keyfile'

export type VaultSecurityLevel =
  | 'user-bound'
  | 'os-keychain'
  | 'passphrase'
  | 'env'
  | 'file-0600'

export type VaultErrorCode =
  | 'VAULT_BACKEND_UNAVAILABLE'
  | 'VAULT_KEY_MISSING'
  | 'VAULT_KEY_INVALID'
  | 'VAULT_KEYCHAIN_LOCKED'
  | 'VAULT_SECRET_SERVICE_UNAVAILABLE'
  | 'VAULT_DECRYPT_FAILED'
  | 'VAULT_LEGACY_WINDOWS_ONLY'
  | 'VAULT_INSECURE_PERMISSIONS'
  | 'VAULT_CORRUPT'

export class VaultError extends Error {
  constructor(
    readonly code: VaultErrorCode,
    message: string,
    readonly status = 503,
  ) {
    super(message)
    this.name = 'VaultError'
  }
}

export interface VaultBackend {
  readonly id: VaultBackendId
  readonly label: string
  readonly securityLevel: VaultSecurityLevel
  probe(): Promise<{ available: boolean; detail?: string }>
  loadMasterKey(vaultId: string): Promise<Buffer | null>
  createMasterKey(vaultId: string, key: Buffer): Promise<void>
}

export const SENSITIVE_VAULT_ENV_KEYS = [
  'MUSE_VAULT_KEY',
  'MUSE_VAULT_PASSPHRASE',
  'MUSE_VAULT_PASSPHRASE_FILE',
  'MUSE_VAULT_KEY_FILE',
] as const

export function sanitizeChildEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, val] of Object.entries(base)) {
    if (/^MUSE_VAULT_/i.test(key)) continue
    env[key] = val
  }
  return env
}

export async function ensureSecureDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') {
    await chmod(dir, 0o700).catch(() => {})
  }
}

export async function atomicWriteSecure(path: string, value: string): Promise<void> {
  await ensureSecureDir(dirname(path))
  const tmp = `${path}.${randomUUID()}.tmp`
  const fh = await open(tmp, 'wx', 0o600)
  try {
    await fh.writeFile(value, 'utf8')
    await fh.sync().catch(() => {})
  } finally {
    await fh.close()
  }
  if (process.platform !== 'win32') {
    await chmod(tmp, 0o600).catch(() => {})
  }
  let lastErr: unknown
  for (let i = 0; i < 6; i++) {
    try {
      await rename(tmp, path)
      return
    } catch (err) {
      lastErr = err
      const code = (err as NodeJS.ErrnoException).code
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY')) {
        await new Promise((r) => setTimeout(r, 40 * (i + 1)))
        continue
      }
      break
    }
  }
  await unlink(tmp).catch(() => {})
  throw lastErr
}

export async function readOptionalUtf8(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    return undefined
  }
}

function findInPath(bin: string): string | null {
  const pathEnv = process.env.PATH ?? ''
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue
    const full = join(dir, bin)
    try {
      accessSync(full, fsConstants.X_OK)
      return full
    } catch {}
  }
  return null
}

export function parseKeyMaterial(raw: string): Buffer {
  const trimmed = raw.trim()
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex')
  }
  const buf = Buffer.from(trimmed, 'base64')
  if (buf.length === 32 && buf.toString('base64').replace(/=+$/, '') === trimmed.replace(/=+$/, '')) {
    return buf
  }
  throw new VaultError(
    'VAULT_KEY_INVALID',
    'MUSE_VAULT_KEY 格式无效，必须为 32 字节 Base64 或 64 位十六进制密钥（可用 openssl rand -base64 32 生成）',
    500,
  )
}

/**
 * Windows DPAPI (CurrentUser) helper — fixed PowerShell command, base64 over anonymous pipes only.
 */
export function dpapiTransform(action: 'Protect' | 'Unprotect', input: Buffer): Promise<Buffer> {
  if (process.platform !== 'win32') {
    return Promise.reject(
      new VaultError('VAULT_LEGACY_WINDOWS_ONLY', 'Windows DPAPI 仅在 Windows 系统可用', 503),
    )
  }
  const script = `$ErrorActionPreference='Stop'
 Add-Type -AssemblyName System.Security
 $data=[Convert]::FromBase64String([Console]::In.ReadToEnd())
 $out=[Security.Cryptography.ProtectedData]::${action}($data,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)
 [Console]::Write([Convert]::ToBase64String($out))`
  const sysRoot = process.env.SystemRoot ?? 'C:\\Windows'
  const psPath = join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return new Promise<Buffer>((resolve, reject) => {
    const child = spawn(psPath, ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true,
      timeout: 15000,
      stdio: ['pipe', 'pipe', 'ignore'],
      env: sanitizeChildEnv(),
    })
    let out = ''
    let settled = false
    const fail = () => {
      if (settled) return
      settled = true
      reject(new VaultError('VAULT_BACKEND_UNAVAILABLE', 'Windows DPAPI 凭据加解密失败', 503))
    }
    child.on('error', () => {
      // Fallback to PATH powershell.exe if SystemRoot path failed
      const fallback = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        windowsHide: true,
        timeout: 15000,
        stdio: ['pipe', 'pipe', 'ignore'],
        env: sanitizeChildEnv(),
      })
      let out2 = ''
      fallback.on('error', fail)
      fallback.stdout.on('data', (chunk) => (out2 += chunk))
      fallback.on('close', (code) => {
        if (settled) return
        settled = true
        if (code === 0) resolve(Buffer.from(out2, 'base64'))
        else reject(new VaultError('VAULT_BACKEND_UNAVAILABLE', 'Windows DPAPI 凭据加解密失败', 503))
      })
      fallback.stdin.on('error', fail)
      fallback.stdin.end(input.toString('base64'))
    })
    child.stdout.on('data', (chunk) => (out += chunk))
    child.on('close', (code) => {
      if (settled) return
      settled = true
      if (code === 0) resolve(Buffer.from(out, 'base64'))
      else reject(new VaultError('VAULT_BACKEND_UNAVAILABLE', 'Windows DPAPI 凭据加解密失败', 503))
    })
    child.stdin.on('error', fail)
    child.stdin.end(input.toString('base64'))
  })
}

export class DpapiMasterKeyBackend implements VaultBackend {
  readonly id = 'dpapi' as const
  readonly label = 'Windows DPAPI'
  readonly securityLevel = 'user-bound' as const

  constructor(private vaultDir: string) {}

  private masterPath() {
    return join(this.vaultDir, '.master.dpapi')
  }

  async probe() {
    if (process.platform !== 'win32') return { available: false, detail: '仅限 Windows' }
    return { available: true }
  }

  async loadMasterKey(): Promise<Buffer | null> {
    const raw = await readOptionalUtf8(this.masterPath())
    if (!raw) return null
    const buf = await dpapiTransform('Unprotect', Buffer.from(raw.trim(), 'base64'))
    if (buf.length !== 32) {
      throw new VaultError('VAULT_CORRUPT', 'Windows DPAPI 主密钥已损坏', 500)
    }
    return buf
  }

  async createMasterKey(_vaultId: string, key: Buffer): Promise<void> {
    const protectedBuf = await dpapiTransform('Protect', key)
    await atomicWriteSecure(this.masterPath(), protectedBuf.toString('base64'))
  }
}

/**
 * macOS Keychain backend using /usr/bin/security.
 * Writes masterKey via `security -i` stdin so the secret NEVER appears on process CLI argv.
 */
export class MacOsKeychainBackend implements VaultBackend {
  readonly id = 'macos-keychain' as const
  readonly label = 'macOS Keychain'
  readonly securityLevel = 'os-keychain' as const
  private readonly service = 'com.muse-studio.vault'

  async probe() {
    if (process.platform !== 'darwin') return { available: false, detail: '仅限 macOS' }
    try {
      accessSync('/usr/bin/security', fsConstants.X_OK)
      return { available: true }
    } catch {
      return { available: false, detail: '未找到 /usr/bin/security' }
    }
  }

  private assertSafeAccount(vaultId: string) {
    if (!/^[a-zA-Z0-9._-]{4,128}$/.test(vaultId)) {
      throw new VaultError('VAULT_CORRUPT', 'Vault ID 格式不合法', 500)
    }
  }

  async loadMasterKey(vaultId: string): Promise<Buffer | null> {
    this.assertSafeAccount(vaultId)
    return new Promise<Buffer | null>((resolve, reject) => {
      execFile(
        '/usr/bin/security',
        ['find-generic-password', '-a', vaultId, '-s', this.service, '-w'],
        { timeout: 10_000, env: sanitizeChildEnv() },
        (err, stdout, stderr) => {
          if (!err) {
            const raw = stdout.trim()
            const buf = Buffer.from(raw, 'base64')
            if (buf.length !== 32) {
              reject(new VaultError('VAULT_CORRUPT', 'macOS 钥匙串中的主密钥长度异常', 500))
              return
            }
            resolve(buf)
            return
          }
          const msg = (stderr || err.message || '').toLowerCase()
          const code: unknown = (err as { code?: unknown }).code
          if (code === 44 || msg.includes('could not be found')) {
            resolve(null)
            return
          }
          reject(
            new VaultError(
              'VAULT_KEYCHAIN_LOCKED',
              '无法访问 macOS 钥匙串（可能已锁定或拒绝授权）。请解锁登录钥匙串，或改用 MUSE_VAULT_KEY / MUSE_VAULT_PASSPHRASE_FILE',
              503,
            ),
          )
        },
      )
    })
  }

  async createMasterKey(vaultId: string, key: Buffer): Promise<void> {
    this.assertSafeAccount(vaultId)
    const b64 = key.toString('base64')
    if (!/^[A-Za-z0-9+/=]+$/.test(b64)) {
      throw new VaultError('VAULT_CORRUPT', '主密钥编码异常', 500)
    }
    const line = `add-generic-password -U -l "Muse Studio Vault" -a ${vaultId} -s ${this.service} -w ${b64}\n`
    await new Promise<void>((resolve, reject) => {
      const child = spawn('/usr/bin/security', ['-i'], {
        stdio: ['pipe', 'ignore', 'pipe'],
        timeout: 10_000,
        env: sanitizeChildEnv(),
      })
      let stderr = ''
      child.stderr.on('data', (d) => (stderr += String(d)))
      child.on('error', () =>
        reject(new VaultError('VAULT_KEYCHAIN_LOCKED', '写入 macOS 钥匙串失败', 503)),
      )
      child.on('close', (code) => {
        if (code === 0 && !stderr.toLowerCase().includes('error')) resolve()
        else
          reject(
            new VaultError(
              'VAULT_KEYCHAIN_LOCKED',
              '无法写入 macOS 钥匙串（请解锁登录钥匙串或授予访问权限）',
              503,
            ),
          )
      })
      child.stdin.on('error', () => {})
      child.stdin.end(line)
    })
    const verified = await this.loadMasterKey(vaultId)
    if (!verified || !verified.equals(key)) {
      throw new VaultError('VAULT_KEYCHAIN_LOCKED', 'macOS 钥匙串主密钥回读校验失败', 503)
    }
  }
}

/**
 * Linux Desktop Secret Service backend via `secret-tool` (GNOME Keyring / KWallet).
 * Passes secret via stdin with NO trailing newline and validates read-back.
 */
export class LinuxSecretServiceBackend implements VaultBackend {
  readonly id = 'secret-service' as const
  readonly label = 'Linux Secret Service'
  readonly securityLevel = 'os-keychain' as const

  async probe() {
    if (process.platform !== 'linux') return { available: false, detail: '仅限 Linux' }
    if (!process.env.DBUS_SESSION_BUS_ADDRESS && !process.env.XDG_RUNTIME_DIR) {
      return { available: false, detail: '无用户 D-Bus 会话（无头环境）' }
    }
    const bin = findInPath('secret-tool')
    if (!bin) {
      return { available: false, detail: '未安装 secret-tool（可运行 sudo apt install libsecret-tools）' }
    }
    return { available: true }
  }

  async loadMasterKey(vaultId: string): Promise<Buffer | null> {
    return new Promise<Buffer | null>((resolve, reject) => {
      execFile(
        'secret-tool',
        ['lookup', 'application', 'muse-studio', 'vault-id', vaultId],
        { timeout: 8_000, env: sanitizeChildEnv() },
        (err, stdout, stderr) => {
          if (!err) {
            const raw = stdout.trim()
            if (!raw) {
              resolve(null)
              return
            }
            const buf = Buffer.from(raw, 'base64')
            if (buf.length !== 32) {
              reject(new VaultError('VAULT_CORRUPT', 'Linux 密钥环中的主密钥长度异常', 500))
              return
            }
            resolve(buf)
            return
          }
          const lower = (stderr || '').toLowerCase()
          const code: unknown = (err as { code?: unknown }).code
          if (
            code === 1 &&
            !lower.includes('dbus') &&
            !lower.includes('cannot autolaunch') &&
            !lower.includes('startservicebyname') &&
            !lower.includes('locked')
          ) {
            resolve(null)
            return
          }
          reject(
            new VaultError(
              'VAULT_SECRET_SERVICE_UNAVAILABLE',
              'Linux 系统密钥环不可用或已锁定。请解锁密钥环，或改用 MUSE_VAULT_KEY / MUSE_VAULT_PASSPHRASE_FILE',
              503,
            ),
          )
        },
      )
    })
  }

  async createMasterKey(vaultId: string, key: Buffer): Promise<void> {
    const b64 = key.toString('base64')
    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        'secret-tool',
        [
          'store',
          '--label',
          'Muse Studio Vault Master Key',
          'application',
          'muse-studio',
          'vault-id',
          vaultId,
        ],
        { stdio: ['pipe', 'ignore', 'pipe'], timeout: 8_000, env: sanitizeChildEnv() },
      )
      child.on('error', () =>
        reject(new VaultError('VAULT_SECRET_SERVICE_UNAVAILABLE', '写入 Linux 密钥环失败', 503)),
      )
      child.on('close', (code) => {
        if (code === 0) resolve()
        else reject(new VaultError('VAULT_SECRET_SERVICE_UNAVAILABLE', '写入 Linux 密钥环失败', 503))
      })
      child.stdin.on('error', () => {})
      // No trailing newline — secret-tool stores stdin verbatim!
      child.stdin.end(b64)
    })
    const verified = await this.loadMasterKey(vaultId)
    if (!verified || !verified.equals(key)) {
      throw new VaultError('VAULT_SECRET_SERVICE_UNAVAILABLE', 'Linux 密钥环主密钥回读校验失败', 503)
    }
  }
}

export class EnvKeyBackend implements VaultBackend {
  readonly id = 'env' as const
  readonly label = '环境变量主密钥 (MUSE_VAULT_KEY)'
  readonly securityLevel = 'env' as const

  constructor(private keyBuffer: Buffer) {}

  async probe() {
    return { available: this.keyBuffer.length === 32 }
  }

  async loadMasterKey(): Promise<Buffer | null> {
    return Buffer.from(this.keyBuffer)
  }

  async createMasterKey(): Promise<void> {
    // External key is supplied by environment; nothing to persist.
  }
}

interface WrappedMasterRecord {
  version: 1
  kdf: 'scrypt'
  N: number
  r: number
  p: number
  salt: string
  iv: string
  tag: string
  ct: string
}

async function deriveScryptKey(
  passphrase: string,
  salt: Buffer,
  N: number,
  r: number,
  p: number,
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    scryptCb(passphrase, salt, 32, { N, r, p, maxmem: 256 * 1024 * 1024 }, (err, key) => {
      if (err) reject(err)
      else resolve(key)
    })
  })
}

async function readPassphraseSecret(filePath?: string, envPass?: string): Promise<string> {
  if (filePath) {
    const st = await lstat(filePath).catch(() => null)
    if (!st || !st.isFile() || st.isSymbolicLink()) {
      throw new VaultError(
        'VAULT_BACKEND_UNAVAILABLE',
        `无法读取口令文件（必须为普通非符号链接文件）：${filePath}`,
        503,
      )
    }
    if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
      throw new VaultError(
        'VAULT_INSECURE_PERMISSIONS',
        `口令文件权限过宽，请执行 chmod 600 "${filePath}"`,
        503,
      )
    }
    const content = (await readFile(filePath, 'utf8')).replace(/\r?\n$/, '')
    if (!content) {
      throw new VaultError('VAULT_KEY_INVALID', '口令文件为空', 500)
    }
    return content
  }
  if (envPass) return envPass
  throw new VaultError('VAULT_BACKEND_UNAVAILABLE', '未提供口令文件或环境变量口令', 503)
}

/**
 * Passphrase-wrapped masterKey backend for headless Linux VPS / Docker deployments.
 * Uses scrypt (N=131072, r=8, p=1, maxmem=256MiB) once per process unlock to unwrap a random 32B masterKey.
 */
export class PassphraseBackend implements VaultBackend {
  readonly id = 'passphrase' as const
  readonly label: string
  readonly securityLevel = 'passphrase' as const

  constructor(
    private vaultDir: string,
    private passphraseFile?: string,
    private passphraseEnv?: string,
  ) {
    this.label = passphraseFile ? '口令文件 + AES-256-GCM' : '环境变量口令 + AES-256-GCM'
  }

  private wrappedPath() {
    return join(this.vaultDir, '.master.passphrase.json')
  }

  async probe() {
    return { available: Boolean(this.passphraseFile || this.passphraseEnv) }
  }

  async loadMasterKey(vaultId: string): Promise<Buffer | null> {
    const raw = await readOptionalUtf8(this.wrappedPath())
    if (!raw) return null
    let rec: WrappedMasterRecord
    try {
      rec = JSON.parse(raw) as WrappedMasterRecord
    } catch {
      throw new VaultError('VAULT_CORRUPT', '口令包装主密钥文件损坏', 500)
    }
    if (rec.version !== 1 || rec.kdf !== 'scrypt' || rec.N > 262144 || rec.r > 16 || rec.p > 4) {
      throw new VaultError('VAULT_CORRUPT', '不支持或异常的 KDF 参数', 500)
    }
    const pass = await readPassphraseSecret(this.passphraseFile, this.passphraseEnv)
    const kek = await deriveScryptKey(pass, Buffer.from(rec.salt, 'base64'), rec.N, rec.r, rec.p)
    try {
      const dec = createDecipheriv('aes-256-gcm', kek, Buffer.from(rec.iv, 'base64'))
      dec.setAAD(Buffer.from(`muse-master:v1:${vaultId}`, 'utf8'))
      dec.setAuthTag(Buffer.from(rec.tag, 'base64'))
      const out = Buffer.concat([dec.update(Buffer.from(rec.ct, 'base64')), dec.final()])
      if (out.length !== 32) throw new Error('bad length')
      return out
    } catch {
      throw new VaultError('VAULT_DECRYPT_FAILED', '凭据库口令错误或主密钥文件已被篡改', 401)
    } finally {
      kek.fill(0)
    }
  }

  async createMasterKey(vaultId: string, key: Buffer): Promise<void> {
    const pass = await readPassphraseSecret(this.passphraseFile, this.passphraseEnv)
    const salt = randomBytes(16)
    const N = 131072
    const r = 8
    const p = 1
    const kek = await deriveScryptKey(pass, salt, N, r, p)
    try {
      const iv = randomBytes(12)
      const enc = createCipheriv('aes-256-gcm', kek, iv)
      enc.setAAD(Buffer.from(`muse-master:v1:${vaultId}`, 'utf8'))
      const ct = Buffer.concat([enc.update(key), enc.final()])
      const rec: WrappedMasterRecord = {
        version: 1,
        kdf: 'scrypt',
        N,
        r,
        p,
        salt: salt.toString('base64'),
        iv: iv.toString('base64'),
        tag: enc.getAuthTag().toString('base64'),
        ct: ct.toString('base64'),
      }
      await atomicWriteSecure(this.wrappedPath(), JSON.stringify(rec))
    } finally {
      kek.fill(0)
    }
  }
}

export function defaultKeyfilePath(): string {
  const xdg = process.env.XDG_CONFIG_HOME
  if (xdg) return join(xdg, 'muse-studio', 'vault.key')
  return join(homedir(), '.config', 'muse-studio', 'vault.key')
}

/**
 * Out-of-the-box headless Linux fallback storing a random 32B key in a `0600` file OUTSIDE `data/`.
 * Clearly surfaces security level (`file-0600`) to UI/capabilities so VPS users know they can
 * upgrade to `MUSE_VAULT_PASSPHRASE_FILE` or `MUSE_VAULT_KEY`.
 */
export class KeyfileBackend implements VaultBackend {
  readonly id = 'keyfile' as const
  readonly label = '本地受限密钥文件 (0600) + AES-256-GCM'
  readonly securityLevel = 'file-0600' as const

  constructor(private keyPath: string) {}

  async probe() {
    return { available: true, detail: this.keyPath }
  }

  async loadMasterKey(): Promise<Buffer | null> {
    const st = await lstat(this.keyPath).catch((e) => {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw e
    })
    if (!st) return null
    if (!st.isFile() || st.isSymbolicLink()) {
      throw new VaultError(
        'VAULT_INSECURE_PERMISSIONS',
        `密钥文件不能为符号链接或目录：${this.keyPath}`,
        503,
      )
    }
    if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
      try {
        await chmod(this.keyPath, 0o600)
      } catch {
        throw new VaultError(
          'VAULT_INSECURE_PERMISSIONS',
          `密钥文件权限过宽且无法自动收紧，请执行 chmod 600 "${this.keyPath}"`,
          503,
        )
      }
    }
    const raw = await readFile(this.keyPath, 'utf8')
    return parseKeyMaterial(raw)
  }

  async createMasterKey(_vaultId: string, key: Buffer): Promise<void> {
    await ensureSecureDir(dirname(this.keyPath))
    const fh = await open(this.keyPath, 'wx', 0o600)
    try {
      await fh.writeFile(key.toString('base64') + '\n', 'utf8')
      await fh.sync().catch(() => {})
    } finally {
      await fh.close()
    }
    if (process.platform !== 'win32') {
      await chmod(this.keyPath, 0o600).catch(() => {})
    }
  }
}
