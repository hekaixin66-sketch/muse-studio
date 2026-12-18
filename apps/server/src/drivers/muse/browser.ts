import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import type { BrowserContext } from 'playwright-core'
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

const SAFE_ACCOUNT_ID = /^[a-zA-Z0-9_-]{1,128}$/
const MAX_CONCURRENT_LOGINS = 3
const LOGIN_TIMEOUT_MS = 10 * 60_000
const REFRESH_COOLDOWN_MS = 10 * 60_000

export function discoverSystemBrowser(
  preferred: 'auto' | 'chrome' | 'edge' = 'auto',
): { executablePath?: string; channel?: 'chrome' | 'msedge'; label: string } {
  if (process.env.MUSE_CHROME_PATH && existsSync(process.env.MUSE_CHROME_PATH)) {
    return { executablePath: process.env.MUSE_CHROME_PATH, label: '自定义浏览器' }
  }
  const pf = process.env.ProgramFiles ?? 'C:\\Program Files'
  const pf86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
  const local = process.env.LOCALAPPDATA ?? ''

  const chromePaths = [
    join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    ...(local ? [join(local, 'Google', 'Chrome', 'Application', 'chrome.exe')] : []),
  ]
  const edgePaths = [
    join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    ...(local ? [join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe')] : []),
  ]

  const pickChrome = () => {
    const p = chromePaths.find((x) => existsSync(x))
    return p ? { executablePath: p, label: 'Google Chrome' } : null
  }
  const pickEdge = () => {
    const p = edgePaths.find((x) => existsSync(x))
    return p ? { executablePath: p, label: 'Microsoft Edge' } : null
  }

  if (preferred === 'chrome') return pickChrome() ?? { channel: 'chrome', label: 'Google Chrome' }
  if (preferred === 'edge') return pickEdge() ?? { channel: 'msedge', label: 'Microsoft Edge' }
  return pickChrome() ?? pickEdge() ?? { channel: 'chrome', label: '系统浏览器' }
}

export class BrowserLoginManager {
  private states = new Map<string, LoginSessionState>()
  private activeContexts = new Map<string, { context: BrowserContext; cancel: () => void }>()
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
    preferred: 'auto' | 'chrome' | 'edge',
    proxyUrl: string,
    onCaptured: (cookieHeader: string, expiresAt: string | null) => Promise<void>,
  ): Promise<LoginSessionState> {
    if (this.activeContexts.has(accountId)) {
      return this.getState(accountId)
    }
    if (this.refreshing.has(accountId)) {
      throw new Error('该账号正在后台续期中，请稍后再试')
    }
    if (this.activeContexts.size >= MAX_CONCURRENT_LOGINS) {
      throw new Error(`同时最多打开 ${MAX_CONCURRENT_LOGINS} 个登录窗口，请先完成或取消其它登录`)
    }

    const browser = discoverSystemBrowser(preferred)
    const dir = this.profileDir(accountId)
    mkdirSync(dir, { recursive: true })
    this.setState(accountId, 'launching', `正在启动独立隔离的 ${browser.label} 窗口…`)

    void this.runLoginLoop(accountId, dir, browser, proxyUrl, onCaptured)
    return this.getState(accountId)
  }

  private async runLoginLoop(
    accountId: string,
    dir: string,
    browser: { executablePath?: string; channel?: 'chrome' | 'msedge'; label: string },
    proxyUrl: string,
    onCaptured: (cookieHeader: string, expiresAt: string | null) => Promise<void>,
  ) {
    let context: BrowserContext | null = null
    let cancelled = false
    const cancel = () => {
      cancelled = true
    }

    try {
      const { chromium } = await import('playwright-core')
      const proxy = parsePlaywrightProxy(proxyUrl)
      context = await chromium.launchPersistentContext(dir, {
        headless: false,
        ...(browser.executablePath
          ? { executablePath: browser.executablePath }
          : { channel: browser.channel }),
        ...(proxy ? { proxy } : {}),
        viewport: { width: 1200, height: 820 },
        args: ['--no-first-run', '--no-default-browser-check'],
      })

      this.activeContexts.set(accountId, { context, cancel })
      context.once('close', () => {
        cancelled = true
      })

      const page = context.pages()[0] ?? (await context.newPage())
      this.setState(accountId, 'waiting_login', '请在弹出的浏览器窗口中手动登录 muse.ai（含 2FA / 验证码）')
      await page.goto('https://muse.ai/', { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {})

      const deadline = Date.now() + LOGIN_TIMEOUT_MS
      let lastCookieTried = ''

      while (!cancelled && Date.now() < deadline) {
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
              this.setState(accountId, 'succeeded', '登录态验证通过，已通过 Windows DPAPI 加密保存')
              return
            } catch (err) {
              const msg = err instanceof Error ? err.message : '验证未通过，等待继续完成登录'
              this.setState(accountId, 'waiting_login', `${msg}（请在浏览器中完成登录）`)
            }
          }
        }
        await wait(1500)
      }

      if (cancelled) {
        const cur = this.getState(accountId)
        if (cur.status !== 'succeeded') {
          this.setState(accountId, 'idle', '已取消或关闭浏览器登录窗口')
        }
      } else {
        this.setState(accountId, 'failed', '登录超时（10 分钟），请重试')
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '启动浏览器失败'
      this.setState(accountId, 'failed', `浏览器登录失败：${msg}`)
    } finally {
      this.activeContexts.delete(accountId)
      if (context) {
        await context.close().catch(() => {})
      }
    }
  }

  async cancelLogin(accountId: string): Promise<void> {
    const entry = this.activeContexts.get(accountId)
    if (!entry) {
      this.setState(accountId, 'idle', '')
      return
    }
    entry.cancel()
    await entry.context.close().catch(() => {})
    this.activeContexts.delete(accountId)
    this.setState(accountId, 'idle', '已取消登录')
  }

  /**
   * Single-flight, rate-limited headless refresh using the account's isolated Chromium profile.
   * Never bypasses interactive challenges — if no valid hatch_sess appears, fails cleanly.
   */
  async headlessRefresh(
    accountId: string,
    proxyUrl: string,
    onCaptured: (cookieHeader: string, expiresAt: string | null) => Promise<void>,
  ): Promise<boolean> {
    if (!this.hasProfile(accountId)) return false
    if (this.activeContexts.has(accountId) || this.refreshing.has(accountId)) return false
    const cooldown = this.refreshCooldownUntil.get(accountId) ?? 0
    if (Date.now() < cooldown) return false

    this.refreshing.add(accountId)
    let context: BrowserContext | null = null
    try {
      const browser = discoverSystemBrowser('auto')
      const { chromium } = await import('playwright-core')
      const proxy = parsePlaywrightProxy(proxyUrl)
      context = await chromium.launchPersistentContext(this.profileDir(accountId), {
        headless: true,
        ...(browser.executablePath
          ? { executablePath: browser.executablePath }
          : { channel: browser.channel }),
        ...(proxy ? { proxy } : {}),
        args: ['--no-first-run', '--no-default-browser-check'],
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
            return true
          } catch {
            // keep waiting briefly for refreshed session
          }
        }
        await wait(2000)
      }
      this.refreshCooldownUntil.set(accountId, Date.now() + REFRESH_COOLDOWN_MS)
      return false
    } catch {
      this.refreshCooldownUntil.set(accountId, Date.now() + REFRESH_COOLDOWN_MS)
      return false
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
    for (let i = 0; i < 3; i++) {
      try {
        rmSync(dir, { recursive: true, force: true })
        return
      } catch {
        await wait(200)
      }
    }
  }

  async closeAll(): Promise<void> {
    const ids = [...this.activeContexts.keys()]
    await Promise.all(ids.map((id) => this.cancelLogin(id)))
  }
}
