import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import type { BrowserContext } from 'playwright-core'
import type { BrowserChoice } from '@muse/shared'
import { sanitizeChildEnv } from '../../vault/index.js'
import { normalizeMuseCookies } from './cookies.js'
import { parsePlaywrightProxy } from './proxy.js'

export type LoginStatusState =
  | 'idle'
  | 'launching'
  | 'waiting_login'
  | 'verifying'
  | 'succeeded'
  | 'failed'

export interface LoginSessionState {
  status: LoginStatusState
  message: string
  updatedAt: string
}

export type BrowserKind = 'chrome' | 'edge' | 'chromium' | 'brave' | 'custom'

export interface BrowserCandidate {
  kind: BrowserKind
  executablePath?: string
  channel?: 'chrome' | 'msedge'
  label: string
}

export interface BrowserCapabilitiesInfo {
  guiAvailable: boolean
  installed: boolean
  interactiveLogin: boolean
  headlessRefresh: boolean
  reason: 'ok' | 'headless' | 'no_browser' | 'custom_browser_invalid'
  candidates: BrowserCandidate[]
}

export type RefreshResult =
  | { status: 'refreshed' }
  | { status: 'no_profile' }
  | { status: 'busy' }
  | { status: 'cooldown' }
  | { status: 'unsupported'; reason: string }
  | { status: 'network_error'; reason: string }
  | { status: 'auth_expired' }

const SAFE_ACCOUNT_ID = /^[a-zA-Z0-9_-]{1,128}$/
const MAX_CONCURRENT_LOGINS = 3
const LOGIN_TIMEOUT_MS = 10 * 60_000
const LAUNCH_TIMEOUT_MS = 30_000
const REFRESH_COOLDOWN_MS = 10 * 60_000

