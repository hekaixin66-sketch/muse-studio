import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SystemCapabilities } from '@muse/shared'
import { createApp } from '../src/routes/app.js'
import { MockDriver } from '../src/drivers/mock.js'
import {
  LocalVault,
  MemoryVault,
  VaultError,
  sanitizeChildEnv,
} from '../src/vault/index.js'
import {
  detectGuiAvailable,
  discoverSystemBrowser,
  getBrowserCapabilities,
  listInstalledBrowsers,
} from '../src/drivers/muse/browser.js'
import { maskSubscriptionPreview, parsePlaywrightProxy } from '../src/drivers/muse/proxy.js'
import { acquireDirLock } from '../src/core/lock.js'

const H = { host: '127.0.0.1:4317', 'content-type': 'application/json' }

test('Cross-platform LocalVault: EnvKeyBackend AES-256-GCM roundtrip, tamper & AAD swap rejection', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'muse-vault-env-'))
  try {
    const key1 = randomBytes(32).toString('base64')
    const key2 = randomBytes(32).toString('base64')
    const vault = new LocalVault(dir, {
      env: { MUSE_VAULT_BACKEND: 'env', MUSE_VAULT_KEY: key1 },
    })

    const status = await vault.status()
    assert.equal(status.backend, 'env')
    assert.equal(status.available, true)

    await vault.set('cookie_a', 'secret-cookie-alpha-123')
    await vault.set('cookie_b', 'secret-cookie-beta-456')
    assert.equal(await vault.get('cookie_a'), 'secret-cookie-alpha-123')

    // Stored file must be encrypted JSON envelope, never plaintext
    const rawA = await readFile(join(dir, 'cookie_a.vault'), 'utf8')
    assert.equal(rawA.includes('secret-cookie-alpha-123'), false)
    const parsed = JSON.parse(rawA) as { v: number; alg: string; ct: string }
    assert.equal(parsed.v, 1)
    assert.equal(parsed.alg, 'aes-256-gcm')

    // Reopen fresh vault instance with same key
    vault.close()
    const vaultReopen = new LocalVault(dir, {
      env: { MUSE_VAULT_BACKEND: 'env', MUSE_VAULT_KEY: key1 },
    })
    assert.equal(await vaultReopen.get('cookie_a'), 'secret-cookie-alpha-123')
    assert.equal(await vaultReopen.get('cookie_b'), 'secret-cookie-beta-456')

    // Wrong key must fail loudly instead of silently returning undefined
    const vaultWrongKey = new LocalVault(dir, {
      env: { MUSE_VAULT_BACKEND: 'env', MUSE_VAULT_KEY: key2 },
    })
    await assert.rejects(
      () => vaultWrongKey.get('cookie_a'),
      (err: unknown) => err instanceof VaultError && err.code === 'VAULT_DECRYPT_FAILED',
    )

    // Missing key on env backend must fail loudly with VAULT_KEY_INVALID / VAULT_KEY_MISSING
    const vaultMissingKey = new LocalVault(dir, {
      env: { MUSE_VAULT_BACKEND: 'env' },
    })
    await assert.rejects(
      () => vaultMissingKey.get('cookie_a'),
      (err: unknown) =>
        err instanceof VaultError &&
        (err.code === 'VAULT_KEY_MISSING' || err.code === 'VAULT_KEY_INVALID'),
    )

    // AAD key-name swap attack: copying cookie_a.vault to cookie_c.vault must fail decrypt
    await copyFile(join(dir, 'cookie_a.vault'), join(dir, 'cookie_c.vault'))
    await assert.rejects(
      () => vaultReopen.get('cookie_c'),
      (err: unknown) => err instanceof VaultError && err.code === 'VAULT_DECRYPT_FAILED',
    )

    // Tampered ciphertext must fail decrypt
    const tampered = JSON.parse(rawA) as { iv: string; tag: string; ct: string }
    tampered.ct = Buffer.from('tampered-ciphertext').toString('base64')
    await writeFile(join(dir, 'cookie_b.vault'), JSON.stringify(tampered), 'utf8')
    const vaultFreshAfterTamper = new LocalVault(dir, {
      env: { MUSE_VAULT_BACKEND: 'env', MUSE_VAULT_KEY: key1 },
    })
    await assert.rejects(
      () => vaultFreshAfterTamper.get('cookie_b'),
      (err: unknown) => err instanceof VaultError && err.code === 'VAULT_DECRYPT_FAILED',
    )

    await vaultReopen.delete('cookie_a')
    assert.equal(await vaultReopen.get('cookie_a'), undefined)
    vaultReopen.close()
    vaultWrongKey.close()
    vaultMissingKey.close()
    vaultFreshAfterTamper.close()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Cross-platform LocalVault: KeyfileBackend & PassphraseBackend roundtrip', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'muse-vault-kf-'))
  const keyDir = await mkdtemp(join(tmpdir(), 'muse-vault-extkey-'))
  try {
    const keyFile = join(keyDir, 'vault.key')
    const kfVault = new LocalVault(dir, {
      env: { MUSE_VAULT_BACKEND: 'keyfile', MUSE_VAULT_KEY_FILE: keyFile },
    })
    await kfVault.set('llm_api_key', 'sk-cross-platform-test')
    assert.equal(await kfVault.get('llm_api_key'), 'sk-cross-platform-test')
    kfVault.close()

    const kfVault2 = new LocalVault(dir, {
      env: { MUSE_VAULT_BACKEND: 'keyfile', MUSE_VAULT_KEY_FILE: keyFile },
    })
    assert.equal(await kfVault2.get('llm_api_key'), 'sk-cross-platform-test')
    kfVault2.close()

    // Deleting keyfile while .vault files exist MUST fail with VAULT_KEY_MISSING (non-destructive guard)
    await rm(keyFile)
    const kfVaultMissing = new LocalVault(dir, {
      env: { MUSE_VAULT_BACKEND: 'keyfile', MUSE_VAULT_KEY_FILE: keyFile },
    })
    await assert.rejects(
      () => kfVaultMissing.get('llm_api_key'),
      (err: unknown) => err instanceof VaultError && err.code === 'VAULT_KEY_MISSING',
    )
    kfVaultMissing.close()

    // Passphrase backend in separate data dir
    const passDir = join(dir, 'pass-vault')
    const ppVault = new LocalVault(passDir, {
      env: { MUSE_VAULT_BACKEND: 'passphrase', MUSE_VAULT_PASSPHRASE: 'correct-horse-battery-staple' },
    })
    await ppVault.set('dispatch_hash', 'sha256:abcdef123456')
    ppVault.close()

    const ppVault2 = new LocalVault(passDir, {
      env: { MUSE_VAULT_BACKEND: 'passphrase', MUSE_VAULT_PASSPHRASE: 'correct-horse-battery-staple' },
    })
    assert.equal(await ppVault2.get('dispatch_hash'), 'sha256:abcdef123456')
    ppVault2.close()
  } finally {
    await rm(dir, { recursive: true, force: true })
    await rm(keyDir, { recursive: true, force: true })
  }
})

