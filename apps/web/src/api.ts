import type {
  ConnectorAccountInfo,
  ConnectorBatchTokensRequest,
  ConnectorBatchTokensResponse,
  CreateMuseGroupRequest,
  GroupMessage,
  MuseGroup,
  PeerAcceptInviteRequest,
  PeerAccountOverview,
  PeerAutoMeshResponse,
  PeerCreateInviteRequest,
  PeerDisconnectRequest,
  PeerInvite,
  ProtocolChatBootstrap,
  ProtocolChatEvent,
  ProtocolChatHistory,
  ProtocolConnectorActionResponse,
  ProtocolConnectorConnectRequest,
  ProtocolConnectorDetail,
  ProtocolConnectorDisconnectRequest,
  ProtocolConnectorListResponse,
  ProtocolConnectorReconnectRequest,
  ProtocolCustomConnectorRegisterRequest,
  ProtocolSession,
  SendGroupMessageRequest,
  UpdateMuseGroupRequest,
} from '@muse/shared'
import { api, client } from './common'

export { api }
export type { ProtocolChatBootstrap, ProtocolChatEvent }

/** Connector management helpers (same-origin local control-plane endpoints). */

export function connectorInfo(accountId: string) {
  return api<ConnectorAccountInfo>(`accounts/${encodeURIComponent(accountId)}/connector/info`)
}

export function revokeConnectorToken(accountId: string) {
  return api<{ ok: true; accountId: string }>(
    `accounts/${encodeURIComponent(accountId)}/connector-token`,
    undefined,
    'DELETE',
  )
}

export function cancelConnectorTask(accountId: string, taskId?: string) {
  return api<{ ok: true; accountId: string; taskId: string; cancelRequested: true }>(
    `accounts/${encodeURIComponent(accountId)}/connector/cancel`,
    taskId ? { taskId } : {},
  )
}

export function batchConnectorTokens(input: ConnectorBatchTokensRequest = {}) {
  return api<ConnectorBatchTokensResponse>('connector/batch-tokens', input)
}

/* ---------------------------------------------------------------------------- *
 * Protocol live chat — Phase F fast bootstrap / SWR helpers.
 * ---------------------------------------------------------------------------- */

/** Enhanced history page returned by `GET /protocol/chat` (supports `beforeSeq` / `mode`). */
export type ProtocolChatHistoryPage = ProtocolChatHistory

export type ProtocolChatHistoryResult = ProtocolChatHistoryPage

/** Lightweight latency / data-source metadata for the sync capsule. */
export interface ProtocolTimingMeta {
  source: 'cache' | 'live'
  totalMs: number
}

export interface ProtocolChatBootstrapResult extends ProtocolChatBootstrap {
  timing: ProtocolTimingMeta
}

export interface ProtocolChatHistoryPageResult extends ProtocolChatHistoryPage {
  timing?: ProtocolTimingMeta
}

const CHAT_BOOTSTRAP_STALE_MS = 8_000
const CHAT_PREFETCH_THROTTLE_MS = 5_000

/** Shared query key so hover prefetch and the open drawer hit the exact same cache entry. */
export const protocolChatBootstrapKey = (accountId: string, sessionId = '') =>
  ['protocol/chat-bootstrap', accountId, sessionId] as const

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now()
}

function withQuery(
  path: string,
  params: Record<string, string | number | undefined | null>,
): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue
    search.set(key, String(value))
  }
  const qs = search.toString()
  return qs ? `${path}?${qs}` : path
}

async function readErrorMessage(res: Response): Promise<string> {
  const data = (await res.json().catch(() => null)) as { error?: unknown } | null
  return typeof data?.error === 'string' && data.error ? data.error : '无法连接本机服务'
}

interface ParsedServerTiming {
  /** true = cache hit/stale, false = cache miss/bypass, null = not reported */
  cacheHit: boolean | null
  totalMs: number | null
  rpcMs: number | null
  hasRpc: boolean
}

/**
 * Parses a `Server-Timing` header such as:
 *   `cache;desc="hit", total;dur=4.2`
 *   `rpc;dur=312.5, total;dur=318.1`
 */
