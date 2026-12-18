import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type {
  AccountProxyMode,
  ClashNodeInfo,
  ClashSubscriptionParseResult,
  ProxyMode,
  ProxySettings,
  UpdateProxySettings,
} from '@muse/shared'
import type { Vault } from '../../vault/index.js'

const ALLOWED_PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks5:', 'socks5h:'])
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/

const VAULT_STATIC_PROXY = 'proxy-global-static-url'
const VAULT_CLASH_SECRET = 'proxy-global-clash-secret'
const VAULT_CLASH_SUB = 'proxy-global-clash-sub'

export function accountProxyVaultKey(accountId: string) {
  return 'muse-proxy-' + accountId
}

export function normalizeProxyUrl(
  rawUrl: string,
  username?: string,
  password?: string,
): { fullUrl: string; display: string } {
  const trimmed = rawUrl.trim()
  if (!trimmed) throw new Error('代理地址不能为空')
  if (CONTROL_CHAR_RE.test(trimmed)) throw new Error('代理地址包含非法字符')
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : 'http://' + trimmed
  let parsed: URL
  try {
    parsed = new URL(withScheme)
  } catch {
    throw new Error('代理地址格式无效，请使用 http:// 或 socks5://')
  }
  if (!ALLOWED_PROXY_PROTOCOLS.has(parsed.protocol)) {
    throw new Error('代理协议仅支持 http / https / socks5 / socks5h')
  }
  if (!parsed.hostname) throw new Error('代理地址缺少主机名')
  if (username?.trim()) {
    parsed.username = username.trim()
    if (password !== undefined) parsed.password = password
  }
  const hasAuth = Boolean(parsed.username || parsed.password)
  const portPart = parsed.port ? ':' + parsed.port : ''
  const display = `${parsed.protocol}//${hasAuth ? '***@' : ''}${parsed.hostname}${portPart}`
  return { fullUrl: parsed.toString().replace(/\/$/, ''), display }
}

export function sanitizeProxyDisplay(rawUrl: string): string {
  if (!rawUrl.trim()) return ''
  try {
    return normalizeProxyUrl(rawUrl).display
  } catch {
    return '已配置代理'
  }
}

export function maskSubscriptionPreview(rawUrl: string): string {
  if (!rawUrl.trim()) return ''
  try {
    const u = new URL(rawUrl)
    return `${u.protocol}//${u.host}/***`
  } catch {
    return ''
  }
}

export function parsePlaywrightProxy(rawUrl: string): {
  server: string
  username?: string
  password?: string
} | undefined {
  if (!rawUrl.trim()) return undefined
  const u = new URL(rawUrl)
  // Chromium / Playwright expects socks5:// rather than curl's socks5h://
  const proto = u.protocol === 'socks5h:' ? 'socks5:' : u.protocol
  const server = `${proto}//${u.hostname}${u.port ? ':' + u.port : ''}`
  const username = u.username ? decodeURIComponent(u.username) : undefined
  const password = u.password ? decodeURIComponent(u.password) : undefined
  return { server, ...(username ? { username } : {}), ...(password ? { password } : {}) }
}

interface StoredProxyFile {
  mode: ProxyMode
  clashProxyUrl: string
  clashApiUrl: string
  clashGroup: string
  clashNode: string
  clashSubscriptionPreview: string
  staticProxyDisplay: string
}

const DEFAULT_PROXY_FILE: StoredProxyFile = {
  mode: 'direct',
  clashProxyUrl: 'http://127.0.0.1:7897',
  clashApiUrl: 'http://127.0.0.1:9090',
  clashGroup: '',
  clashNode: '',
  clashSubscriptionPreview: '',
  staticProxyDisplay: '',
}

export class ProxyPreferences {
  private path: string
  private stored: StoredProxyFile = { ...DEFAULT_PROXY_FILE }
  private cached: ProxySettings = {
    ...DEFAULT_PROXY_FILE,
    hasClashSecret: false,
    hasClashSubscription: false,
    hasStaticProxy: false,
  }

  constructor(
    dir: string,
    readonly vault: Vault,
  ) {
    this.path = join(dir, 'proxy.json')
  }