test('Cross-platform security: sanitizeChildEnv strips all MUSE_VAULT_* vars', () => {
  const clean = sanitizeChildEnv({
    PATH: '/usr/bin',
    MUSE_VAULT_KEY: 'top-secret',
    MUSE_VAULT_PASSPHRASE: 'super-secret',
    MUSE_VAULT_PASSPHRASE_FILE: '/tmp/pass',
    MUSE_VAULT_KEY_FILE: '/tmp/key',
    MUSE_VAULT_BACKEND: 'env',
    MUSE_PORT: '4317',
  })
  assert.equal(clean.PATH, '/usr/bin')
  assert.equal(clean.MUSE_PORT, '4317')
  assert.equal('MUSE_VAULT_KEY' in clean, false)
  assert.equal('MUSE_VAULT_PASSPHRASE' in clean, false)
  assert.equal('MUSE_VAULT_PASSPHRASE_FILE' in clean, false)
  assert.equal('MUSE_VAULT_KEY_FILE' in clean, false)
  assert.equal('MUSE_VAULT_BACKEND' in clean, false)
})

test('Cross-platform browser discovery & headless Linux detection', () => {
  // GUI detection
  assert.equal(detectGuiAvailable('win32', {}), true)
  assert.equal(detectGuiAvailable('darwin', {}), true)
  assert.equal(detectGuiAvailable('linux', {}), false)
  assert.equal(detectGuiAvailable('linux', { DISPLAY: ':0' }), true)
  assert.equal(detectGuiAvailable('linux', { WAYLAND_DISPLAY: 'wayland-0' }), true)

  // macOS discovery
  const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  const macBrave = '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'
  const macFound = listInstalledBrowsers('darwin', {}, (p) => p === macChrome || p === macBrave)
  assert.equal(macFound.customInvalid, false)
  assert.deepEqual(
    macFound.candidates.map((c) => c.kind),
    ['chrome', 'brave'],
  )
  const macPicked = discoverSystemBrowser('brave', 'darwin', {}, (p) => p === macChrome || p === macBrave)
  assert.equal(macPicked?.executablePath, macBrave)

  // Headless Linux with Chromium installed -> interactiveLogin MUST be false, reason = headless
  const linuxCaps = getBrowserCapabilities('linux', {}, (p) => p === '/usr/bin/chromium')
  assert.equal(linuxCaps.guiAvailable, false)
  assert.equal(linuxCaps.installed, true)
  assert.equal(linuxCaps.interactiveLogin, false)
  assert.equal(linuxCaps.reason, 'headless')

  // Desktop Linux with Chromium installed -> interactiveLogin = true
  const linuxDesktopCaps = getBrowserCapabilities('linux', { DISPLAY: ':1' }, (p) => p === '/usr/bin/chromium')
  assert.equal(linuxDesktopCaps.guiAvailable, true)
  assert.equal(linuxDesktopCaps.interactiveLogin, true)
  assert.equal(linuxDesktopCaps.reason, 'ok')

  // Invalid MUSE_CHROME_PATH
  const badCustom = getBrowserCapabilities('darwin', { MUSE_CHROME_PATH: '/nonexistent/browser' }, () => false)
  assert.equal(badCustom.interactiveLogin, false)
  assert.equal(badCustom.reason, 'custom_browser_invalid')
})

