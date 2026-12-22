import { createHash, randomBytes } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import type {
  AccountProxyMode,
  AccountProxyUpdate,
  Approval,
  DispatchReceipt,
  DispatchRequest,
  DurableEvent,
  ImportMuseCookie,
  MuseDriver,
  MuseEvent,
  PeerAcceptInviteRequest,
  PeerActivityItem,
  PeerDisconnectRequest,
  PeerInboxItem,
  PeerInvite,
  PeerRequestItem,
  PeerSummary,
  ProtocolAccountInfo,
  ProtocolBrowserTask,
  ProtocolChatBootstrap,
  ProtocolChatHistory,
  ProtocolConnectorActionResponse,
  ProtocolConnectorConnectRequest,
  ProtocolConnectorDetail,
  ProtocolConnectorDisconnectRequest,
  ProtocolConnectorListResponse,
  ProtocolConnectorReconnectRequest,
  ProtocolConnectorSummary,
  ProtocolCustomConnectorRegisterRequest,
  ProtocolSendChat,
  ProtocolSession,
  ProxyTestRequest,
  ProxyTestResult,
  SyncCursor,
  SyncResult,
} from '@muse/shared'
import {
  PeerAccountOverview as PeerAccountOverviewSchema,
  PeerInvite as PeerInviteSchema,
} from '@muse/shared'
import type { Hub } from '../../core/events.js'
import { MediaDiskCache } from './media-cache.js'
import type { UploadStore } from '../../core/uploads.js'
import type { Store } from '../../db/store.js'
import type { Vault } from '../../vault/index.js'
import { BridgeError, BridgePool, type BridgeTransport } from './bridge.js'
import { BrowserLoginManager } from './browser.js'
import { normalizeMuseCookies } from './cookies.js'
import {
  accountProxyVaultKey,
  normalizeProxyUrl,
  ProxyPreferences,
  sanitizeProxyDisplay,
} from './proxy.js'

const now = () => new Date().toISOString()

function sha256(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

export function museCookieVaultKey(accountId: string) {
  return 'muse-cookie-' + accountId
}

interface ProtocolAccountRow {
  accountId: string
  nodeId: string
  cookieSource: 'none' | 'manual' | 'browser'
  vmId: string | null
  remoteIdentity: string | null
  capturedAt: string | null
  verifiedAt: string | null
  cookieExpiresAt: string | null
  autoRefresh: number
  proxyMode: AccountProxyMode
  proxyDisplay: string
  credentialVersion: number
  updatedAt: string
}

interface ProtocolAttemptRow {
  idempotencyKey: string
  taskId: string
  accountId: string
  generation: number
  sessionId: string | null
  baselineSeq: number | null
  instructionDigest: string
  state: string
  remoteMessageId: string | null
  credentialVersion: number
  createdAt: string
  updatedAt: string
}

interface BridgeHistoryEvent {
  seq: number
  eventName: string
  role: string
  messageId: string | null
  replyToMessageId: string | null
  status: string | null
  text: string
  isCommentary: boolean
  isProactivePush: boolean
  isFinalReply: boolean
  files: Array<{ name: string; path: string }>
  uploads?: unknown[]
  hasUploads?: boolean
}

interface BridgeApprovalItem {
  id: string
  sessionId: string | null
  title: string
  action: string
  summary: string
  expiresAtMs: number | null
  revision: number | null
  url: string
}

type History = Required<ProtocolChatHistory>
type Sessions = Pick<ProtocolChatBootstrap, 'sessions' | 'activeSessionId' | 'cached' | 'stale' | 'syncedAt'>
type Snapshot = { eventsJson: string; maxSeq: number; updatedAt: string }

const stale = (at: string) => Date.now() - Date.parse(at) > 2000
const pageSize = (limit: number) => Math.max(1, Math.min(100, Math.trunc(limit)))

function singleFlight<T>(map: Map<string, Promise<T>>, key: string, run: () => Promise<T>) {
  const running = map.get(key)
  if (running) return running
  const promise = run().finally(() => map.delete(key))
  map.set(key, promise)
  return promise
}

/* ---------------------------------------------------------------------------- *
 * Phase H: Native Muse Network (`peers.*`) normalization helpers
 * ---------------------------------------------------------------------------- */

type UnknownRecord = Record<string, unknown>

function asRecord(value: unknown): UnknownRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as UnknownRecord)
    : {}
}

function asText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function asIsoOrNull(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null
  const time = Date.parse(value)
  return Number.isNaN(time) ? null : new Date(time).toISOString()
}

function firstTextFrom(sources: UnknownRecord[], keys: string[]): string | undefined {
  for (const source of sources) {
    for (const key of keys) {
      const value = asText(source[key])
      if (value) return value
    }
  }
  return undefined
}