  get value(): ProxySettings {
    return this.cached
  }

  async load(): Promise<ProxySettings> {
    if (existsSync(this.path)) {
      try {
        const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as Partial<StoredProxyFile>
        this.stored = { ...DEFAULT_PROXY_FILE, ...parsed }
      } catch {
        this.stored = { ...DEFAULT_PROXY_FILE }
      }
    }
    const [hasStatic, hasSecret, hasSub] = await Promise.all([
      this.vault.get(VAULT_STATIC_PROXY).then(Boolean),
      this.vault.get(VAULT_CLASH_SECRET).then(Boolean),
      this.vault.get(VAULT_CLASH_SUB).then(Boolean),
    ])
    this.cached = {
      ...this.stored,
      hasStaticProxy: hasStatic,
      hasClashSecret: hasSecret,
      hasClashSubscription: hasSub,
    }
    return this.cached
  }

  async save(input: UpdateProxySettings): Promise<ProxySettings> {
    const next: StoredProxyFile = { ...this.stored, mode: input.mode }

    if (input.clashProxyUrl !== undefined && input.clashProxyUrl.trim()) {
      const normalized = normalizeProxyUrl(input.clashProxyUrl)
      next.clashProxyUrl = normalized.fullUrl
    }
    if (input.clashApiUrl !== undefined) {
      const apiTrim = input.clashApiUrl.trim()
      if (apiTrim) {
        const u = new URL(apiTrim)
        if (!['http:', 'https:'].includes(u.protocol)) {
          throw new Error('Clash 控制 API 仅支持 http/https')
        }
        next.clashApiUrl = u.toString().replace(/\/$/, '')
      } else {
        next.clashApiUrl = ''
      }
    }
    if (input.clashGroup !== undefined) next.clashGroup = input.clashGroup.trim()
    if (input.clashNode !== undefined) next.clashNode = input.clashNode.trim()

    if (input.clearClashSecret) {
      await this.vault.delete(VAULT_CLASH_SECRET)
    } else if (input.clashSecret !== undefined && input.clashSecret.trim()) {
      await this.vault.set(VAULT_CLASH_SECRET, input.clashSecret.trim())
    }

    if (input.clearClashSubscription) {
      await this.vault.delete(VAULT_CLASH_SUB)
      next.clashSubscriptionPreview = ''
    } else if (input.clashSubscriptionUrl !== undefined && input.clashSubscriptionUrl.trim()) {
      const subUrl = input.clashSubscriptionUrl.trim()
      const u = new URL(subUrl)
      if (!['http:', 'https:'].includes(u.protocol)) {
        throw new Error('Clash 订阅地址仅支持 http/https')
      }
      await this.vault.set(VAULT_CLASH_SUB, subUrl)
      next.clashSubscriptionPreview = maskSubscriptionPreview(subUrl)
    }

    if (input.clearStaticProxy) {
      await this.vault.delete(VAULT_STATIC_PROXY)
      next.staticProxyDisplay = ''
    } else if (input.staticProxyUrl !== undefined && input.staticProxyUrl.trim()) {
      const normalized = normalizeProxyUrl(
        input.staticProxyUrl,
        input.staticProxyUsername,
        input.staticProxyPassword,
      )
      await this.vault.set(VAULT_STATIC_PROXY, normalized.fullUrl)
      next.staticProxyDisplay = normalized.display
    }

    if (next.mode === 'static' && !(await this.vault.get(VAULT_STATIC_PROXY))) {
      throw new Error('启用静态 IP 代理前请填写有效的静态代理地址')
    }
    if (next.mode === 'clash' && !next.clashProxyUrl.trim()) {
      throw new Error('启用 Clash 模式前请填写本机 Clash 代理端口地址')
    }

    mkdirSync(dirname(this.path), { recursive: true })
    writeFileSync(this.path, JSON.stringify(next, null, 2))
    this.stored = next
    return this.load()
  }