function parseServerTiming(header: string | null): ParsedServerTiming {
  const parsed: ParsedServerTiming = { cacheHit: null, totalMs: null, rpcMs: null, hasRpc: false }
  if (!header) return parsed
  for (const segment of header.split(',')) {
    const tokens = segment
      .split(';')
      .map((token) => token.trim())
      .filter(Boolean)
    if (!tokens.length) continue
    const name = tokens[0].toLowerCase()
    let dur: number | null = null
    let desc = ''
    for (const token of tokens.slice(1)) {
      const eq = token.indexOf('=')
      if (eq < 0) continue
      const key = token.slice(0, eq).trim().toLowerCase()
      let value = token.slice(eq + 1).trim()
      if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
        value = value.slice(1, -1)
      }
      if (key === 'dur') {
        const n = Number(value)
        if (Number.isFinite(n)) dur = n
      } else if (key === 'desc') {
        desc = value.toLowerCase()
      }
    }
    if (name === 'cache') {
      if (desc.includes('hit') || desc.includes('stale') || desc.includes('fresh')) {
        parsed.cacheHit = true
      } else if (desc.includes('miss') || desc.includes('bypass')) {
        parsed.cacheHit = false
      }
    } else if (name === 'rpc') {
      parsed.hasRpc = true
      if (dur !== null) parsed.rpcMs = dur
    } else if (name === 'total') {
      if (dur !== null) parsed.totalMs = dur
    }
  }
  return parsed
}

function buildTiming(res: Response, startedAt: number, cachedHint?: boolean): ProtocolTimingMeta {
  const parsed = parseServerTiming(res.headers.get('Server-Timing'))
  const elapsed = Math.max(0, nowMs() - startedAt)
  const rawMs = parsed.totalMs ?? parsed.rpcMs ?? elapsed
  const source: 'cache' | 'live' =
    parsed.cacheHit === true
      ? 'cache'
      : parsed.cacheHit === false
        ? 'live'
        : parsed.hasRpc
          ? 'live'
          : cachedHint
            ? 'cache'
            : 'live'
  return { source, totalMs: Math.round(rawMs * 10) / 10 }
}

function sortEvents(events: ProtocolChatEvent[]): ProtocolChatEvent[] {
  return [...events].sort((a, b) => a.seq - b.seq)
}

/**
 * Fetches the merged first-screen payload (sessions + latest chat events) in a
 * single round trip. On servers that predate the bootstrap endpoint (404), it
 * transparently falls back to `/protocol/sessions` + `/protocol/chat`.
 */
export async function protocolChatBootstrap(
  accountId: string,
  opts: { sessionId?: string; limit?: number } = {},
): Promise<ProtocolChatBootstrapResult> {
  const startedAt = nowMs()
  const limit = opts.limit ?? 20
  const sessionId = opts.sessionId?.trim() || undefined
  const url = withQuery(
    `/api/accounts/${encodeURIComponent(accountId)}/protocol/chat/bootstrap`,
    { limit, sessionId },
  )
  const res = await fetch(url)
  if (res.status === 404) {
    return fallbackProtocolChatBootstrap(accountId, { sessionId, limit }, startedAt)
  }
  if (!res.ok) throw new Error(await readErrorMessage(res))
  const data = (await res.json()) as Partial<ProtocolChatBootstrap>
  const events = sortEvents(Array.isArray(data.events) ? data.events : [])
  const oldestSeq =
    typeof data.oldestSeq === 'number' ? data.oldestSeq : events.length ? events[0].seq : null
  const maxSeq =
    typeof data.maxSeq === 'number' ? data.maxSeq : events.length ? events[events.length - 1].seq : 0
  const cached = Boolean(data.cached)
  return {
    sessions: Array.isArray(data.sessions) ? data.sessions : [],
    activeSessionId: data.activeSessionId ?? null,
    sessionId: data.sessionId ?? '',
    events,
    maxSeq,
    hasMore: Boolean(data.hasMore),
    oldestSeq,
    cached,
    stale: Boolean(data.stale),
    syncedAt: data.syncedAt ?? null,
    timing: buildTiming(res, startedAt, cached),
  }
}

async function fallbackProtocolChatBootstrap(
  accountId: string,
  opts: { sessionId?: string; limit: number },
  startedAt: number,
): Promise<ProtocolChatBootstrapResult> {
  const id = encodeURIComponent(accountId)
  const chatUrl = withQuery(`/api/accounts/${id}/protocol/chat`, {
    limit: opts.limit,
    sessionId: opts.sessionId,
  })
  const [sessionsRes, chatRes] = await Promise.all([
    fetch(`/api/accounts/${id}/protocol/sessions`),
    fetch(chatUrl),
  ])
  if (!sessionsRes.ok) throw new Error(await readErrorMessage(sessionsRes))
  if (!chatRes.ok) throw new Error(await readErrorMessage(chatRes))
  const sessionsData = (await sessionsRes.json()) as {
    sessions?: ProtocolSession[]
    activeSessionId?: string | null
  }
  const chat = (await chatRes.json()) as Partial<ProtocolChatHistory>
  const events = sortEvents(Array.isArray(chat.events) ? chat.events : [])
  const oldestSeq = events.length ? events[0].seq : null
  const newestSeq = events.length ? events[events.length - 1].seq : 0
  return {
    sessions: Array.isArray(sessionsData.sessions) ? sessionsData.sessions : [],
    activeSessionId: sessionsData.activeSessionId ?? null,
    sessionId: chat.sessionId ?? opts.sessionId ?? '',
    events,
    maxSeq: typeof chat.maxSeq === 'number' ? chat.maxSeq : newestSeq,
    hasMore: events.length >= opts.limit,
    oldestSeq,
    cached: false,
    stale: false,
    syncedAt: null,
    timing: {
      source: 'live',
      totalMs: Math.round(Math.max(0, nowMs() - startedAt) * 10) / 10,
    },
  }
}