function isExecutableFile(p: string): boolean {
  try {
    const st = statSync(p)
    if (!st.isFile()) return false
    if (process.platform === 'win32') return true
    accessSync(p, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

export function detectGuiAvailable(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (platform !== 'linux') return true
  return Boolean(env.DISPLAY?.trim() || env.WAYLAND_DISPLAY?.trim())
}

function scanPathExecutables(names: string[], env: NodeJS.ProcessEnv): string[] {
  const found: string[] = []
  const pathEnv = env.PATH ?? ''
  for (const name of names) {
    for (const dir of pathEnv.split(delimiter)) {
      if (!dir) continue
      const full = join(dir, name)
      if (isExecutableFile(full) && !found.includes(full)) {
        found.push(full)
      }
    }
  }
  return found
}

export function listInstalledBrowsers(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  checkFile: (p: string) => boolean = isExecutableFile,
): { candidates: BrowserCandidate[]; customInvalid: boolean } {
  const custom = env.MUSE_CHROME_PATH?.trim()
  if (custom) {
    if (checkFile(custom)) {
      return {
        candidates: [{ kind: 'custom', executablePath: custom, label: '自定义浏览器' }],
        customInvalid: false,
      }
    }
    return { candidates: [], customInvalid: true }
  }

  const groups: Array<{ kind: Exclude<BrowserKind, 'custom'>; label: string; paths: string[] }> = []

  if (platform === 'win32') {
    const pf = env.ProgramFiles ?? 'C:\\Program Files'
    const pf86 = env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
    const local = env.LOCALAPPDATA ?? ''
    groups.push(
      {
        kind: 'chrome',
        label: 'Google Chrome',
        paths: [
          join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
          join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
          ...(local ? [join(local, 'Google', 'Chrome', 'Application', 'chrome.exe')] : []),
        ],
      },
      {
        kind: 'edge',
        label: 'Microsoft Edge',
        paths: [
          join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
          join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
          ...(local ? [join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe')] : []),
        ],
      },
      {
        kind: 'brave',
        label: 'Brave Browser',
        paths: [
          join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
          ...(local ? [join(local, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe')] : []),
        ],
      },
    )
  } else if (platform === 'darwin') {
    const home = homedir()
    groups.push(
      {
        kind: 'chrome',
        label: 'Google Chrome',
        paths: [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          join(home, 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'),
        ],
      },
      {
        kind: 'edge',
        label: 'Microsoft Edge',
        paths: [
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          join(home, 'Applications', 'Microsoft Edge.app', 'Contents', 'MacOS', 'Microsoft Edge'),
        ],
      },
      {
        kind: 'chromium',
        label: 'Chromium',
        paths: [
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
          join(home, 'Applications', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
        ],
      },
      {
        kind: 'brave',
        label: 'Brave Browser',
        paths: [
          '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
          join(home, 'Applications', 'Brave Browser.app', 'Contents', 'MacOS', 'Brave Browser'),
        ],
      },
    )
  } else {
    const fromPath = checkFile === isExecutableFile
    groups.push(
      {
        kind: 'chrome',
        label: 'Google Chrome',
        paths: [
          '/usr/bin/google-chrome-stable',
          '/usr/bin/google-chrome',
          '/opt/google/chrome/chrome',
          ...(fromPath ? scanPathExecutables(['google-chrome-stable', 'google-chrome'], env) : []),
        ],
      },
      {
        kind: 'chromium',
        label: 'Chromium',
        paths: [
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
          '/snap/bin/chromium',
          ...(fromPath ? scanPathExecutables(['chromium', 'chromium-browser'], env) : []),
        ],
      },
      {
        kind: 'edge',
        label: 'Microsoft Edge',
        paths: [
          '/usr/bin/microsoft-edge-stable',
          '/usr/bin/microsoft-edge',
          '/opt/microsoft/msedge/msedge',
          ...(fromPath ? scanPathExecutables(['microsoft-edge-stable', 'microsoft-edge'], env) : []),
        ],
      },
      {
        kind: 'brave',
        label: 'Brave Browser',
        paths: [
          '/usr/bin/brave-browser',
          '/opt/brave.com/brave/brave-browser',
          '/snap/bin/brave',
          ...(fromPath ? scanPathExecutables(['brave-browser'], env) : []),
        ],
      },
    )
  }

  const candidates: BrowserCandidate[] = []
  for (const g of groups) {
    const hit = g.paths.find((p) => checkFile(p))
    if (hit) candidates.push({ kind: g.kind, executablePath: hit, label: g.label })
  }
  return { candidates, customInvalid: false }
}

export function getBrowserCapabilities(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  checkFile: (p: string) => boolean = isExecutableFile,
): BrowserCapabilitiesInfo {
  const guiAvailable = detectGuiAvailable(platform, env)
  const { candidates, customInvalid } = listInstalledBrowsers(platform, env, checkFile)
  if (customInvalid) {
    return {
      guiAvailable,
      installed: false,
      interactiveLogin: false,
      headlessRefresh: false,
      reason: 'custom_browser_invalid',
      candidates: [],
    }
  }
  const installed = candidates.length > 0
  if (!guiAvailable) {
    return {
      guiAvailable: false,
      installed,
      interactiveLogin: false,
      headlessRefresh: installed,
      reason: 'headless',
      candidates,
    }
  }
  if (!installed) {
    return {
      guiAvailable: true,
      installed: false,
      interactiveLogin: false,
      headlessRefresh: false,
      reason: 'no_browser',
      candidates: [],
    }
  }
  return {
    guiAvailable: true,
    installed: true,
    interactiveLogin: true,
    headlessRefresh: true,
    reason: 'ok',
    candidates,
  }
}

export function discoverSystemBrowser(
  preferred: BrowserChoice = 'auto',
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  checkFile: (p: string) => boolean = isExecutableFile,
): BrowserCandidate | null {
  const { candidates, customInvalid } = listInstalledBrowsers(platform, env, checkFile)
  if (customInvalid) return null
  if (candidates.length === 1 && candidates[0].kind === 'custom') return candidates[0]

  if (preferred !== 'auto') {
    const exact = candidates.find((c) => c.kind === preferred)
    if (exact) return exact
    if (preferred === 'chrome' && platform !== 'linux') {
      return { kind: 'chrome', channel: 'chrome', label: 'Google Chrome' }
    }
    if (preferred === 'edge' && platform === 'win32') {
      return { kind: 'edge', channel: 'msedge', label: 'Microsoft Edge' }
    }
    return null
  }
  return candidates[0] ?? null
}

function browserLaunchArgs(): string[] {
  const args = ['--no-first-run', '--no-default-browser-check']
  const isRootLinux =
    process.platform === 'linux' && typeof process.getuid === 'function' && process.getuid() === 0
  if (isRootLinux || process.env.MUSE_BROWSER_NO_SANDBOX === '1') {
    args.push('--no-sandbox')
  }
  if (process.env.MUSE_BROWSER_DISABLE_DEV_SHM === '1') {
    args.push('--disable-dev-shm-usage')
  }
  return args
}

export class BrowserLoginManager {
  private states = new Map<string, LoginSessionState>()
  private activeLogins = new Map<string, { context?: BrowserContext; cancel: () => void }>()
  private refreshing = new Set<string>()
  private refreshCooldownUntil = new Map<string, number>()

  constructor(private baseDir: string) {}

  profileDir(accountId: string): string {
    if (!SAFE_ACCOUNT_ID.test(accountId)) throw new Error('账号 ID 不合法')
    return join(this.baseDir, 'profiles', accountId)
  }

  hasProfile(accountId: string): boolean {
    try {
      const dir = this.profileDir(accountId)
      return existsSync(dir) && readdirSync(dir).length > 0
    } catch {
      return false
    }
  }

  getCapabilities(): BrowserCapabilitiesInfo {
    return getBrowserCapabilities()
  }

  getState(accountId: string): LoginSessionState {
    return (
      this.states.get(accountId) ?? {
        status: 'idle',
        message: '',
        updatedAt: new Date().toISOString(),
      }
    )
  }

  private setState(accountId: string, status: LoginStatusState, message: string) {
    this.states.set(accountId, { status, message, updatedAt: new Date().toISOString() })
  }

  async startLogin(
    accountId: string,
    preferred: BrowserChoice,
    proxyUrl: string,
    onCaptured: (cookieHeader: string, expiresAt: string | null) => Promise<void>,
  ): Promise<LoginSessionState> {
    if (this.activeLogins.has(accountId)) {
      return this.getState(accountId)
    }
    if (this.refreshing.has(accountId)) {
      throw new Error('该账号正在后台续期中，请稍后再试')
    }
    if (this.activeLogins.size >= MAX_CONCURRENT_LOGINS) {
      throw new Error(`同时最多打开 ${MAX_CONCURRENT_LOGINS} 个登录窗口，请先完成或取消其它登录`)
    }

    // Immediate pre-flight check for headless Linux / missing browser (never hangs in launching!)
    const caps = this.getCapabilities()
    if (caps.reason === 'custom_browser_invalid') {
      this.setState(
        accountId,
        'failed',
        '环境变量 MUSE_CHROME_PATH 指向的浏览器不存在或不可执行，请修正路径或改用手动粘贴 Cookie',
      )
      return this.getState(accountId)
    }
    if (!caps.guiAvailable) {
      this.setState(
        accountId,
        'failed',
        '当前服务端为无图形界面环境（未检测到 DISPLAY / WAYLAND_DISPLAY），请使用「手动粘贴 Cookie」导入已登录会话',
      )
      return this.getState(accountId)
    }

    const browser = discoverSystemBrowser(preferred)
    if (!browser) {
      this.setState(
        accountId,
        'failed',
        preferred === 'auto'
          ? '未检测到可用的 Chrome / Edge / Chromium / Brave 浏览器，请安装浏览器、设置 MUSE_CHROME_PATH，或直接使用「手动粘贴 Cookie」'
          : `未找到所选浏览器 (${preferred})，请切换为“自动选择”或安装对应浏览器`,
      )
      return this.getState(accountId)
    }

    const dir = this.profileDir(accountId)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (process.platform !== 'win32') {
      try {
        chmodSync(dir, 0o700)
      } catch {}
    }

    let cancelled = false
    const entry: { context?: BrowserContext; cancel: () => void } = {
      cancel: () => {
        cancelled = true
      },
    }
    this.activeLogins.set(accountId, entry)
    this.setState(accountId, 'launching', `正在启动独立隔离的 ${browser.label} 窗口…`)

    void this.runLoginLoop(accountId, dir, browser, proxyUrl, onCaptured, () => cancelled, entry)
    return this.getState(accountId)
  }

  private async runLoginLoop(
    accountId: string,
    dir: string,
    browser: BrowserCandidate,
    proxyUrl: string,
    onCaptured: (cookieHeader: string, expiresAt: string | null) => Promise<void>,
    isCancelled: () => boolean,
    entry: { context?: BrowserContext; cancel: () => void },
  ) {
    let context: BrowserContext | null = null
    try {
      const { chromium } = await import('playwright-core')
      const proxy = parsePlaywrightProxy(proxyUrl)
      context = await chromium.launchPersistentContext(dir, {
        headless: false,
        timeout: LAUNCH_TIMEOUT_MS,
        ...(browser.executablePath
          ? { executablePath: browser.executablePath }
          : { channel: browser.channel }),
        ...(proxy ? { proxy } : {}),
        env: sanitizeChildEnv(),
        viewport: { width: 1200, height: 820 },
        args: browserLaunchArgs(),
      })

      if (isCancelled()) {
        await context.close().catch(() => {})
        return
      }

      entry.context = context
      context.once('close', () => {
        entry.cancel()
      })

      const page = context.pages()[0] ?? (await context.newPage())
      this.setState(accountId, 'waiting_login', '请在弹出的浏览器窗口中手动登录 muse.ai（含 2FA / 验证码）')
      await page.goto('https://muse.ai/', { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {})

      const deadline = Date.now() + LOGIN_TIMEOUT_MS
      let lastCookieTried = ''

      while (!isCancelled() && Date.now() < deadline) {
        const rawCookies = await context.cookies('https://muse.ai').catch(() => [])
        const museCookies = rawCookies.filter(
          (c) => ['muse.ai', '.muse.ai'].includes(c.domain.toLowerCase()) && c.name && c.value,
        )
        const sess = museCookies.find((c) => c.name === 'hatch_sess')
        if (sess?.value) {
          const normalized = normalizeMuseCookies(
            JSON.stringify(
              museCookies.map((c) => ({
                name: c.name,
                value: c.value,
                domain: c.domain,
                expires: c.expires,
              })),
            ),
          )
          if (normalized.header !== lastCookieTried) {
            lastCookieTried = normalized.header
            this.setState(accountId, 'verifying', '已捕获登录态，正在向 Meta Muse 网关校验…')
            try {
              await onCaptured(normalized.header, normalized.expiresAt)
              this.setState(accountId, 'succeeded', '登录态验证通过，已安全加密保存')
              return
            } catch (err) {
              const msg = err instanceof Error ? err.message : '验证未通过，等待继续完成登录'
              this.setState(accountId, 'waiting_login', `${msg}（请在浏览器中完成登录）`)
            }
          }
        }
        await wait(1500)
      }

      if (isCancelled()) {
        const cur = this.getState(accountId)
        if (cur.status !== 'succeeded') {
          this.setState(accountId, 'idle', '已取消或关闭浏览器登录窗口')
        }
      } else {
        this.setState(accountId, 'failed', '登录超时（10 分钟），请重试')
      }
    } catch (err) {
      if (!isCancelled()) {
        const msg = err instanceof Error ? err.message : '启动浏览器失败'
        this.setState(accountId, 'failed', `浏览器登录失败：${msg}`)
      }
    } finally {
      if (this.activeLogins.get(accountId) === entry) {
        this.activeLogins.delete(accountId)
      }
      if (context) {
        await context.close().catch(() => {})
      }
    }
  }

  async cancelLogin(accountId: string): Promise<void> {
    const entry = this.activeLogins.get(accountId)
    if (!entry) {
      this.setState(accountId, 'idle', '')
      return
    }
    entry.cancel()
    await entry.context?.close().catch(() => {})
    this.activeLogins.delete(accountId)
    this.setState(accountId, 'idle', '已取消登录')
  }

  /**
   * Single-flight, rate-limited headless refresh returning structured status
   * so missing browsers/profiles never falsely mark healthy Cookie sessions as auth_expired.
   */
  async headlessRefresh(
    accountId: string,
    proxyUrl: string,
    onCaptured: (cookieHeader: string, expiresAt: string | null) => Promise<void>,
  ): Promise<RefreshResult> {
    if (!this.hasProfile(accountId)) return { status: 'no_profile' }
    if (this.activeLogins.has(accountId) || this.refreshing.has(accountId)) return { status: 'busy' }
    const cooldown = this.refreshCooldownUntil.get(accountId) ?? 0
    if (Date.now() < cooldown) return { status: 'cooldown' }

    const browser = discoverSystemBrowser('auto')
    if (!browser) {
      return { status: 'unsupported', reason: '当前主机未安装可用浏览器，无法执行静默续期' }
    }

    this.refreshing.add(accountId)
    let context: BrowserContext | null = null
    try {
      const { chromium } = await import('playwright-core')
      const proxy = parsePlaywrightProxy(proxyUrl)
      context = await chromium.launchPersistentContext(this.profileDir(accountId), {
        headless: true,
        timeout: LAUNCH_TIMEOUT_MS,
        ...(browser.executablePath
          ? { executablePath: browser.executablePath }
          : { channel: browser.channel }),
        ...(proxy ? { proxy } : {}),
        env: sanitizeChildEnv(),
        args: browserLaunchArgs(),
      })
      const page = context.pages()[0] ?? (await context.newPage())
      await page.goto('https://muse.ai/', { waitUntil: 'domcontentloaded', timeout: 25_000 }).catch(() => {})

      const deadline = Date.now() + 20_000
      while (Date.now() < deadline) {
        const rawCookies = await context.cookies('https://muse.ai').catch(() => [])
        const museCookies = rawCookies.filter(
          (c) => ['muse.ai', '.muse.ai'].includes(c.domain.toLowerCase()) && c.name && c.value,
        )
        if (museCookies.some((c) => c.name === 'hatch_sess')) {
          const normalized = normalizeMuseCookies(
            JSON.stringify(
              museCookies.map((c) => ({
                name: c.name,
                value: c.value,
                domain: c.domain,
                expires: c.expires,
              })),
            ),
          )
          try {
            await onCaptured(normalized.header, normalized.expiresAt)
            return { status: 'refreshed' }
          } catch {
            // keep waiting briefly
          }
        }
        await wait(2000)
      }
      this.refreshCooldownUntil.set(accountId, Date.now() + REFRESH_COOLDOWN_MS)
      return { status: 'auth_expired' }
    } catch (err) {
      this.refreshCooldownUntil.set(accountId, Date.now() + REFRESH_COOLDOWN_MS)
      const msg = err instanceof Error ? err.message : '浏览器静默续期失败'
      if (/executable|not found|sandbox|shared libraries/i.test(msg)) {
        return { status: 'unsupported', reason: msg }
      }
      return { status: 'network_error', reason: msg }
    } finally {
      this.refreshing.delete(accountId)
      if (context) await context.close().catch(() => {})
    }
  }

  async removeProfile(accountId: string): Promise<void> {
    await this.cancelLogin(accountId)
    this.states.delete(accountId)
    this.refreshCooldownUntil.delete(accountId)
    const dir = this.profileDir(accountId)
    if (!existsSync(dir)) return
    for (let i = 0; i < 6; i++) {
      try {
        rmSync(dir, { recursive: true, force: true })
        return
      } catch {
        await wait(200)
      }
    }
  }

  async closeAll(): Promise<void> {
    const ids = [...this.activeLogins.keys()]
    await Promise.all(ids.map((id) => this.cancelLogin(id)))
  }
}