  async resolveEffective(
    accountMode: AccountProxyMode = 'inherit',
    accountId?: string,
  ): Promise<{ mode: ProxyMode; proxyUrl: string; display: string }> {
    const effectiveMode: ProxyMode = accountMode === 'inherit' ? this.stored.mode : accountMode

    if (effectiveMode === 'direct') {
      return { mode: 'direct', proxyUrl: '', display: '本地直连' }
    }

    if (effectiveMode === 'clash') {
      const acctUrl =
        accountMode === 'clash' && accountId
          ? await this.vault.get(accountProxyVaultKey(accountId))
          : undefined
      const url = acctUrl || this.stored.clashProxyUrl
      if (!url) throw new Error('尚未配置 Clash 本地代理端口地址')
      return { mode: 'clash', proxyUrl: url, display: `Clash (${sanitizeProxyDisplay(url)})` }
    }

    // static mode
    const acctUrl =
      accountMode === 'static' && accountId
        ? await this.vault.get(accountProxyVaultKey(accountId))
        : undefined
    const globalUrl = await this.vault.get(VAULT_STATIC_PROXY)
    const url = acctUrl || globalUrl
    if (!url) throw new Error('尚未配置静态 IP 代理地址')
    return { mode: 'static', proxyUrl: url, display: `静态代理 (${sanitizeProxyDisplay(url)})` }
  }

  async getClashSubscriptionUrl(): Promise<string | undefined> {
    return this.vault.get(VAULT_CLASH_SUB)
  }

  async getClashSecret(): Promise<string | undefined> {
    return this.vault.get(VAULT_CLASH_SECRET)
  }
}

/**
 * Lightweight Clash YAML / Base64 subscription inspector + optional local Clash
 * External Controller probe. Never executes arbitrary code; extracts node names & types only.
 */