function normalizePeerSummary(raw: unknown): PeerSummary | undefined {
  const row = asRecord(raw)
  const nested = asRecord(row.peer)
  const sources = [row, nested]
  const museId = firstTextFrom(sources, ['museId', 'muse_id', 'peerMuseId', 'peer_muse_id', 'id'])
  if (!museId) return undefined
  const displayName =
    firstTextFrom(sources, ['displayName', 'display_name', 'name', 'peerName', 'peer_name', 'handle']) ??
    museId
  const connectionId = firstTextFrom(sources, ['connectionId', 'connection_id'])
  const state = firstTextFrom(sources, ['state', 'status', 'connectionState', 'connection_state'])
  const updatedAt = firstTextFrom(sources, ['updatedAt', 'updated_at'])
  return {
    museId,
    displayName,
    ...(connectionId ? { connectionId } : {}),
    ...(state ? { state } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    raw,
  }
}

function normalizePeerInvite(raw: unknown): PeerInvite | undefined {
  const row = asRecord(raw)
  const nested = asRecord(row.invite)
  const sources = [row, nested]
  const inviteId = firstTextFrom(sources, ['inviteId', 'invite_id', 'id'])
  if (!inviteId) return undefined
  const link =
    firstTextFrom(sources, [
      'link',
      'inviteLink',
      'invite_link',
      'url',
      'inviteUrl',
      'invite_url',
      'shareLink',
      'share_link',
    ]) ?? null
  const status = firstTextFrom(sources, ['status', 'state'])
  const targetName = firstTextFrom(sources, [
    'targetName',
    'target_name',
    'targetDisplayName',
    'target_display_name',
  ])
  const createdAt = firstTextFrom(sources, ['createdAt', 'created_at'])
  const expiresAt = firstTextFrom(sources, ['expiresAt', 'expires_at'])
  return {
    inviteId,
    link,
    ...(status ? { status } : {}),
    ...(targetName ? { targetName } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    raw,
  }
}

function normalizePeerInbox(raw: unknown): PeerInboxItem | undefined {
  const row = asRecord(raw)
  const nested = asRecord(row.delivery)
  const sources = [row, nested]
  const deliveryId = firstTextFrom(sources, ['deliveryId', 'delivery_id', 'id'])
  if (!deliveryId) return undefined
  const fromMuseId = firstTextFrom(sources, [
    'fromMuseId',
    'from_muse_id',
    'senderMuseId',
    'sender_muse_id',
    'peerMuseId',
    'peer_muse_id',
  ])
  const fromName = firstTextFrom(sources, [
    'fromName',
    'from_name',
    'senderName',
    'sender_name',
    'peerName',
    'peer_name',
    'displayName',
    'display_name',
  ])
  const inviteId = firstTextFrom(sources, ['inviteId', 'invite_id'])
  const message = firstTextFrom(sources, ['message', 'text', 'note', 'preview', 'body', 'summary'])
  const createdAt = firstTextFrom(sources, ['createdAt', 'created_at', 'receivedAt', 'received_at'])
  return {
    deliveryId,
    ...(fromMuseId ? { fromMuseId } : {}),
    ...(fromName ? { fromName } : {}),
    ...(inviteId ? { inviteId } : {}),
    ...(message ? { message } : {}),
    ...(createdAt ? { createdAt } : {}),
    raw,
  }
}

function normalizePeerRequest(raw: unknown): PeerRequestItem | undefined {
  const row = asRecord(raw)
  const nested = asRecord(row.request)
  const sources = [row, nested]
  const relationshipGenerationId = firstTextFrom(sources, [
    'relationshipGenerationId',
    'relationship_generation_id',
    'generationId',
    'generation_id',
    'id',
  ])
  if (!relationshipGenerationId) return undefined
  const peerMuseId = firstTextFrom(sources, [
    'peerMuseId',
    'peer_muse_id',
    'museId',
    'muse_id',
    'fromMuseId',
    'from_muse_id',
  ])
  const peerName = firstTextFrom(sources, [
    'peerName',
    'peer_name',
    'displayName',
    'display_name',
    'fromName',
    'from_name',
  ])
  const status = firstTextFrom(sources, ['status', 'state'])
  const sasCode = firstTextFrom(sources, [
    'sasCode',
    'sas_code',
    'sas',
    'verificationCode',
    'verification_code',
  ])
  const createdAt = firstTextFrom(sources, ['createdAt', 'created_at', 'requestedAt', 'requested_at'])
  return {
    relationshipGenerationId,
    ...(peerMuseId ? { peerMuseId } : {}),
    ...(peerName ? { peerName } : {}),
    ...(status ? { status } : {}),
    sasCode: sasCode ?? null,
    ...(createdAt ? { createdAt } : {}),
    raw,
  }
}

function normalizePeerActivity(raw: unknown): PeerActivityItem | undefined {
  const row = asRecord(raw)
  const nested = asRecord(row.activity)
  const sources = [row, nested]
  const activityId = firstTextFrom(sources, ['activityId', 'activity_id', 'id'])
  if (!activityId) return undefined
  const peerMuseId = firstTextFrom(sources, ['peerMuseId', 'peer_muse_id', 'museId', 'muse_id'])
  const peerName = firstTextFrom(sources, ['peerName', 'peer_name', 'displayName', 'display_name'])
  const summary = firstTextFrom(sources, ['summary', 'message', 'description', 'text', 'title', 'label'])
  const kind = firstTextFrom(sources, ['kind', 'type', 'activityType', 'activity_type'])
  const createdAt = firstTextFrom(sources, ['createdAt', 'created_at', 'timestamp', 'at'])
  return {
    activityId,
    ...(peerMuseId ? { peerMuseId } : {}),
    ...(peerName ? { peerName } : {}),
    ...(summary ? { summary } : {}),
    ...(kind ? { kind } : {}),
    ...(createdAt ? { createdAt } : {}),
    raw,
  }
}

function normalizePeerOverview(accountId: string, raw: unknown) {
  const data = asRecord(raw)
  const statusRaw = asRecord(data.status)
  const peers = (Array.isArray(data.peers) ? data.peers : [])
    .map(normalizePeerSummary)
    .filter((item): item is PeerSummary => Boolean(item))
  const invites = (Array.isArray(data.invites) ? data.invites : [])
    .map(normalizePeerInvite)
    .filter((item): item is PeerInvite => Boolean(item))
  const inbox = (Array.isArray(data.inbox) ? data.inbox : [])
    .map(normalizePeerInbox)
    .filter((item): item is PeerInboxItem => Boolean(item))
  const requests = (Array.isArray(data.requests) ? data.requests : [])
    .map(normalizePeerRequest)
    .filter((item): item is PeerRequestItem => Boolean(item))
  const activity = (Array.isArray(data.activity) ? data.activity : [])
    .map(normalizePeerActivity)
    .filter((item): item is PeerActivityItem => Boolean(item))
  const countOf = (key: string, fallback: number) => {
    const value = statusRaw[key]
    return typeof value === 'number' && Number.isFinite(value) && value >= 0
      ? Math.trunc(value)
      : fallback
  }
  return PeerAccountOverviewSchema.parse({
    status: {
      accountId,
      museId: asText(statusRaw.museId) ?? null,
      supported: typeof statusRaw.supported === 'boolean' ? statusRaw.supported : true,
      availability: asText(statusRaw.availability) ?? 'unavailable',
      features: Array.isArray(statusRaw.features) ? statusRaw.features.map((f) => String(f)) : [],
      peerCount: countOf('peerCount', peers.length),
      inboxCount: countOf('inboxCount', inbox.length),
      requestCount: countOf('requestCount', requests.length),
      syncedAt: asIsoOrNull(statusRaw.syncedAt) ?? asIsoOrNull(statusRaw.synced_at),
    },
    peers,
    invites,
    inbox,
    requests,
    activity,
  })
}

export class RealProtocolDriver implements MuseDriver {
  readonly bridge: BridgeTransport
  readonly browser: BrowserLoginManager
  private readonly uploads?: UploadStore
  private polls = new Map<
    string,
    { attempt: string; approvalsAt?: number; stepAt?: number; stepId?: string }
  >()
  private readonly disk: MediaDiskCache
  private readonly hub?: Hub
  private readonly sessionReads = new Map<string, Promise<Sessions>>()
  private readonly historyReads = new Map<string, Promise<History>>()
  private readonly connectorReads = new Map<string, Promise<ProtocolConnectorListResponse>>()
  private mediaCache = new Map<string, { buffer: Buffer; mime: string; at: number }>()

  constructor(
    readonly vault: Vault,
    readonly db: Store,
    readonly proxyPrefs: ProxyPreferences,
    dir: string,
    opts?: {
      bridge?: BridgeTransport
      browser?: BrowserLoginManager
      uploads?: UploadStore
      hub?: Hub
      mediaCacheBytes?: number
    },
  ) {
    this.bridge = opts?.bridge ?? new BridgePool()
    this.browser = opts?.browser ?? new BrowserLoginManager(dir)
    this.uploads = opts?.uploads
    this.hub = opts?.hub
    this.disk = new MediaDiskCache(dir, opts?.mediaCacheBytes)
    this.db.db.exec(`
      CREATE TABLE IF NOT EXISTS protocol_sessions_cache(
        accountId TEXT PRIMARY KEY, sessionsJson TEXT NOT NULL, updatedAt TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS protocol_chat_cache(
        accountId TEXT NOT NULL, sessionId TEXT NOT NULL, eventsJson TEXT NOT NULL,
        maxSeq INTEGER NOT NULL DEFAULT 0, updatedAt TEXT NOT NULL, PRIMARY KEY(accountId, sessionId)
      );
      CREATE TABLE IF NOT EXISTS protocol_connectors_cache(
        accountId TEXT PRIMARY KEY, connectorsJson TEXT NOT NULL, updatedAt TEXT NOT NULL
      );
    `)
  }

  capabilities() {
    return {
      liveEvents: false,
      threadedEvents: true,
      historyReconciliation: true,
      dedicatedConversations: true,
      remoteTaskIds: false,
      idempotentDispatch: false,
      approvalVisibility: true,
      cancellation: true,
    }
  }

  private getOrCreateRow(accountId: string): ProtocolAccountRow {
    const existing = this.db.one<ProtocolAccountRow>(
      'SELECT * FROM protocol_accounts WHERE accountId=?',
      accountId,
    )
    if (existing) return existing
    const row: ProtocolAccountRow = {
      accountId,
      nodeId: randomBytes(8).toString('hex'),
      cookieSource: 'none',
      vmId: null,
      remoteIdentity: null,
      capturedAt: null,
      verifiedAt: null,
      cookieExpiresAt: null,
      autoRefresh: 0,
      proxyMode: 'inherit',
      proxyDisplay: '',
      credentialVersion: 0,
      updatedAt: now(),
    }
    this.db.run(
      `INSERT OR IGNORE INTO protocol_accounts(
        accountId,nodeId,cookieSource,vmId,remoteIdentity,capturedAt,verifiedAt,
        cookieExpiresAt,autoRefresh,proxyMode,proxyDisplay,credentialVersion,updatedAt
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      row.accountId,
      row.nodeId,
      row.cookieSource,
      row.vmId,
      row.remoteIdentity,
      row.capturedAt,
      row.verifiedAt,
      row.cookieExpiresAt,
      row.autoRefresh,
      row.proxyMode,
      row.proxyDisplay,
      row.credentialVersion,
      row.updatedAt,
    )
    return this.db.one<ProtocolAccountRow>(
      'SELECT * FROM protocol_accounts WHERE accountId=?',
      accountId,
    )!
  }

  async hasAuthorizedSession(accountId: string): Promise<boolean> {
    return Boolean(await this.vault.get(museCookieVaultKey(accountId)))
  }

  private async getCredentials(accountId: string): Promise<{
    cookies: string
    proxyUrl: string
    row: ProtocolAccountRow
  }> {
    const row = this.getOrCreateRow(accountId)
    const cookies = await this.vault.get(museCookieVaultKey(accountId))
    if (!cookies) throw new BridgeError('AUTH_EXPIRED', '该账号尚未导入或登录 Muse 凭据')
    const resolved = await this.proxyPrefs.resolveEffective(row.proxyMode, accountId)
    return { cookies, proxyUrl: resolved.proxyUrl, row }
  }

  async getAccountInfo(accountId: string): Promise<ProtocolAccountInfo> {
    const row = this.getOrCreateRow(accountId)
    const hasCookie = await this.hasAuthorizedSession(accountId)
    let effective = { mode: this.proxyPrefs.value.mode, display: '本地直连' }
    try {
      const r = await this.proxyPrefs.resolveEffective(row.proxyMode, accountId)
      effective = { mode: r.mode, display: r.display }
    } catch {
      effective = {
        mode: row.proxyMode === 'inherit' ? this.proxyPrefs.value.mode : row.proxyMode,
        display: '代理未配置完整',
      }
    }
    const login = this.browser.getState(accountId)
    const caps = this.browser.getCapabilities()
    return {
      accountId,
      hasCookie,
      cookieSource: hasCookie ? row.cookieSource : 'none',
      hasProfile: this.browser.hasProfile(accountId),
      autoRefresh: Boolean(row.autoRefresh),
      nodeId: row.nodeId,
      vmId: row.vmId,
      remoteIdentity: row.remoteIdentity,
      capturedAt: row.capturedAt,
      verifiedAt: row.verifiedAt,
      cookieExpiresAt: row.cookieExpiresAt,
      proxyMode: row.proxyMode,
      proxyDisplay: row.proxyDisplay,
      effectiveProxyMode: effective.mode,
      effectiveProxyDisplay: effective.display,
      loginStatus: login.status,
      loginMessage: login.message,
      browserLoginAvailable: caps.interactiveLogin,
      browserLoginReason: caps.reason,
      availableBrowsers: caps.candidates.map((c) => c.kind),
    }
  }

  async updateAccountProxy(accountId: string, update: AccountProxyUpdate): Promise<ProtocolAccountInfo> {
    const row = this.getOrCreateRow(accountId)
    let display = ''
    if (update.mode === 'inherit' || update.mode === 'direct') {
      await this.vault.delete(accountProxyVaultKey(accountId))
    } else if (update.proxyUrl?.trim()) {
      const normalized = normalizeProxyUrl(update.proxyUrl, update.username, update.password)
      await this.vault.set(accountProxyVaultKey(accountId), normalized.fullUrl)
      display = normalized.display
    } else if (update.mode === 'static' && !(await this.vault.get(accountProxyVaultKey(accountId)))) {
      // Allow inheriting global static proxy if global static exists
      const eff = await this.proxyPrefs.resolveEffective('static', accountId)
      display = eff.display
    } else {
      const existing = await this.vault.get(accountProxyVaultKey(accountId))
      display = existing ? sanitizeProxyDisplay(existing) : ''
    }

    await this.db.write(() => {
      this.db.run(
        'UPDATE protocol_accounts SET proxyMode=?, proxyDisplay=?, updatedAt=? WHERE accountId=?',
        update.mode,
        display,
        now(),
        accountId,
      )
    }, true)
    await this.bridge.closeAccount(accountId)
    return this.getAccountInfo(accountId)
  }

  async importCookie(
    accountId: string,
    input: ImportMuseCookie,
    source: 'manual' | 'browser' = 'manual',
    expiresAtOverride?: string | null,
  ): Promise<ProtocolAccountInfo> {
    const normalized = normalizeMuseCookies(input.cookie)
    const row = this.getOrCreateRow(accountId)

    // Determine proxy to verify with (without mutating persisted proxy until verified)
    let targetProxyMode = row.proxyMode
    let targetProxyDisplay = row.proxyDisplay
    let targetProxyFullUrl: string | undefined
    if (input.proxy) {
      targetProxyMode = input.proxy.mode
      if (input.proxy.mode === 'static' || input.proxy.mode === 'clash') {
        if (input.proxy.proxyUrl?.trim()) {
          const n = normalizeProxyUrl(
            input.proxy.proxyUrl,
            input.proxy.username,
            input.proxy.password,
          )
          targetProxyFullUrl = n.fullUrl
          targetProxyDisplay = n.display
        }
      } else {
        targetProxyDisplay = ''
      }
    }

    const effectiveProxyUrl =
      targetProxyFullUrl !== undefined
        ? targetProxyFullUrl
        : (await this.proxyPrefs.resolveEffective(targetProxyMode, accountId)).proxyUrl

    // Verify credentials against real Meta Muse Gateway BEFORE overwriting Vault!
    const verified = await this.bridge.call<{
      ok: boolean
      vmId?: string | null
      remoteIdentity?: string | null
    }>(
      effectiveProxyUrl,
      'account.verify',
      { accountId, cookies: normalized.header, vmId: row.vmId ?? undefined, discoverIdentity: true },
      35_000,
    )

    if (!verified?.ok) {
      throw new BridgeError('AUTH_EXPIRED', 'Muse 凭据校验未通过')
    }

    // Persist new proxy override if provided
    if (input.proxy) {
      if (input.proxy.mode === 'inherit' || input.proxy.mode === 'direct') {
        await this.vault.delete(accountProxyVaultKey(accountId))
      } else if (targetProxyFullUrl) {
        await this.vault.set(accountProxyVaultKey(accountId), targetProxyFullUrl)
      }
    }

    await this.vault.set(museCookieVaultKey(accountId), normalized.header)
    await this.bridge.closeAccount(accountId)

    const ts = now()
    await this.db.write(() => {
      this.db.run(
        `UPDATE protocol_accounts
         SET cookieSource=?, vmId=?, remoteIdentity=?, capturedAt=?, verifiedAt=?,
             cookieExpiresAt=?, autoRefresh=?, proxyMode=?, proxyDisplay=?,
             credentialVersion=credentialVersion+1, updatedAt=?
         WHERE accountId=?`,
        source,
        verified.vmId ?? row.vmId,
        verified.remoteIdentity ?? row.remoteIdentity,
        ts,
        ts,
        expiresAtOverride ?? normalized.expiresAt,
        input.autoRefresh !== undefined ? (input.autoRefresh ? 1 : 0) : row.autoRefresh,
        targetProxyMode,
        targetProxyDisplay,
        ts,
        accountId,
      )
    }, true)

    await this.clearCaches(accountId)
    return this.getAccountInfo(accountId)
  }

  async testProxy(req: ProxyTestRequest): Promise<ProxyTestResult> {
    let mode = req.mode ?? this.proxyPrefs.value.mode
    let proxyUrl = ''
    let proxyDisplay = '本地直连'

    let vmId: string | undefined
    if (req.accountId) {
      const row = this.getOrCreateRow(req.accountId)
      vmId = row.vmId ?? undefined
      const eff = await this.proxyPrefs.resolveEffective(row.proxyMode, req.accountId)
      mode = eff.mode
      proxyUrl = eff.proxyUrl
      proxyDisplay = eff.display
    } else if (mode === 'direct') {
      proxyUrl = ''
      proxyDisplay = '本地直连'
    } else if (req.proxyUrl?.trim()) {
      const n = normalizeProxyUrl(req.proxyUrl, req.username, req.password)
      proxyUrl = n.fullUrl
      proxyDisplay = `${mode === 'clash' ? 'Clash' : '静态代理'} (${n.display})`
    } else {
      const eff = await this.proxyPrefs.resolveEffective(mode)
      mode = eff.mode
      proxyUrl = eff.proxyUrl
      proxyDisplay = eff.display
    }

    const started = Date.now()
    try {
      const res = await this.bridge.call<{
        ok: boolean
        museReachable: boolean
        latencyMs: number
        exitIp?: string | null
      }>(proxyUrl, 'proxy.test', { vmId }, 20_000)
      return {
        ok: Boolean(res.ok),
        mode,
        proxyDisplay,
        latencyMs: res.latencyMs ?? Date.now() - started,
        museReachable: Boolean(res.museReachable),
        ...(res.exitIp ? { exitIp: res.exitIp } : {}),
      }
    } catch (err) {
      return {
        ok: false,
        mode,
        proxyDisplay,
        latencyMs: Date.now() - started,
        museReachable: false,
        error: err instanceof Error ? err.message : '代理连通性测试失败',
      }
    }
  }

  async connect(accountId: string): Promise<void> {
    const { cookies, proxyUrl, row } = await this.getCredentials(accountId)
    const verified = await this.bridge.call<{
      ok: boolean
      vmId?: string | null
      remoteIdentity?: string | null
    }>(proxyUrl, 'account.verify', { accountId, cookies, vmId: row.vmId ?? undefined }, 35_000)
    if (!verified?.ok) throw new BridgeError('AUTH_EXPIRED', 'Muse 网关健康检查失败')
    await this.db.write(() => {
      this.db.run(
        'UPDATE protocol_accounts SET vmId=COALESCE(?,vmId), remoteIdentity=COALESCE(?,remoteIdentity), verifiedAt=?, updatedAt=? WHERE accountId=?',
        verified.vmId ?? null,
        verified.remoteIdentity ?? null,
        now(),
        now(),
        accountId,
      )
    }, true)
  }

  async disconnect(accountId: string): Promise<void> {
    this.polls.delete(accountId)
    await this.bridge.closeAccount(accountId)
  }

  async getIdentity(accountId: string): Promise<{ accountId: string; name: string }> {
    const row = this.getOrCreateRow(accountId)
    return { accountId, name: row.remoteIdentity || accountId }
  }

  async dispatch(request: DispatchRequest): Promise<DispatchReceipt> {
    const existing = this.db.one<ProtocolAttemptRow>(
      'SELECT * FROM protocol_attempts WHERE idempotencyKey=?',
      request.idempotencyKey,
    )
    if (existing) {
      if (existing.state === 'accepted' && existing.sessionId) {
        return {
          remoteTaskId: existing.remoteMessageId,
          conversationId: existing.sessionId,
          acceptedAt: existing.updatedAt,
        }
      }
      if (existing.state === 'send_armed') {
        throw new Error('该投递尝试已触发发送，禁止自动重发，请等待对账或人工核查')
      }
    }

    // An already armed attempt above is never safe to retry. Only preparation
    // of a new send can prove that no instruction was transmitted.
    const prepared = await this.prepareDispatch(request).catch((error: unknown) => {
      const code = error instanceof BridgeError ? error.code : 'PREPARATION_FAILED'
      const message = error instanceof Error ? error.message : '投递准备失败'
      throw new BridgeError(code, message, code !== 'DELIVERY_UNCONFIRMED')
    })
    return this.sendOnce(request, prepared).catch((error: unknown) => {
      // A transport cannot declare a send safe to repeat once chat.send was invoked.
      if (error instanceof BridgeError && error.preSend) throw new BridgeError(error.code, error.message)
      throw error
    })
  }

  private chatAttachments(ids?: string[]) {
    if (!ids?.length) return { params: {}, timeoutMs: 25_000 }
    if (!this.uploads) throw new BridgeError('UPLOAD_UNAVAILABLE', '附件存储未配置', true)
    const attachments = this.uploads
      .resolveMany(ids)
      .map(({ localPath, filename, mimeType, kind, size }) => ({ localPath, filename, mimeType, kind, size }))
    const bytes = attachments.reduce((total, item) => total + item.size, 0)
    const timeoutMs = Math.min(180_000, 30_000 + Math.ceil(bytes / (512 * 1024)) * 4000)
    return { params: { attachments }, timeoutMs }
  }

  private async prepareDispatch(request: DispatchRequest) {
    const upload = this.chatAttachments(request.attachments?.map((a) => a.id))
    const { cookies, proxyUrl, row } = await this.getCredentials(request.accountId)
    const digest = sha256(request.instruction)
    const generation =
      (this.db.one<{ g: number }>(
        'SELECT COALESCE(MAX(generation),0) g FROM protocol_attempts WHERE taskId=?',
        request.taskId,
      )?.g ?? 0) + 1

    // 1. Create dedicated isolated side-chat session & persist sessionId immediately
    const created = await this.bridge.call<{ sessionId: string }>(
      proxyUrl,
      'session.start',
      {
        accountId: request.accountId,
        cookies,
        vmId: row.vmId ?? undefined,
        title: `Muse Fleet · ${request.taskId.slice(0, 8)}`,
      },
      25_000,
    )
    const sessionId = created.sessionId
    if (!sessionId) throw new BridgeError('BRIDGE_ERROR', '创建 Muse 专用旁聊失败')

    const ts1 = now()
    await this.db.write(() => {
      this.db.run(
        `INSERT INTO protocol_attempts(
          idempotencyKey,taskId,accountId,generation,sessionId,baselineSeq,
          instructionDigest,state,remoteMessageId,credentialVersion,createdAt,updatedAt
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(idempotencyKey) DO UPDATE SET
          sessionId=excluded.sessionId, state='prepared', updatedAt=excluded.updatedAt`,
        request.idempotencyKey,
        request.taskId,
        request.accountId,
        generation,
        sessionId,
        null,
        digest,
        'prepared',
        null,
        row.credentialVersion,
        ts1,
        ts1,
      )
    }, true)

    // 2. Capture baselineSeq before sending; abort safely if history read fails
    const baseHist = await this.bridge.call<{ maxSeq: number }>(
      proxyUrl,
      'chat.history',
      { accountId: request.accountId, cookies, vmId: row.vmId ?? undefined, sessionId, limit: 1 },
      20_000,
    )
    const baselineSeq = Number(baseHist.maxSeq ?? 0)

    // 3. Persist send_armed BEFORE single-shot chat.send!
    await this.db.write(() => {
      this.db.run(
        "UPDATE protocol_attempts SET baselineSeq=?, state='send_armed', updatedAt=? WHERE idempotencyKey=?",
        baselineSeq,
        now(),
        request.idempotencyKey,
      )
    }, true)

    return { cookies, proxyUrl, sessionId, baselineSeq, row, upload }
  }

  private async sendOnce(
    request: DispatchRequest,
    prepared: Awaited<ReturnType<RealProtocolDriver['prepareDispatch']>>,
  ): Promise<DispatchReceipt> {
    const { cookies, proxyUrl, sessionId, baselineSeq, row, upload } = prepared
    // 4. Strictly single-shot chat.send (ZERO automatic retry)
    await this.bridge.call<{ sent: boolean }>(
      proxyUrl,
      'chat.send',
      {
        accountId: request.accountId,
        cookies,
        vmId: row.vmId ?? undefined,
        sessionId,
        text: request.instruction,
        nodeId: row.nodeId,
        ...upload.params,
      },
      upload.timeoutMs,
    )

    // 5. Verify delivery evidence in dedicated side-chat history
    for (let attempt = 0; attempt < 3; attempt++) {
      const hist = await this.bridge.call<{ events: BridgeHistoryEvent[]; maxSeq: number }>(
        proxyUrl,
        'chat.history',
        { accountId: request.accountId, cookies, vmId: row.vmId ?? undefined, sessionId, limit: 15 },
        15_000,
      )
      const userEcho = this.findMatchingUserEcho(
        hist.events,
        baselineSeq,
        request.instruction,
        !!request.attachments?.length,
      )
      if (userEcho) {
        const acceptedAt = now()
        await this.db.write(() => {
          this.db.run(
            "UPDATE protocol_attempts SET state='accepted', remoteMessageId=?, updatedAt=? WHERE idempotencyKey=?",
            userEcho.messageId,
            acceptedAt,
            request.idempotencyKey,
          )
        }, true)
        return {
          remoteTaskId: null,
          conversationId: sessionId,
          acceptedAt,
        }
      }
      if (attempt < 2) await wait(650)
    }

    // No confirmed echo yet -> throw so Dispatcher marks task delivery_uncertain and reconciles later
    throw new BridgeError('DELIVERY_UNCONFIRMED', '指令已发出但尚未在历史中确认回执，进入待核查')
  }

  private findMatchingUserEcho(
    events: BridgeHistoryEvent[],
    baselineSeq: number,
    instruction: string,
    sentAttachments: boolean,
  ): BridgeHistoryEvent | undefined {
    const trimmed = instruction.trim()
    return events.find((e) => {
      if (!(e.seq > baselineSeq) || (e.eventName !== 'message.user' && e.role !== 'user')) return false
      if (trimmed && e.text?.trim() === trimmed) return true
      return (sentAttachments || !trimmed) && Boolean(e.files?.length || e.uploads?.length || e.hasUploads)
    })
  }

  async *subscribe(_accountId: string, signal: AbortSignal): AsyncIterable<MuseEvent> {
    // Phase 4B uses authoritative chat.history polling via Fleet reconcile loop;
    // keep generator cleanly alive until aborted.
    await new Promise<void>((resolve) => {
      if (signal.aborted) return resolve()
      signal.addEventListener('abort', () => resolve(), { once: true })
    })
  }

  async reconcile(accountId: string, cursor?: SyncCursor): Promise<SyncResult> {
    // Find latest active / delivery_uncertain attempt for this account
    const active = this.db.one<
      ProtocolAttemptRow & { taskExecution: string; instruction: string; batchId: string }
    >(
      `SELECT p.*, t.execution AS taskExecution, t.instruction AS instruction, t.batchId
       FROM protocol_attempts p
       JOIN tasks t ON t.id = p.taskId
       WHERE p.accountId = ?
         AND t.execution IN ('dispatching', 'delivery_uncertain', 'running', 'waiting_approval')
       ORDER BY p.generation DESC, p.rowid DESC
       LIMIT 1`,
      accountId,
    )

    if (!active || !active.sessionId) {
      this.polls.delete(accountId)
      const { cookies, proxyUrl, row } = await this.getCredentials(accountId)
      // Still probe VM health so stale accounts reconcile cleanly
      await this.bridge.call(
        proxyUrl,
        'vm.health',
        { accountId, cookies, vmId: row.vmId ?? undefined },
        15_000,
      )
      return {
        events: [],
        cursor: cursor ?? { conversationId: 'main', position: 0 },
        receipts: {},
        confirmedAbsent: [],
      }
    }

    const sessionId = active.sessionId
    let poll = this.polls.get(accountId)
    if (!poll || poll.attempt !== active.idempotencyKey) {
      poll = { attempt: active.idempotencyKey }
      this.polls.set(accountId, poll)
    }
    const baselineSeq = active.baselineSeq ?? 0
    const [hist] = await Promise.all([
      this.getChatHistory(accountId, sessionId, 50),
      // Seed the session list for a newly dispatched side chat, without making
      // delivery reconciliation depend on this optional read.
      this.cachedSessions(accountId)?.sessions.some((s) => s.sessionId === sessionId)
        ? undefined
        : this.listSessions(accountId).catch(() => undefined),
    ])

    const receipts: Record<string, DispatchReceipt> = {}
    const outEvents: DurableEvent[] = []

    // 1. Positive delivery evidence for send_armed attempts
    if (active.state === 'send_armed') {
      const sentAttachments = this.uploads && this.db.one(
        'SELECT 1 FROM batch_attachments WHERE batchId=? LIMIT 1',
        active.batchId,
      )
      const userEcho = this.findMatchingUserEcho(hist.events, baselineSeq, active.instruction, !!sentAttachments)
      if (userEcho) {
        const acceptedAt = now()
        receipts[active.idempotencyKey] = {
          remoteTaskId: null,
          conversationId: sessionId,
          acceptedAt,
        }
        await this.db.write(() => {
          this.db.run(
            "UPDATE protocol_attempts SET state='accepted', remoteMessageId=?, updatedAt=? WHERE idempotencyKey=?",
            userEcho.messageId,
            acceptedAt,
            active.idempotencyKey,
          )
        }, true)
      }
    }

    // 2. Translate assistant progress & final reply (excluding commentary & proactive pushes)
    const afterBaseline = hist.events.filter((e) => e.seq > baselineSeq && !e.isProactivePush)
    let latestStepText = ''
    let latestStepSeq = 0
    let finalReply: BridgeHistoryEvent | undefined

    for (const ev of afterBaseline) {
      if (ev.isFinalReply && ev.text) {
        finalReply = ev
      } else if (ev.isCommentary && ev.text) {
        latestStepText = ev.text.slice(0, 120)
        latestStepSeq = ev.seq
      } else if (ev.eventName === 'message.assistant' && ev.text && !ev.isFinalReply) {
        latestStepText = `正在生成回复：${ev.text.slice(-100)}`
        latestStepSeq = ev.seq
      }
    }

    // Resolve approvals before completion, since the journal ignores later task events.
    const taskId = active.taskId
    const shouldPoll =
      active.taskExecution === 'waiting_approval' ||
      poll.approvalsAt === undefined ||
      Date.now() - poll.approvalsAt >= 15_000
    let remote: Approval[] | undefined
    if (finalReply) {
      remote = []
    } else if (shouldPoll) {
      poll.approvalsAt = Date.now()
      try {
        remote = await this.listApprovals(accountId, taskId, sessionId)
      } catch (error) {
        // A failed read is not evidence that a pending approval disappeared.
        if (error instanceof BridgeError && error.code === 'AUTH_EXPIRED') throw error
      }
    }

    if (remote) {
      const pending = this.db.all<Approval>(
        "SELECT * FROM approvals WHERE accountId=? AND taskId=? AND status='pending'",
        accountId,
        taskId,
      )
      const localIds = new Set(pending.map((a) => a.id))
      const remoteIds = new Set(remote.map((a) => a.id))
      const changes: Approval[] = [
        ...pending.filter((a) => !remoteIds.has(a.id)).map((a) => ({ ...a, status: 'approved' as const })),
        ...remote.filter((a) => !localIds.has(a.id)),
      ]
      for (const approval of changes) {
        outEvents.push({
          id: 'pr_ap_' + sha256(`${accountId}:${approval.id}:${approval.status}`),
          accountId,
          taskId,
          at: now(),
          kind: 'approval',
          approval,
        })
      }
    }

    if (finalReply) {
      this.polls.delete(accountId)
      outEvents.push({
        id: 'pr_done_' + sha256(`${accountId}:${sessionId}:${finalReply.seq}:${finalReply.messageId ?? ''}`),
        accountId,
        taskId,
        at: now(),
        kind: 'execution',
        execution: 'completed',
        step: '已完成任务',
        result: finalReply.text,
      })
    } else if (latestStepText && !outEvents.length && active.taskExecution !== 'waiting_approval') {
      const id = 'pr_step_' + sha256(`${accountId}:${sessionId}:${latestStepSeq}:${latestStepText}`)
      if (id !== poll.stepId && (poll.stepAt === undefined || Date.now() - poll.stepAt >= 10_000)) {
        poll.stepAt = Date.now()
        poll.stepId = id
        outEvents.push({ id, accountId, taskId, at: now(), kind: 'step', step: latestStepText })
      }
    }

    const nextPosition = Math.max(cursor?.conversationId === sessionId ? cursor.position : 0, hist.maxSeq)
    return {
      events: outEvents,
      cursor: { conversationId: sessionId, position: nextPosition },
      receipts,
      // CRITICAL INVARIANT: Real protocol NEVER returns confirmedAbsent automatically!
      confirmedAbsent: [],
    }
  }

  async getPendingApprovals(accountId: string): Promise<Approval[]> {
    const active = this.db.one<{ taskId: string; sessionId: string | null }>(
      `SELECT p.taskId, p.sessionId
       FROM protocol_attempts p
       JOIN tasks t ON t.id = p.taskId
       WHERE p.accountId = ? AND t.execution IN ('running','waiting_approval','delivery_uncertain')
       ORDER BY p.generation DESC LIMIT 1`,
      accountId,
    )
    if (!active?.sessionId) return []
    return this.listApprovals(accountId, active.taskId, active.sessionId)
  }

  private async listApprovals(
    accountId: string,
    taskId: string,
    sessionId: string,
  ): Promise<Approval[]> {
    const { cookies, proxyUrl, row } = await this.getCredentials(accountId)
    const apRes = await this.bridge.call<{ approvals: BridgeApprovalItem[] }>(
      proxyUrl,
      'approvals.list',
      { accountId, cookies, vmId: row.vmId ?? undefined },
      15_000,
    )
    return apRes.approvals
      .filter((ap) => ap.sessionId === sessionId)
      .map((ap) => ({
        id: ap.id.length <= 120 ? ap.id : 'ap_' + sha256(`${accountId}:${ap.id}`).slice(0, 32),
        accountId,
        taskId,
        action: ap.action || ap.title || 'Meta Muse 审批',
        url: 'https://muse.ai/',
        status: 'pending' as const,
        createdAt: now(),
      }))
  }

  private activeSession(accountId: string) {
    return (
      this.db.one<{ sessionId: string | null }>(
        `SELECT p.sessionId FROM protocol_attempts p JOIN tasks t ON t.id=p.taskId
       WHERE p.accountId=? AND t.execution IN ('dispatching','delivery_uncertain','running','waiting_approval')
       ORDER BY p.generation DESC, p.rowid DESC LIMIT 1`,
        accountId,
      )?.sessionId ?? null
    )
  }

  private cachedSessions(accountId: string): Sessions | undefined {
    const row = this.db.one<{ sessionsJson: string; updatedAt: string }>(
      'SELECT * FROM protocol_sessions_cache WHERE accountId=?',
      accountId,
    )
    if (!row) return
    return {
      sessions: JSON.parse(row.sessionsJson),
      activeSessionId: this.activeSession(accountId),
      cached: true,
      stale: stale(row.updatedAt),
      syncedAt: row.updatedAt,
    }
  }

  private current(row: ProtocolAccountRow) {
    return !!this.db.one(
      'SELECT 1 FROM protocol_accounts WHERE accountId=? AND nodeId=? AND credentialVersion=?',
      row.accountId,
      row.nodeId,
      row.credentialVersion,
    )
  }

  async listSessions(accountId: string, mode: 'live' | 'swr' = 'live'): Promise<Sessions> {
    const cached = mode === 'swr' && this.cachedSessions(accountId)
    if (cached) {
      if (cached.stale) void this.listSessions(accountId).catch(() => {})
      return cached
    }
    const version = this.getOrCreateRow(accountId).credentialVersion
    return singleFlight(this.sessionReads, JSON.stringify([accountId, version]), async () => {
      const { cookies, proxyUrl, row } = await this.getCredentials(accountId)
      const res = await this.bridge.call<{ sessions: ProtocolSession[] }>(
        proxyUrl,
        'sessions.list',
        { accountId, cookies, vmId: row.vmId ?? undefined },
        15_000,
      )
      const sessions = [...(res.sessions ?? [])].sort((a, b) => {
        if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1
        return b.updatedAtMs - a.updatedAtMs
      })
      const syncedAt = now()
      if (this.current(row))
        this.db.run(
          'INSERT OR REPLACE INTO protocol_sessions_cache VALUES(?,?,?)',
          accountId,
          JSON.stringify(sessions),
          syncedAt,
        )
      return {
        sessions,
        activeSessionId: this.activeSession(accountId),
        cached: false,
        stale: false,
        syncedAt,
      }
    })
  }

  private snapshot(accountId: string, sessionId: string) {
    return this.db.one<Snapshot>(
      'SELECT eventsJson, maxSeq, updatedAt FROM protocol_chat_cache WHERE accountId=? AND sessionId=?',
      accountId,
      sessionId,
    )
  }

  private cachedHistory(
    accountId: string,
    sessionId: string,
    limit: number,
    beforeSeq?: number,
  ): History | undefined {
    const row = this.snapshot(accountId, sessionId)
    if (!row) return
    const page: Pick<History, 'events' | 'hasMore'> = JSON.parse(row.eventsJson)
    const eligible = beforeSeq === undefined ? page.events : page.events.filter((e) => e.seq < beforeSeq)
    if (eligible.length < limit && page.hasMore) return
    const events = eligible.slice(-limit)
    return {
      sessionId,
      events,
      maxSeq: beforeSeq === undefined ? row.maxSeq : (events.at(-1)?.seq ?? 0),
      oldestSeq: events[0]?.seq ?? null,
      hasMore: page.hasMore || eligible.length > limit,
      cached: true,
      stale: stale(row.updatedAt),
      syncedAt: row.updatedAt,
    }
  }

  private saveHistory(accountId: string, history: History, beforeSeq?: number) {
    const { sessionId, maxSeq } = history
    const prior = this.snapshot(accountId, sessionId)
    let { events, hasMore, syncedAt } = history
    let newest = maxSeq
    let revised = false
    // Only join overlapping pages or an explicit continuation. An arbitrary
    // cursor must never replace the head or bridge a gap in remote history.
    if (beforeSeq !== undefined) {
      if (!prior) return
      const head: Pick<History, 'events' | 'hasMore'> = JSON.parse(prior.eventsJson)
      if (head.events[0]?.seq !== beforeSeq) return
      events = [...events.filter((e) => e.seq < beforeSeq), ...head.events]
      newest = prior.maxSeq
      syncedAt = prior.updatedAt
    } else if (prior) {
      if (maxSeq < prior.maxSeq) return
      const head: Pick<History, 'events' | 'hasMore'> = JSON.parse(prior.eventsJson)
      // A streaming assistant message may be finalized at the same sequence.
      revised =
        maxSeq === prior.maxSeq && JSON.stringify(head.events.at(-1)) !== JSON.stringify(events.at(-1))
      const start = head.events.findIndex((e) => e.seq === history.oldestSeq)
      if (start > 0 && hasMore) {
        events = [...head.events.slice(0, start), ...events]
        hasMore = head.hasMore
      }
    }
    const snapshot = JSON.stringify({
      events: events.slice(-200),
      hasMore: hasMore || events.length > 200,
    })
    this.db.run(
      'INSERT OR REPLACE INTO protocol_chat_cache VALUES(?,?,?,?,?)',
      accountId,
      sessionId,
      snapshot,
      newest,
      syncedAt,
    )
    if (revised || newest > (prior?.maxSeq ?? 0)) this.hub?.protocolChat(accountId, sessionId, newest)
  }

  async getChatHistory(
    accountId: string,
    sessionId?: string,
    limit = 40,
    beforeSeq?: number,
    mode: 'live' | 'swr' = 'live',
  ): Promise<History> {
    limit = pageSize(limit)
    const primary = !sessionId
      ? this.cachedSessions(accountId)?.sessions.find((s) => s.isPrimary)?.sessionId
      : undefined
    const id = sessionId || primary || ''
    const cached = mode === 'swr' && this.cachedHistory(accountId, id, limit, beforeSeq)
    if (cached) {
      if (cached.stale) void this.getChatHistory(accountId, id, limit, beforeSeq).catch(() => {})
      return cached
    }
    const version = this.getOrCreateRow(accountId).credentialVersion
    const key = JSON.stringify([accountId, version, id, limit, beforeSeq])
    return singleFlight(this.historyReads, key, async () => {
      const { cookies, proxyUrl, row } = await this.getCredentials(accountId)
      const res = await this.bridge.call<ProtocolChatHistory>(
        proxyUrl,
        'chat.history',
        {
          accountId,
          cookies,
          vmId: row.vmId ?? undefined,
          ...(id ? { sessionId: id } : {}),
          limit,
          ...(beforeSeq !== undefined ? { beforeSeq } : {}),
        },
        20_000,
      )
      const events = [...(res.events ?? [])].sort((a, b) => a.seq - b.seq)
      const oldestSeq = events[0]?.seq ?? null
      const history = {
        sessionId: res.sessionId || id,
        events,
        maxSeq: res.maxSeq ?? events.at(-1)?.seq ?? 0,
        hasMore: res.hasMore ?? (events.length >= limit && (oldestSeq ?? 0) > 1),
        oldestSeq,
        cached: false,
        stale: false,
        syncedAt: now(),
      }
      if (this.current(row)) this.saveHistory(accountId, history, beforeSeq)
      return history
    })
  }

  async getChatBootstrap(
    accountId: string,
    sessionId?: string,
    limit = 20,
  ): Promise<ProtocolChatBootstrap> {
    limit = pageSize(limit)
    const local = this.cachedSessions(accountId)
    const target =
      sessionId ||
      (local ? local.activeSessionId : this.activeSession(accountId)) ||
      local?.sessions[0]?.sessionId
    const cached = local && this.cachedHistory(accountId, target || '', limit)
    if (local && cached) {
      if (local.stale || cached.stale) {
        void this.listSessions(accountId)
          .then((next) => {
            if (
              JSON.stringify(next.sessions) !== JSON.stringify(local.sessions) ||
              next.activeSessionId !== local.activeSessionId
            ) {
              const latest = this.snapshot(accountId, cached.sessionId)
              if (latest) this.hub?.protocolChat(accountId, cached.sessionId, latest.maxSeq)
            }
          })
          .catch(() => {})
        void this.getChatHistory(accountId, target, limit).catch(() => {})
      }
      return { ...local, ...cached, stale: local.stale || cached.stale }
    }
    const row = this.getOrCreateRow(accountId)
    const [sessions, first] = await Promise.all([
      this.listSessions(accountId),
      this.getChatHistory(accountId, target, limit),
    ])
    const selected = sessionId || sessions.activeSessionId || sessions.sessions[0]?.sessionId
    // A default chat.history response can omit session_id. Bind it to the
    // concurrently discovered primary without paying another round trip.
    const primary = sessions.sessions.find((s) => s.isPrimary)
    if (!target && !first.sessionId && primary && this.current(row)) {
      const bound = { ...first, sessionId: primary.sessionId }
      this.saveHistory(accountId, bound)
      this.db.run("DELETE FROM protocol_chat_cache WHERE accountId=? AND sessionId=''", accountId)
      if (selected === primary.sessionId) return { ...sessions, ...bound }
    }
    const history =
      selected && selected !== first.sessionId
        ? await this.getChatHistory(accountId, selected, limit)
        : first
    return { ...sessions, ...history }
  }

  sendDirectChat(accountId: string, text: string, sessionId?: string) {
    return this.sendChatMessage(accountId, { text, sessionId })
  }

  async sendChatMessage(
    accountId: string,
    { text, sessionId, attachmentIds }: ProtocolSendChat,
  ): Promise<{ sent: boolean; sessionId: string | null }> {
    const upload = this.chatAttachments(attachmentIds)
    const { cookies, proxyUrl, row } = await this.getCredentials(accountId)
    const res = await this.bridge.call<{ sent: boolean; sessionId?: string | null }>(
      proxyUrl,
      'chat.send',
      {
        accountId,
        cookies,
        vmId: row.vmId ?? undefined,
        text,
        nodeId: row.nodeId,
        ...upload.params,
        ...(sessionId ? { sessionId } : {}),
      },
      upload.timeoutMs,
    )
    return { sent: Boolean(res.sent), sessionId: res.sessionId ?? sessionId ?? null }
  }

  async cancelChat(accountId: string, sessionId?: string): Promise<{ ok: boolean }> {
    const { cookies, proxyUrl, row } = await this.getCredentials(accountId)
    await this.bridge.call(
      proxyUrl,
      'chat.cancel',
      { accountId, cookies, vmId: row.vmId ?? undefined, ...(sessionId ? { sessionId } : {}) },
      15_000,
    )
    return { ok: true }
  }

  /* -------------------------------------------------------------------------- *
   * Phase H: Native Muse Network (Trusted Network `peers.*`) & group sessions
   * -------------------------------------------------------------------------- */

  private async peerCall<T = Record<string, unknown>>(
    accountId: string,
    method: string,
    extra: Record<string, unknown> = {},
    timeoutMs = 20_000,
  ): Promise<T> {
    const { cookies, proxyUrl, row } = await this.getCredentials(accountId)
    return this.bridge.call<T>(
      proxyUrl,
      method,
      { accountId, cookies, vmId: row.vmId ?? undefined, ...extra },
      timeoutMs,
    )
  }

  async getPeersOverview(accountId: string) {
    const raw = await this.peerCall<unknown>(accountId, 'peers.overview', {}, 35_000)
    return normalizePeerOverview(accountId, raw)
  }

  async createPeerInvite(accountId: string, note?: string,): Promise<PeerInvite> {
    const text = note?.trim()
    const raw = await this.peerCall<unknown>(
      accountId,
      'peers.invite.create',
      text ? { note: text.slice(0, 500) } : {},
      25_000,
    )
    const invite = normalizePeerInvite(raw) ?? normalizePeerInvite(asRecord(raw).invite)
    if (!invite) throw new BridgeError('BRIDGE_ERROR', 'Muse Network 未返回有效邀请')
    return PeerInviteSchema.parse(invite)
  }

  async acceptPeerInvite(
    accountId: string,
    input: PeerAcceptInviteRequest,
  ): Promise<{ ok: boolean; raw?: unknown }> {
    const inviteLink = input.inviteLink?.trim()
    const inviteId = input.inviteId?.trim()
    const token = input.token?.trim()
    if (!inviteLink && !inviteId && !token) {
      throw new Error('请提供邀请链接、邀请令牌或邀请 ID')
    }
    const res = await this.peerCall<{ ok?: boolean; raw?: unknown }>(
      accountId,
      'peers.invite.accept',
      {
        ...(inviteLink ? { inviteLink } : {}),
        ...(inviteId ? { inviteId } : {}),
        ...(token ? { token } : {}),
      },
      30_000,
    )
    return { ok: res?.ok !== false, raw: res?.raw ?? res }
  }

  async revokePeerInvite(accountId: string, inviteId: string): Promise<{ ok: boolean; raw?: unknown }> {
    const id = inviteId.trim()
    if (!id) throw new Error('请提供邀请 ID')
    const res = await this.peerCall<{ ok?: boolean; raw?: unknown }>(
      accountId,
      'peers.invite.revoke',
      { inviteId: id },
      20_000,
    )
    return { ok: res?.ok !== false, raw: res?.raw ?? res }
  }

  async acceptPeerInbox(accountId: string, deliveryId: string): Promise<{ ok: boolean; raw?: unknown }> {
    const id = deliveryId.trim()
    if (!id) throw new Error('请提供收件箱投递 ID')
    const res = await this.peerCall<{ ok?: boolean; raw?: unknown }>(
      accountId,
      'peers.inbox.accept',
      { deliveryId: id },
      25_000,
    )
    return { ok: res?.ok !== false, raw: res?.raw ?? res }
  }

  async declinePeerInbox(accountId: string, deliveryId: string): Promise<{ ok: boolean; raw?: unknown }> {
    const id = deliveryId.trim()
    if (!id) throw new Error('请提供收件箱投递 ID')
    const res = await this.peerCall<{ ok?: boolean; raw?: unknown }>(
      accountId,
      'peers.inbox.decline',
      { deliveryId: id },
      20_000,
    )
    return { ok: res?.ok !== false, raw: res?.raw ?? res }
  }

  async confirmPeerRequest(
    accountId: string,
    relationshipGenerationId: string,
  ): Promise<{ ok: boolean; sasCode?: string | null; raw?: unknown }> {
    const id = relationshipGenerationId.trim()
    if (!id) throw new Error('请提供关系代际 ID')
    const res = await this.peerCall<{ ok?: boolean; sasCode?: unknown; raw?: unknown }>(
      accountId,
      'peers.request.confirm',
      { relationshipGenerationId: id },
      25_000,
    )
    const sasCode =
      asText(res?.sasCode) ??
      firstTextFrom([asRecord(res?.raw), asRecord(res)], ['sasCode', 'sas_code', 'sas', 'verification_code'])
    return {
      ok: res?.ok !== false,
      ...(sasCode ? { sasCode } : {}),
      raw: res?.raw ?? res,
    }
  }

  async getPeerRequestSas(
    accountId: string,
    relationshipGenerationId: string,
  ): Promise<{ sasCode: string | null; raw?: unknown }> {
    const id = relationshipGenerationId.trim()
    if (!id) throw new Error('请提供关系代际 ID')
    const res = await this.peerCall<{ sasCode?: unknown; raw?: unknown }>(
      accountId,
      'peers.request.sas',
      { relationshipGenerationId: id },
      15_000,
    )
    const sasCode =
      asText(res?.sasCode) ??
      firstTextFrom([asRecord(res?.raw), asRecord(res)], ['sasCode', 'sas_code', 'sas', 'code'])
    return { sasCode: sasCode ?? null, raw: res?.raw ?? res }
  }

  async disconnectPeer(
    accountId: string,
    input: PeerDisconnectRequest,
  ): Promise<{ ok: boolean; raw?: unknown }> {
    const payload: Record<string, unknown> = {}
    const connectionId = input.connectionId?.trim()
    const museId = input.museId?.trim()
    if (connectionId) payload.connectionId = connectionId
    if (museId) payload.museId = museId
    if (input.relationshipGenerationId?.trim()) {
      payload.relationshipGenerationId = input.relationshipGenerationId.trim()
    }
    if (input.relationshipRevision !== undefined) {
      payload.relationshipRevision = input.relationshipRevision
    }
    if (input.relationshipStartedAtMs !== undefined) {
      payload.relationshipStartedAtMs = input.relationshipStartedAtMs
    }
    if (input.requestExpiresAtMs !== undefined) {
      payload.requestExpiresAtMs = input.requestExpiresAtMs
    }
    if (!connectionId && !museId) throw new Error('请提供要断开的 Peer 标识')
    const res = await this.peerCall<{ ok?: boolean; raw?: unknown }>(
      accountId,
      'peers.disconnect',
      payload,
      25_000,
    )
    return { ok: res?.ok !== false, raw: res?.raw ?? res }
  }

  async resetPeerConversation(accountId: string, museId: string): Promise<{ ok: boolean; raw?: unknown }> {
    const id = museId.trim()
    if (!id) throw new Error('请提供要重置的 Peer 标识')
    const res = await this.peerCall<{ ok?: boolean; raw?: unknown }>(
      accountId,
      'peers.reset_conversation',
      { museId: id },
      20_000,
    )
    return { ok: res?.ok !== false, raw: res?.raw ?? res }
  }

  async dismissPeerActivity(accountId: string, activityId: string): Promise<{ ok: boolean; raw?: unknown }> {
    const id = activityId.trim()
    if (!id) throw new Error('请提供 Peer 动态 ID')
    const res = await this.peerCall<{ ok?: boolean; raw?: unknown }>(
      accountId,
      'peers.activity.dismiss',
      { activityId: id },
      15_000,
    )
    return { ok: res?.ok !== false, raw: res?.raw ?? res }
  }

  async ensureGroupSession(accountId: string, groupTitle: string): Promise<string> {
    const { cookies, proxyUrl, row } = await this.getCredentials(accountId)
    const title = `Muse 群聊 · ${groupTitle}`.slice(0, 80)
    const created = await this.bridge.call<{ sessionId?: string }>(
      proxyUrl,
      'session.start',
      { accountId, cookies, vmId: row.vmId ?? undefined, title },
      25_000,
    )
    const sessionId = asText(created?.sessionId)
    if (!sessionId) throw new BridgeError('BRIDGE_ERROR', '创建 Muse 群聊专用会话失败')
    return sessionId
  }

  private getCachedMedia(cacheKey: string): { buffer: Buffer; mime: string } | undefined {
    const entry = this.mediaCache.get(cacheKey)
    if (!entry) return undefined
    if (Date.now() - entry.at > 5 * 60_000) {
      this.mediaCache.delete(cacheKey)
      return undefined
    }
    return { buffer: entry.buffer, mime: entry.mime }
  }

  private putCachedMedia(cacheKey: string, buffer: Buffer, mime: string) {
    if (buffer.byteLength > 10 * 1024 * 1024) return
    if (this.mediaCache.size >= 48) {
      const oldestKey = this.mediaCache.keys().next().value
      if (oldestKey) this.mediaCache.delete(oldestKey)
    }
    this.mediaCache.set(cacheKey, { buffer, mime, at: Date.now() })
  }

  async fetchMedia(
    accountId: string,
    refPath: string,
    mimeHint?: string,
  ): Promise<{ buffer: Buffer; mime: string; size: number; cached: boolean }> {
    const clean = refPath.trim()
    if (!clean || clean.includes('..') || clean.length > 1024) {
      throw new Error('非法的媒体文件路径')
    }
    const cacheKey = `media:${accountId}:${clean}`
    const key = sha256(`${accountId}:${clean}`)
    const cached = this.getCachedMedia(cacheKey)
    if (cached) {
      void this.disk.hit(key).catch(() => {})
      return { ...cached, size: cached.buffer.byteLength, cached: true }
    }
    const identity = this.getOrCreateRow(accountId)
    const disk = await this.disk.get(key, accountId).catch(() => undefined)
    if (!this.current(identity)) throw new BridgeError('AUTH_EXPIRED', '账号凭据已变更')
    if (disk) {
      this.putCachedMedia(cacheKey, disk.buffer, disk.mime)
      return { ...disk, size: disk.buffer.length, cached: true }
    }
    const { cookies, proxyUrl, row } = await this.getCredentials(accountId)
    const res = await this.bridge.call<{ mime: string; size: number; base64: string }>(
      proxyUrl,
      'media.fetch',
      {
        accountId,
        cookies,
        vmId: row.vmId ?? undefined,
        path: clean,
        ...(mimeHint ? { mime: mimeHint } : {}),
      },
      45_000,
    )
    const buffer = Buffer.from(res.base64, 'base64')
    const mime = res.mime || 'application/octet-stream'
    if (this.current(row)) {
      this.putCachedMedia(cacheKey, buffer, mime)
      await this.disk.put(key, accountId, buffer, mime).catch(() => {})
    }
    return { buffer, mime, size: buffer.byteLength, cached: false }
  }

  async listBrowserTasks(accountId: string): Promise<ProtocolBrowserTask[]> {
    const { cookies, proxyUrl, row } = await this.getCredentials(accountId)
    const res = await this.bridge.call<{ tasks: ProtocolBrowserTask[] }>(
      proxyUrl,
      'computer.context',
      { accountId, cookies, vmId: row.vmId ?? undefined },
      15_000,
    )
    return res.tasks ?? []
  }

  async fetchBrowserPreview(
    accountId: string,
    taskId: string,
    sha256Hex: string,
  ): Promise<{ buffer: Buffer; mime: string }> {
    if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(taskId) || !/^[a-fA-F0-9]{16,64}$/.test(sha256Hex)) {
      throw new Error('非法的浏览器预览参数')
    }
    const cacheKey = `preview:${accountId}:${taskId}:${sha256Hex}`
    const cached = this.getCachedMedia(cacheKey)
    if (cached) return cached

    const { cookies, proxyUrl, row } = await this.getCredentials(accountId)
    const res = await this.bridge.call<{ mime: string; base64: string }>(
      proxyUrl,
      'computer.preview',
      { accountId, cookies, vmId: row.vmId ?? undefined, taskId, sha256: sha256Hex },
      20_000,
    )
    const buffer = Buffer.from(res.base64, 'base64')
    const mime = res.mime || 'image/webp'
    if (this.current(row)) this.putCachedMedia(cacheKey, buffer, mime)
    return { buffer, mime }
  }

  private cachedConnectors(accountId: string): {
    connectors: ProtocolConnectorSummary[]
    updatedAt: string
  } | null {
    const row = this.db.one<{ connectorsJson: string; updatedAt: string }>(
      'SELECT connectorsJson, updatedAt FROM protocol_connectors_cache WHERE accountId=?',
      accountId,
    )
    if (!row) return null
    try {
      const list = JSON.parse(row.connectorsJson)
      if (!Array.isArray(list)) return null
      return { connectors: list as ProtocolConnectorSummary[], updatedAt: row.updatedAt }
    } catch {
      return null
    }
  }

  private invalidateConnectorsCache(accountId: string) {
    this.db.run('DELETE FROM protocol_connectors_cache WHERE accountId=?', accountId)
  }

  async listConnectors(
    accountId: string,
    mode: 'swr' | 'live' = 'live',
  ): Promise<ProtocolConnectorListResponse> {
    if (mode === 'swr') {
      const cached = this.cachedConnectors(accountId)
      if (cached) {
        const stale = Date.now() - Date.parse(cached.updatedAt) > 15_000
        if (stale) {
          void this.fetchConnectorsLive(accountId).catch(() => {})
        }
        return {
          connectors: cached.connectors,
          cached: true,
          stale,
          syncedAt: cached.updatedAt,
        }
      }
    }
    return this.fetchConnectorsLive(accountId)
  }

  private fetchConnectorsLive(accountId: string): Promise<ProtocolConnectorListResponse> {
    const existing = this.connectorReads.get(accountId)
    if (existing) return existing
    const p = (async (): Promise<ProtocolConnectorListResponse> => {
      const { cookies, proxyUrl, row } = await this.getCredentials(accountId)
      const res = await this.bridge.call<{ connectors: ProtocolConnectorSummary[] }>(
        proxyUrl,
        'connectors.list',
        { accountId, cookies, vmId: row.vmId ?? undefined },
        20_000,
      )
      const connectors = [...(res.connectors ?? [])].sort((a, b) => {
        const rank = (c: ProtocolConnectorSummary) =>
          c.needsReauth ? 0 : c.state === 'connected' ? 1 : c.isCustom ? 2 : 3
        const diff = rank(a) - rank(b)
        return diff !== 0 ? diff : a.name.localeCompare(b.name)
      })
      const syncedAt = now()
      if (this.current(row)) {
        await this.db.write(() => {
          this.db.run(
            `INSERT INTO protocol_connectors_cache(accountId,connectorsJson,updatedAt)
             VALUES(?,?,?)
             ON CONFLICT(accountId) DO UPDATE SET connectorsJson=excluded.connectorsJson, updatedAt=excluded.updatedAt`,
            accountId,
            JSON.stringify(connectors),
            syncedAt,
          )
        })
      }
      return { connectors, cached: false, stale: false, syncedAt }
    })().finally(() => {
      if (this.connectorReads.get(accountId) === p) this.connectorReads.delete(accountId)
    })
    this.connectorReads.set(accountId, p)
    return p
  }

  async getConnectorDetail(accountId: string, connectorId: string): Promise<ProtocolConnectorDetail> {
    const cid = connectorId.trim()
    if (!cid || !/^[A-Za-z0-9_.:/@-]{1,128}$/.test(cid)) throw new Error('非法的连接器 ID')
    const { cookies, proxyUrl, row } = await this.getCredentials(accountId)
    return this.bridge.call<ProtocolConnectorDetail>(
      proxyUrl,
      'connectors.get',
      { accountId, cookies, vmId: row.vmId ?? undefined, connectorId: cid },
      20_000,
    )
  }

  async connectConnector(
    accountId: string,
    connectorId: string,
    input: ProtocolConnectorConnectRequest,
  ): Promise<ProtocolConnectorActionResponse> {
    const cid = connectorId.trim()
    if (!cid || !/^[A-Za-z0-9_.:/@-]{1,128}$/.test(cid)) throw new Error('非法的连接器 ID')
    const { cookies, proxyUrl, row } = await this.getCredentials(accountId)
    const res = await this.bridge.call<ProtocolConnectorActionResponse>(
      proxyUrl,
      'connectors.connect',
      {
        accountId,
        cookies,
        vmId: row.vmId ?? undefined,
        connectorId: cid,
        ...(input.capabilities ? { capabilities: input.capabilities } : {}),
        ...(input.apiKey ? { apiKey: input.apiKey } : {}),
        ...(input.multiAccount ? { multiAccount: true } : {}),
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(input.body ? { body: input.body } : {}),
      },
      20_000,
    )
    this.invalidateConnectorsCache(accountId)
    return res
  }

  async reconnectConnector(
    accountId: string,
    connectorId: string,
    input: ProtocolConnectorReconnectRequest,
  ): Promise<ProtocolConnectorActionResponse> {
    const cid = connectorId.trim()
    if (!cid || !/^[A-Za-z0-9_.:/@-]{1,128}$/.test(cid)) throw new Error('非法的连接器 ID')
    const { cookies, proxyUrl, row } = await this.getCredentials(accountId)
    const res = await this.bridge.call<ProtocolConnectorActionResponse>(
      proxyUrl,
      'connectors.reconnect',
      {
        accountId,
        cookies,
        vmId: row.vmId ?? undefined,
        connectorId: cid,
        ...(input.connectorAccountId ? { connectorAccountId: input.connectorAccountId } : {}),
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      },
      20_000,
    )
    this.invalidateConnectorsCache(accountId)
    return res
  }

  async disconnectConnector(
    accountId: string,
    connectorId: string,
    input: ProtocolConnectorDisconnectRequest,
  ): Promise<ProtocolConnectorActionResponse> {
    const cid = connectorId.trim()
    if (!cid || !/^[A-Za-z0-9_.:/@-]{1,128}$/.test(cid)) throw new Error('非法的连接器 ID')
    const { cookies, proxyUrl, row } = await this.getCredentials(accountId)
    const res = await this.bridge.call<ProtocolConnectorActionResponse>(
      proxyUrl,
      'connectors.disconnect',
      {
        accountId,
        cookies,
        vmId: row.vmId ?? undefined,
        connectorId: cid,
        ...(input.connectorAccountId ? { connectorAccountId: input.connectorAccountId } : {}),
      },
      20_000,
    )
    this.invalidateConnectorsCache(accountId)
    return res
  }

  async listCustomConnectors(accountId: string): Promise<{ raw: unknown }> {
    const { cookies, proxyUrl, row } = await this.getCredentials(accountId)
    return this.bridge.call<{ raw: unknown }>(
      proxyUrl,
      'custom_connectors.list',
      { accountId, cookies, vmId: row.vmId ?? undefined },
      20_000,
    )
  }

  async registerCustomConnector(
    accountId: string,
    input: ProtocolCustomConnectorRegisterRequest,
  ): Promise<ProtocolConnectorActionResponse> {
    const { cookies, proxyUrl, row } = await this.getCredentials(accountId)
    const res = await this.bridge.call<ProtocolConnectorActionResponse>(
      proxyUrl,
      'custom_connectors.register',
      { accountId, cookies, vmId: row.vmId ?? undefined, ...input },
      25_000,
    )
    this.invalidateConnectorsCache(accountId)
    return res
  }

  async deleteCustomConnector(
    accountId: string,
    connectorId: string,
  ): Promise<ProtocolConnectorActionResponse> {
    const cid = connectorId.trim()
    if (!cid || !/^[A-Za-z0-9_.:/@-]{1,128}$/.test(cid)) throw new Error('非法的连接器 ID')
    const { cookies, proxyUrl, row } = await this.getCredentials(accountId)
    const res = await this.bridge.call<ProtocolConnectorActionResponse>(
      proxyUrl,
      'custom_connectors.delete',
      { accountId, cookies, vmId: row.vmId ?? undefined, connectorId: cid },
      20_000,
    )
    this.invalidateConnectorsCache(accountId)
    return res
  }

  private async clearCaches(accountId: string) {
    this.db.run('DELETE FROM protocol_sessions_cache WHERE accountId=?', accountId)
    this.db.run('DELETE FROM protocol_chat_cache WHERE accountId=?', accountId)
    this.db.run('DELETE FROM protocol_connectors_cache WHERE accountId=?', accountId)
    for (const key of this.mediaCache.keys()) {
      if (key.startsWith(`media:${accountId}:`) || key.startsWith(`preview:${accountId}:`))
        this.mediaCache.delete(key)
    }
    await this.disk.clear(accountId).catch(() => {})
  }

  async cleanupAccount(accountId: string): Promise<void> {
    this.polls.delete(accountId)
    await this.browser.removeProfile(accountId).catch(() => {})
    await this.bridge.closeAccount(accountId).catch(() => {})
    await this.vault.delete(museCookieVaultKey(accountId)).catch(() => {})
    await this.vault.delete(accountProxyVaultKey(accountId)).catch(() => {})
    await this.vault.delete('pilot-' + accountId).catch(() => {})
    // Fence outstanding RPCs before clearing their data.
    this.db.run(
      'UPDATE protocol_accounts SET credentialVersion=credentialVersion+1 WHERE accountId=?',
      accountId,
    )
    await this.clearCaches(accountId)
  }

  async close(): Promise<void> {
    await this.browser.closeAll()
    await this.bridge.closeAll()
    await this.disk.idle()
  }
}
