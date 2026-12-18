export interface NormalizedCookies {
  header: string
  expiresAt: string | null
  cookieNames: string[]
}

const MAX_COOKIE_INPUT_BYTES = 32 * 1024
const CONTROL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/
const STRICT_MUSE_DOMAINS = new Set(['muse.ai', '.muse.ai'])

function isAllowedMuseDomain(domain: unknown): boolean {
  if (typeof domain !== 'string') return false
  const cleaned = domain.trim().toLowerCase()
  return STRICT_MUSE_DOMAINS.has(cleaned)
}

function validatePair(name: string, value: string): [string, string] {
  const n = name.trim()
  const v = value.trim()
  if (!n || !v) throw new Error('Cookie 字段名或值为空')
  if (/[\r\n;=]/.test(n) || CONTROL_CHAR_RE.test(n)) {
    throw new Error('Cookie 字段名包含非法字符')
  }
  if (/[\r\n]/.test(v) || CONTROL_CHAR_RE.test(v)) {
    throw new Error('Cookie 值包含非法控制字符')
  }
  return [n, v]
}

function parseEpochExpiry(raw: unknown): string | null {
  const num = Number(raw)
  if (!Number.isFinite(num) || num <= 0) return null
  // Handle seconds vs milliseconds vs Chromium 1601-epoch microseconds
  let ms: number
  if (num > 1e15) {
    ms = Math.floor(num / 1000 - 11644473600 * 1000)
  } else if (num > 1e12) {
    ms = Math.floor(num)
  } else {
    ms = Math.floor(num * 1000)
  }
  if (ms < Date.UTC(2020, 0, 1) || ms > Date.UTC(2100, 0, 1)) return null
  return new Date(ms).toISOString()
}

function finalizePairs(pairs: Array<[string, string]>, expiresAt: string | null): NormalizedCookies {
  const map = new Map<string, string>()
  for (const [rawName, rawVal] of pairs) {
    const [name, value] = validatePair(rawName, rawVal)
    const prev = map.get(name)
    if (name === 'hatch_sess' && prev !== undefined && prev !== value) {
      throw new Error('检测到多个冲突的 hatch_sess Cookie，请检查导入内容')
    }
    map.set(name, value)
  }
  if (!map.get('hatch_sess')) {
    throw new Error('未找到有效的 hatch_sess 登录 Cookie（仅支持 muse.ai 域）')
  }
  const cookieNames = [...map.keys()]
  const header = cookieNames.map((k) => `${k}=${map.get(k)!}`).join('; ')
  return { header, expiresAt, cookieNames }
}

/**
 * Strictly normalize bare hatch_sess, Cookie header, JSON dict/Cookie-Editor array,
 * or Netscape cookies.txt into a clean Cookie header string.
 */
export function normalizeMuseCookies(rawInput: string): NormalizedCookies {
  if (typeof rawInput !== 'string') throw new Error('Cookie 内容不能为空')
  if (Buffer.byteLength(rawInput, 'utf8') > MAX_COOKIE_INPUT_BYTES) {
    throw new Error('Cookie 内容超出 32 KiB 限制')
  }
  let text = rawInput.trim()
  if (!text) throw new Error('Cookie 内容不能为空')
  if (text.toLowerCase().startsWith('cookie:')) {
    text = text.slice(7).trim()
  }
  if (!text) throw new Error('Cookie 内容不能为空')

  // 1. JSON dict or Cookie-Editor JSON array
  if (text.startsWith('{') || text.startsWith('[')) {
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new Error('JSON 格式 Cookie 解析失败')
    }
    if (Array.isArray(parsed)) {
      const pairs: Array<[string, string]> = []
      let expiresAt: string | null = null
      for (const item of parsed) {
        if (!item || typeof item !== 'object') continue
        const row = item as Record<string, unknown>
        if ('domain' in row && row.domain !== undefined && !isAllowedMuseDomain(row.domain)) {
          continue
        }
        const name = typeof row.name === 'string' ? row.name : ''
        const value = row.value !== undefined && row.value !== null ? String(row.value) : ''
        if (!name || !value) continue
        pairs.push([name, value])
        if (name.trim() === 'hatch_sess') {
          expiresAt = parseEpochExpiry(row.expirationDate ?? row.expires ?? row.expiry) ?? expiresAt
        }
      }
      return finalizePairs(pairs, expiresAt)
    }
    if (parsed && typeof parsed === 'object') {
      const obj = parsed as Record<string, unknown>
      const src =
        obj.cookies && typeof obj.cookies === 'object' && !Array.isArray(obj.cookies)
          ? (obj.cookies as Record<string, unknown>)
          : obj
      const pairs: Array<[string, string]> = []
      for (const [k, v] of Object.entries(src)) {
        if (v === null || v === undefined || typeof v === 'object') continue
        pairs.push([k, String(v)])
      }
      return finalizePairs(pairs, null)
    }
  }

  // 2. Netscape cookie jar (tab-separated, 7+ columns)
  const jarPairs: Array<[string, string]> = []
  let jarRows = 0
  let jarExpires: string | null = null
  for (const rawLine of text.split(/\r?\n/)) {
    const cleaned = rawLine.replace(/^#HttpOnly_/i, '').trim()
    if (!cleaned || cleaned.startsWith('#')) continue
    const cols = cleaned.split('\t')
    if (cols.length >= 7) {
      jarRows++
      if (isAllowedMuseDomain(cols[0])) {
        const name = cols[5]
        const value = cols[6]
        jarPairs.push([name, value])
        if (name.trim() === 'hatch_sess') {
          jarExpires = parseEpochExpiry(cols[4]) ?? jarExpires
        }
      }
    }
  }
  if (jarRows > 0) {
    return finalizePairs(jarPairs, jarExpires)
  }

  // 3. Bare hatch_sess token (single token without '=' or ';')
  if (!text.includes('=') && !text.includes(';')) {
    if (/\r|\n/.test(text) || CONTROL_CHAR_RE.test(text)) {
      throw new Error('Cookie 包含非法换行或控制字符')
    }
    return finalizePairs([['hatch_sess', text]], null)
  }

  // 4. Raw Cookie header (`a=b; c=d`)
  if (/[\r\n]/.test(text) || CONTROL_CHAR_RE.test(text)) {
    throw new Error('Cookie Header 不能包含换行或控制字符')
  }
  const pairs: Array<[string, string]> = []
  for (const part of text.split(';')) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) throw new Error('Cookie Header 格式无效')
    pairs.push([trimmed.slice(0, eq), trimmed.slice(eq + 1)])
  }
  return finalizePairs(pairs, null)
}