/** Fetches one history page (optionally older than `beforeSeq`) with timing metadata. */
export async function protocolChatHistoryPage(
  accountId: string,
  opts: {
    sessionId?: string
    limit?: number
    beforeSeq?: number
    mode?: 'swr' | 'live'
  } = {},
): Promise<ProtocolChatHistoryPageResult> {
  const startedAt = nowMs()
  const url = withQuery(`/api/accounts/${encodeURIComponent(accountId)}/protocol/chat`, {
    limit: opts.limit ?? 20,
    sessionId: opts.sessionId?.trim() || undefined,
    beforeSeq: opts.beforeSeq,
    mode: opts.mode,
  })
  const res = await fetch(url)
  if (!res.ok) throw new Error(await readErrorMessage(res))
  const data = (await res.json()) as Partial<ProtocolChatHistoryPage>
  const events = sortEvents(Array.isArray(data.events) ? data.events : [])
  return {
    ...data,
    sessionId: data.sessionId ?? '',
    events,
    maxSeq: typeof data.maxSeq === 'number' ? data.maxSeq : 0,
    timing: buildTiming(res, startedAt, data.cached),
  }
}

const prefetchedAt = new Map<string, number>()

/**
 * Warms the default-session bootstrap cache on card hover/focus so opening the
 * drawer is instant. Throttled per account (5s) and never throws into the UI.
 */
export function prefetchProtocolChat(accountId: string): void {
  if (!accountId) return
  if (typeof document !== 'undefined' && document.hidden) return
  const now = Date.now()
  const last = prefetchedAt.get(accountId) ?? 0
  if (now - last < CHAT_PREFETCH_THROTTLE_MS) return
  prefetchedAt.set(accountId, now)
  try {
    void client
      .prefetchQuery({
        queryKey: protocolChatBootstrapKey(accountId, ''),
        queryFn: () => protocolChatBootstrap(accountId, { limit: 20 }),
        staleTime: CHAT_BOOTSTRAP_STALE_MS,
      })
      .catch(() => {})
  } catch {
    // Best-effort warm-up only; swallow any synchronous error.
  }
}

/* ---------------------------------------------------------------------------- *
 * Native Meta Muse Connectors (Gmail / GitHub / Slack / Notion / Custom OAuth & MCP)
 * ---------------------------------------------------------------------------- */

export function protocolConnectors(accountId: string, mode: 'swr' | 'live' = 'swr') {
  const qs = mode ? `?mode=${mode}` : ''
  return api<ProtocolConnectorListResponse>(
    `accounts/${encodeURIComponent(accountId)}/protocol/connectors${qs}`,
  )
}

export function protocolConnectorDetail(accountId: string, connectorId: string) {
  return api<ProtocolConnectorDetail>(
    `accounts/${encodeURIComponent(accountId)}/protocol/connectors/${encodeURIComponent(connectorId)}`,
  )
}

export function protocolConnectConnector(
  accountId: string,
  connectorId: string,
  input: ProtocolConnectorConnectRequest = {},
) {
  return api<ProtocolConnectorActionResponse>(
    `accounts/${encodeURIComponent(accountId)}/protocol/connectors/${encodeURIComponent(connectorId)}/connect`,
    input,
  )
}

export function protocolReconnectConnector(
  accountId: string,
  connectorId: string,
  input: ProtocolConnectorReconnectRequest = {},
) {
  return api<ProtocolConnectorActionResponse>(
    `accounts/${encodeURIComponent(accountId)}/protocol/connectors/${encodeURIComponent(connectorId)}/reconnect`,
    input,
  )
}

export function protocolDisconnectConnector(
  accountId: string,
  connectorId: string,
  input: ProtocolConnectorDisconnectRequest = {},
) {
  return api<ProtocolConnectorActionResponse>(
    `accounts/${encodeURIComponent(accountId)}/protocol/connectors/${encodeURIComponent(connectorId)}/disconnect`,
    input,
  )
}