test('Cross-platform proxy helpers: socks5h normalization & subscription URL masking', () => {
  const p = parsePlaywrightProxy('socks5h://user:pass@127.0.0.1:1080')
  assert.deepEqual(p, { server: 'socks5://127.0.0.1:1080', username: 'user', password: 'pass' })

  const masked = maskSubscriptionPreview('https://sub.example.com/api/v1/client/subscribe?token=secret123')
  assert.equal(masked, 'https://sub.example.com/***')
})

test('Cross-platform directory lock: acquires, blocks concurrent holder, and recovers stale PID', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'muse-lock-'))
  try {
    // Write a stale lock with a dead PID
    await writeFile(
      join(dir, 'fleet.lock'),
      JSON.stringify({ pid: 999999999, startedAt: new Date(0).toISOString(), token: 'dead-token' }),
      'utf8',
    )
    const lock = acquireDirLock(dir)
    // Second concurrent acquire must fail
    assert.throws(() => acquireDirLock(dir), /数据目录.*PID|锁定/)
    lock.release()

    // After release, re-acquire must succeed
    const lock2 = acquireDirLock(dir)
    lock2.release()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('GET /api/system/capabilities returns valid cross-platform capabilities payload', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'muse-caps-'))
  let inst: Awaited<ReturnType<typeof createApp>> | undefined
  try {
    inst = await createApp({
      dir,
      vault: new MemoryVault(),
      mock: new MockDriver(dir, 10),
      background: false,
      seed: false,
      jitter: 0,
    })
    const res = await inst.app.inject({
      method: 'GET',
      url: '/api/system/capabilities',
      headers: H,
    })
    assert.equal(res.statusCode, 200)
    const parsed = SystemCapabilities.parse(res.json())
    assert.equal(parsed.platform, process.platform)
    assert.equal(parsed.vault.backend, 'memory')
    assert.equal(parsed.vault.available, true)
    assert.ok(parsed.nodeVersion.startsWith('v'))
  } finally {
    if (inst) await inst.app.close()
    await rm(dir, { recursive: true, force: true })
  }
})