export async function parseClashSubscription(
  subUrl: string | undefined,
  clashApiUrl: string,
  clashSecret?: string,
): Promise<ClashSubscriptionParseResult> {
  const nodes: ClashNodeInfo[] = []
  const groups: string[] = []
  let clashApiReachable = false

  // 1. Best-effort check local Clash External Controller API
  if (clashApiUrl) {
    try {
      const u = new URL(clashApiUrl)
      if (['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) {
        const res = await fetch(clashApiUrl.replace(/\/$/, '') + '/proxies', {
          headers: clashSecret ? { Authorization: `Bearer ${clashSecret}` } : {},
          signal: AbortSignal.timeout(3000),
        })
        if (res.ok) {
          clashApiReachable = true
          const data = (await res.json()) as {
            proxies?: Record<string, { name?: string; type?: string; all?: string[] }>
          }
          for (const [key, item] of Object.entries(data.proxies ?? {})) {
            if (item?.type === 'Selector' || item?.type === 'URLTest' || item?.type === 'Fallback') {
              groups.push(key)
            }
          }
        }
      }
    } catch {
      clashApiReachable = false
    }
  }

  // 2. Parse Clash subscription URL if provided
  if (subUrl) {
    const u = new URL(subUrl)
    if (!['http:', 'https:'].includes(u.protocol)) {
      throw new Error('Clash 订阅地址仅支持 http/https')
    }
    const res = await fetch(subUrl, {
      headers: { 'User-Agent': 'clash-verge/v2.0.0' },
      signal: AbortSignal.timeout(15000),
    })
    if (!res.ok) throw new Error(`拉取 Clash 订阅失败 (HTTP ${res.status})`)
    const text = (await res.text()).slice(0, 2 * 1024 * 1024)
    parseClashText(text, nodes, groups)
  }

  const dedupGroups = [...new Set(groups)].slice(0, 40)
  const hint = clashApiReachable
    ? `已检测到本机 Clash 控制接口（${dedupGroups.length} 个策略组），流量将经由本地 Clash 代理端口转发。`
    : '已解析订阅节点清单。请确保本机 Clash / Mihomo 客户端已导入该订阅并开启混合代理端口（如 127.0.0.1:7897）。'

  return {
    ok: nodes.length > 0 || clashApiReachable,
    total: nodes.length,
    nodes: nodes.slice(0, 120),
    groups: dedupGroups,
    clashApiReachable,
    hint,
  }
}

function parseClashText(raw: string, nodes: ClashNodeInfo[], groups: string[]) {
  const trimmed = raw.trim()
  // Case A: YAML proxies list (`proxies:` section)
  if (/^\s*proxies\s*:/m.test(trimmed)) {
    const lines = trimmed.split(/\r?\n/)
    let section: 'none' | 'proxies' | 'groups' = 'none'
    let current: Partial<ClashNodeInfo> | null = null
    const flush = () => {
      if (current?.name) {
        nodes.push({
          name: current.name,
          type: current.type || 'proxy',
          ...(current.server ? { server: current.server } : {}),
          ...(current.port ? { port: current.port } : {}),
        })
      }
      current = null
    }
    for (const line of lines) {
      if (/^proxies\s*:/.test(line)) {
        flush()
        section = 'proxies'
        continue
      }
      if (/^proxy-groups\s*:/.test(line)) {
        flush()
        section = 'groups'
        continue
      }
      if (/^[a-zA-Z0-9_-]+\s*:/.test(line) && !line.startsWith(' ')) {
        flush()
        section = 'none'
        continue
      }
      if (section === 'proxies') {
        // Inline flow mapping: - { name: ..., type: ..., server: ..., port: ... }
        const inlineName = line.match(/-\s*\{[^}]*\bname\s*:\s*['"]?([^,'"}]+)['"]?/)
        if (inlineName) {
          flush()
          const typeM = line.match(/\btype\s*:\s*['"]?([^,'"}]+)['"]?/)
          const srvM = line.match(/\bserver\s*:\s*['"]?([^,'"}]+)['"]?/)
          const portM = line.match(/\bport\s*:\s*(\d+)/)
          nodes.push({
            name: inlineName[1].trim(),
            type: typeM ? typeM[1].trim() : 'proxy',
            ...(srvM ? { server: srvM[1].trim() } : {}),
            ...(portM ? { port: Number(portM[1]) } : {}),
          })
          continue
        }
        const blockName = line.match(/^\s*-\s*name\s*:\s*['"]?(.+?)['"]?\s*$/)
        if (blockName) {
          flush()
          current = { name: blockName[1].trim() }
          continue
        }
        if (current) {
          const typeM = line.match(/^\s+type\s*:\s*['"]?(.+?)['"]?\s*$/)
          if (typeM) current.type = typeM[1].trim()
          const srvM = line.match(/^\s+server\s*:\s*['"]?(.+?)['"]?\s*$/)
          if (srvM) current.server = srvM[1].trim()
          const portM = line.match(/^\s+port\s*:\s*(\d+)\s*$/)
          if (portM) current.port = Number(portM[1])
        }
      } else if (section === 'groups') {
        const gName = line.match(/^\s*-\s*name\s*:\s*['"]?(.+?)['"]?\s*$/)
        if (gName) groups.push(gName[1].trim())
      }
    }
    flush()
    return
  }

  // Case B: Base64-encoded URI list (vmess://, vless://, trojan://, ss://, hysteria2://)
  let decoded = trimmed
  if (!/^(vmess|vless|trojan|ss|ssr|hysteria2?):\/\//im.test(trimmed)) {
    try {
      decoded = Buffer.from(trimmed.replace(/\s+/g, ''), 'base64').toString('utf8')
    } catch {
      return
    }
  }
  for (const line of decoded.split(/\r?\n/)) {
    const uri = line.trim()
    const scheme = uri.match(/^([a-z0-9]+):\/\//i)?.[1]?.toLowerCase()
    if (!scheme) continue
    if (scheme === 'vmess') {
      try {
        const obj = JSON.parse(Buffer.from(uri.slice(8), 'base64').toString('utf8')) as {
          ps?: string
          add?: string
          port?: string | number
        }
        if (obj.ps) {
          nodes.push({
            name: String(obj.ps),
            type: 'vmess',
            ...(obj.add ? { server: String(obj.add) } : {}),
            ...(obj.port ? { port: Number(obj.port) || undefined } : {}),
          })
        }
      } catch {}
    } else {
      const hashIdx = uri.indexOf('#')
      const name = hashIdx >= 0 ? decodeURIComponent(uri.slice(hashIdx + 1)) : `${scheme}-node`
      nodes.push({ name: name.trim() || scheme, type: scheme })
    }
  }
}