export function protocolRegisterCustomConnector(
  accountId: string,
  input: ProtocolCustomConnectorRegisterRequest,
) {
  return api<ProtocolConnectorActionResponse>(
    `accounts/${encodeURIComponent(accountId)}/protocol/custom-connectors`,
    input,
  )
}

export function protocolDeleteCustomConnector(accountId: string, connectorId: string) {
  return api<ProtocolConnectorActionResponse>(
    `accounts/${encodeURIComponent(accountId)}/protocol/custom-connectors/${encodeURIComponent(connectorId)}`,
    undefined,
    'DELETE',
  )
}

/* ---------------------------------------------------------------------------- *
 * Phase H — Multi-Muse Squad Group Chat ("拉群干活")
 * ---------------------------------------------------------------------------- */

export function listGroups() {
  return api<MuseGroup[]>('groups')
}

export function createGroup(input: CreateMuseGroupRequest) {
  return api<MuseGroup>('groups', input)
}

export function getGroup(id: string) {
  return api<MuseGroup>(`groups/${encodeURIComponent(id)}`)
}

export function updateGroup(id: string, patch: UpdateMuseGroupRequest) {
  return api<MuseGroup>(`groups/${encodeURIComponent(id)}`, patch, 'PATCH')
}

export function deleteGroup(id: string) {
  return api<{ ok: true; groupId: string }>(`groups/${encodeURIComponent(id)}`, undefined, 'DELETE')
}

export function listGroupMessages(id: string, limit?: number) {
  const qs = limit ? `?limit=${encodeURIComponent(String(limit))}` : ''
  return api<GroupMessage[]>(`groups/${encodeURIComponent(id)}/messages${qs}`)
}

export function sendGroupMessage(id: string, input: SendGroupMessageRequest) {
  return api<{ ok: true; groupId: string; runId: string; userMessage: GroupMessage }>(
    `groups/${encodeURIComponent(id)}/messages`,
    input,
  )
}

export function abortGroupRun(id: string) {
  return api<{ ok: true; groupId: string; aborted: boolean }>(
    `groups/${encodeURIComponent(id)}/abort`,
    undefined,
  )
}

export function groupExportUrl(id: string) {
  return `/api/groups/${encodeURIComponent(id)}/export`
}

/* ---------------------------------------------------------------------------- *
 * Phase H — Native Muse Network (`peers.*`) & fleet Auto-Mesh
 * ---------------------------------------------------------------------------- */

export function protocolPeersOverview(accountId: string) {
  return api<PeerAccountOverview>(`accounts/${encodeURIComponent(accountId)}/protocol/peers`)
}

export function protocolCreatePeerInvite(accountId: string, input: PeerCreateInviteRequest = {}) {
  return api<PeerInvite>(`accounts/${encodeURIComponent(accountId)}/protocol/peers/invite`, input)
}

export function protocolAcceptPeerInvite(accountId: string, input: PeerAcceptInviteRequest) {
  return api<{ ok: boolean; raw?: unknown }>(
    `accounts/${encodeURIComponent(accountId)}/protocol/peers/accept-invite`,
    input,
  )
}

export function protocolAcceptPeerInbox(accountId: string, deliveryId: string) {
  return api<{ ok: boolean; raw?: unknown }>(
    `accounts/${encodeURIComponent(accountId)}/protocol/peers/inbox/${encodeURIComponent(deliveryId)}/accept`,
    {},
  )
}

export function protocolDeclinePeerInbox(accountId: string, deliveryId: string) {
  return api<{ ok: boolean; raw?: unknown }>(
    `accounts/${encodeURIComponent(accountId)}/protocol/peers/inbox/${encodeURIComponent(deliveryId)}/decline`,
    {},
  )
}

export function protocolConfirmPeerRequest(accountId: string, relationshipGenerationId: string) {
  return api<{ ok: boolean; sasCode?: string | null; raw?: unknown }>(
    `accounts/${encodeURIComponent(accountId)}/protocol/peers/requests/${encodeURIComponent(relationshipGenerationId)}/confirm`,
    {},
  )
}

export function protocolDisconnectPeer(accountId: string, input: PeerDisconnectRequest) {
  return api<{ ok: boolean; raw?: unknown }>(
    `accounts/${encodeURIComponent(accountId)}/protocol/peers/disconnect`,
    input,
  )
}

export function autoMeshPeers(accountIds: string[]) {
  return api<PeerAutoMeshResponse>('protocol/peers/auto-mesh', { accountIds })
}
