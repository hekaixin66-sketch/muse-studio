import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { join } from 'node:path'
import type {
  Account,
  AccountProxyUpdate,
  Approval,
  BrowserChoice,
  ConnectorAccountInfo,
  ConnectorBatchTokensRequest,
  ConnectorBatchTokensResponse,
  ConnectorHeartbeatRequest,
  ConnectorHeartbeatResponse,
  ConnectorReport,
  CreateAccount,
  DispatchApiStatus,
  DispatchApiTokenResponse,
  DispatchSubmitRequest,
  DispatchSubmitResponse,
  DurableEvent,
  GroupPeerEdge,
  GroupPeerMemberStatus,
  GroupPeersMatrix,
  ImportMuseCookie,
  InjectPromptRequest,
  PeerAcceptInviteRequest,
  PeerAccountOverview,
  PeerAutoMeshPairResult,
  PeerAutoMeshResponse,
  PeerCreateInviteRequest,
  PeerDisconnectRequest,
  PeerInboxItem,
  PeerInvite,
  PeerRequestItem,
  ProtocolConnectorConnectRequest,
  ProtocolConnectorDisconnectRequest,
  ProtocolConnectorReconnectRequest,
  ProtocolCustomConnectorRegisterRequest,
  ProtocolSendChat,
  SyncCursor,
  SystemCapabilities,
  Task,
} from '@muse/shared'
import type { z } from 'zod'
import { Store } from '../db/store.js'
import { MockDriver, eventBase, now } from '../drivers/mock.js'
import { ConnectorDriver, HttpError } from '../drivers/adapters.js'
import {
  BridgeError,
  detectPythonRuntime,
  isTransientBridgeError,
  type BridgeTransport,
} from '../drivers/muse/bridge.js'
import { RealProtocolDriver } from '../drivers/muse/protocol.js'
import { ProxyPreferences } from '../drivers/muse/proxy.js'
import { LocalVault, Preferences, type Vault } from '../vault/index.js'
import { ActivityEngine, dateAt } from './activity.js'
import { Dispatcher } from './dispatch.js'
import { Hub, Journal } from './events.js'
import { Registry } from './registry.js'
import { backoff, GapDetector } from './recovery.js'
import { Scheduler } from './scheduler.js'
import { UploadStore } from './uploads.js'
import { PromptTemplateStore, renderPromptContent } from './prompts.js'
import { SkillStore } from './skills.js'
import { AgentSessionStore } from './sessions.js'
import { Groups } from './groups.js'

function findPeerInbox(
  overview: PeerAccountOverview | undefined,
  inviteId: string,
  otherMuseId: string | null,
  otherName: string,
): PeerInboxItem | undefined {
  if (!overview) return undefined
  const direct = overview.inbox.find((item) => {
    const hasIdentity = Boolean(item.inviteId || item.fromMuseId || item.fromName)
    if (!hasIdentity) return false
    if (inviteId && item.inviteId === inviteId) return true
    if (otherMuseId && item.fromMuseId === otherMuseId) return true
    if (item.fromName && (item.fromName === otherName || (otherMuseId && item.fromName === otherMuseId))) {
      return true
    }
    return false
  })
  if (direct) return direct
  const anonymous = overview.inbox.filter((item) => !item.inviteId && !item.fromMuseId && !item.fromName)
  return anonymous.length === 1 && overview.inbox.length === 1 ? anonymous[0] : undefined
}

function findPeerRequest(
  overview: PeerAccountOverview | undefined,
  otherMuseId: string | null,
  otherName: string,
): PeerRequestItem | undefined {
  if (!overview) return undefined
  const direct = overview.requests.find((request) => {
    if (otherMuseId && request.peerMuseId === otherMuseId) return true
    if (
      request.peerName &&
      (request.peerName === otherName || (otherMuseId && request.peerName === otherMuseId))
    ) {
      return true
    }
    return false
  })
  if (direct) return direct
  const anonymous = overview.requests.filter((request) => !request.peerMuseId && !request.peerName)
  return anonymous.length === 1 && overview.requests.length === 1 ? anonymous[0] : undefined
}

function pairIsConnected(
  ovA: PeerAccountOverview | undefined,
  ovB: PeerAccountOverview | undefined,
  museA: string | null,
  museB: string | null,
): boolean {
  const peersA = new Set((ovA?.peers ?? []).map((peer) => peer.museId))
  const peersB = new Set((ovB?.peers ?? []).map((peer) => peer.museId))
  if (museB && peersA.has(museB)) return true
  if (museA && peersB.has(museA)) return true
  return false
}

// A single anonymous invitation cannot be attributed to every pair in a group.
function hasPendingPeer(overview: PeerAccountOverview | undefined, other: GroupPeerMemberStatus) {
  const matches = (id?: string, name?: string) =>
    id ? id === other.museId : Boolean(name && (name === other.accountName || name === other.museId))
  return overview?.inbox.some(item => matches(item.fromMuseId, item.fromName)) ||
    overview?.requests.some(item => matches(item.peerMuseId, item.peerName))
}

function peerInviteToken(invite: PeerInvite): string | undefined {
  const raw = invite.raw as Record<string, unknown> | undefined
  const token = raw && typeof raw.token === 'string' && raw.token.trim() ? raw.token.trim() : undefined
  return token
}

export type Options = {
  dir: string
  vault?: Vault
  mock?: MockDriver
  bridge?: BridgeTransport
  mediaCacheBytes?: number
  background?: boolean
  jitter?: number
  seed?: boolean
  connectorTimeoutMs?: number
  connectorLeaseMs?: number
}
export class Fleet {
  readonly db: Store
  readonly uploads: UploadStore
  readonly prompts: PromptTemplateStore
  readonly skills: SkillStore
  readonly agentSessions: AgentSessionStore
  readonly prefs: Preferences
  readonly proxyPrefs: ProxyPreferences
  readonly mock: MockDriver
  readonly protocol: RealProtocolDriver
  readonly connector: ConnectorDriver
  readonly registry: Registry
  readonly hub: Hub
  readonly journal: Journal
  readonly dispatch: Dispatcher
  readonly activity: ActivityEngine
  readonly scheduler: Scheduler
  readonly groups: Groups
  private timers = new Set<NodeJS.Timeout>()
  private retryTimers = new Map<string, NodeJS.Timeout>()
  private subscriptions = new Map<string, AbortController>()
  private beats = new Map<string, string>()
  private connectorSeen = new Map<string, number>()
  private syncing = new Set<string>()
  private protocolFailures = new Map<string, number>()
  private protocolSlots = 12
  private protocolWaiters: Array<() => void> = []
  private gap = new GapDetector()
  private closed = false
  private tickCount = 0
  private connectorTimeoutMs: number
  constructor(readonly options: Options) {
    const { dir, vault = new LocalVault(join(dir, 'vault')) } = options
    this.connectorTimeoutMs = options.connectorTimeoutMs ?? 120_000
    this.db = new Store(join(dir, 'fleet.db'))
    this.uploads = new UploadStore(this.db, dir)
    this.prompts = new PromptTemplateStore(this.db)
    this.skills = new SkillStore(this.db)
    this.agentSessions = new AgentSessionStore(this.db)
    this.prefs = new Preferences(join(dir, 'settings.json'), vault)
    this.proxyPrefs = new ProxyPreferences(dir, vault)
    this.mock = options.mock ?? new MockDriver(dir)
    this.hub = new Hub(() => this.accounts())
    this.protocol = new RealProtocolDriver(vault, this.db, this.proxyPrefs, dir, {
      bridge: options.bridge,
      hub: this.hub,
      mediaCacheBytes: options.mediaCacheBytes,
      uploads: this.uploads,
    })
    this.connector = new ConnectorDriver(vault, this.db, options.connectorLeaseMs ?? 60_000)
    this.registry = new Registry(this.db, {
      mock: this.mock,
      protocol: this.protocol,
      connector: this.connector,
    })
    this.journal = new Journal(this.db, this.hub)
    this.groups = new Groups(this)
    this.dispatch = new Dispatcher(this.journal, this.registry, options.jitter, this.uploads)
    this.activity = new ActivityEngine(this.db, () => this.prefs.value.timezone)
    this.scheduler = new Scheduler(this.db, () => this.prefs.value.timezone, {
      dailyDigest: async () => {
        const res = await this.activity.rebuild()
        const done = res.items.reduce((n, i) => n + i.completed, 0)
        const anom = res.items.filter((i) => i.anomalies.length).length
        this.hub.daily()
        return `${res.date} 日报已归档：完成 ${done} 项，异常 ${anom} 个账号`
      },
      healthCheck: async () => {
        const all = this.accounts()
        let reconciled = 0
        for (const a of all) {
          if (a.execution === 'delivery_uncertain' || a.freshness === 'stale') {
            await this.reconcile(a.accountId).catch(() => {})
            reconciled++
          }
        }
        const online = all.filter((a) => a.connection === 'online').length
        const offline = all.length - online
        return `巡检 ${all.length} 节点：在线 ${online}，离线 ${offline}，触发对账 ${reconciled} 次`
      },
      onChanged: () => this.hub.emit({ type: 'refresh', resource: 'schedules' }),
    })
  }
  accounts() {
    return this.registry
      .list()
      .map((a) => ({
        ...a,
        observedAt:
          a.connection === 'online' && a.freshness === 'live'
            ? (this.beats.get(a.accountId) ?? a.observedAt)
            : a.observedAt,
      }))
  }
  async start() {
    await this.prefs.load()
    await this.proxyPrefs.load()
    if (this.options.seed !== false)
      await this.db.write(() => this.registry.seed(this.journal, this.prefs.value.timezone), true)
    await this.db.write(() => {
      this.scheduler.seedDefaults()
      this.prompts.seedDefaults()
      this.skills.seedDefaults()
    }, true)
    await this.dispatch.recover()

    // Reset any stale persisted `online` protocol accounts before pumping queued tasks!
    await this.db.write(() => {
      for (const a of this.registry.list()) {
        if (a.driver === 'protocol' && a.connection === 'online') {
          this.journal.append({
            ...eventBase(a.accountId),
            kind: 'connection',
            connection: 'unavailable',
            freshness: 'unknown',
          })
        }
      }
    }, true)

    let protocolIndex = 0
    for (const account of this.registry.list()) {
      const id = account.accountId
      if (account.driver === 'protocol' && account.connection !== 'auth_required') {
        if (this.options.background !== false && (await this.protocol.hasAuthorizedSession(id))) {
          this.retry(id, 0, protocolIndex++ * 400, true)
        }
        continue
      }
      if (account.driver !== 'mock' || account.connection === 'auth_required') continue
      this.mock.restoreCursor(id, this.cursor(id)?.position ?? 0)
      if (account.connection === 'online') await this.listen(account)
      if (account.taskId && ['running', 'waiting_approval'].includes(account.execution)) {
        const task = this.db.one<Task & { idempotencyKey: string }>(
          'SELECT t.*,a.idempotencyKey FROM tasks t JOIN dispatch_attempts a ON t.id=a.taskId WHERE t.id=?',
          account.taskId,
        )!
        const approval = this.db.one<Approval>(
          'SELECT * FROM approvals WHERE taskId=? ORDER BY createdAt DESC LIMIT 1',
          task.id,
        )
        this.mock.resume(
          {
            taskId: task.id,
            accountId: id,
            instruction: task.instruction,
            idempotencyKey: task.idempotencyKey,
          },
          approval?.status === 'pending' ? approval : undefined,
          approval?.status === 'approved',
        )
      }
      if (account.connection !== 'online' && this.options.background !== false) this.retry(id, 0, 15000)
    }
    this.dispatch.pump()
    if (this.options.background !== false) this.timers.add(setInterval(() => this.tick(), 5000))
    return this
  }
  private async listen(a: Account) {
    const id = a.accountId
    const driver = this.registry.drivers[a.driver]
    this.subscriptions.get(id)?.abort()
    await driver.connect(id)
    if (this.closed || !driver.capabilities().liveEvents) return
    const controller = new AbortController()
    this.subscriptions.set(id, controller)
    const read = async () => {
      for await (const event of driver.subscribe(id, controller.signal)) {
        if (controller.signal.aborted || this.closed) return
        if (event.accountId !== id) throw new Error('错配账号')
        if (event.kind === 'heartbeat') this.beats.set(id, event.at)
        else void this.journal.ingest(event).catch(() => console.warn('事件写入失败'))
      }
    }
    void read()
      .catch(() => {})
      .finally(() => {
        if (!this.closed && !controller.signal.aborted) void this.reconnect(id, 0)
      })
  }
  async create(input: z.infer<typeof CreateAccount>) {
    const id = await this.db.write(() => {
      const id = this.registry.insert(input)
      this.db.afterCommit(this.hub.snapshot)
      return id
    }, true)
    const account = this.registry.get(id)
    if (account.driver === 'mock') await this.listen(account)
    return account
  }
  async tag(id: string, tags: string[]) {
    return this.db.write(() => {
      this.db.run('UPDATE accounts SET tags=? WHERE accountId=?', JSON.stringify(tags), id)
      this.db.afterCommit(this.hub.snapshot)
      return this.registry.get(id)
    }, true)
  }
  private cancelRetry(id: string) {
    this.protocolFailures.delete(id)
    const pendingRetry = this.retryTimers.get(id)
    if (pendingRetry) {
      clearTimeout(pendingRetry)
      this.timers.delete(pendingRetry)
      this.retryTimers.delete(id)
    }
  }
  async reauth(id: string) {
    const a = this.registry.get(id)
    this.cancelRetry(id)
    this.subscriptions.get(id)?.abort()
    this.connectorSeen.delete(id)
    if (a.driver === 'connector') {
      await this.connector.revokeToken(id)
    } else if (a.driver === 'protocol') {
      await this.protocol.browser.cancelLogin(id)
    }
    await this.registry.drivers[a.driver].disconnect(id)
    await this.journal.ingest({
      ...eventBase(id),
      kind: 'connection',
      connection: 'auth_required',
      freshness: 'stale',
    })
    return this.registry.get(id)
  }
  async connectProtocol(id: string) {
    const a = this.registry.get(id)
    if (a.driver !== 'protocol') throw new Error('仅 Protocol 驱动支持此操作')
    try {
      await this.protocol.connect(id)
      await this.reconcile(id, true)
      this.cancelRetry(id)
      return this.registry.get(id)
    } catch (err) {
      if (err instanceof BridgeError && err.code === 'AUTH_EXPIRED') {
        this.cancelRetry(id)
        await this.journal.ingest({
          ...eventBase(id),
          kind: 'connection',
          connection: 'auth_required',
          freshness: 'stale',
        })
      }
      throw err
    }
  }
  async protocolInfo(id: string) {
    const a = this.registry.get(id)
    if (a.driver !== 'protocol') throw new Error('仅 Protocol 驱动支持此操作')
    return this.protocol.getAccountInfo(id)
  }
  async protocolSessions(id: string, mode: 'swr' | 'live' = 'live') {
    const a = this.registry.get(id)
    if (a.driver !== 'protocol') throw new Error('仅 Protocol 驱动支持此操作')
    return this.protocol.listSessions(id, mode)
  }
  async protocolChatBootstrap(id: string, sessionId?: string, limit = 20) {
    const a = this.registry.get(id)
    if (a.driver !== 'protocol') throw new Error('仅 Protocol 驱动支持此操作')
    return this.protocol.getChatBootstrap(id, sessionId, limit)
  }
  async protocolChatHistory(
    id: string,
    sessionId?: string,
    limit = 40,
    beforeSeq?: number,
    mode: 'swr' | 'live' = 'live',
  ) {
    const a = this.registry.get(id)
    if (a.driver !== 'protocol') throw new Error('仅 Protocol 驱动支持此操作')
    return this.protocol.getChatHistory(id, sessionId, limit, beforeSeq, mode)
  }
  protocolSendChat(id: string, text: string, sessionId?: string) {
    return this.sendProtocolChat(id, { text, sessionId })
  }
  private resolvePrompt(input: InjectPromptRequest, accountName?: string) {
    const key = input.templateId ?? input.slug
    const template = key ? this.prompts.get(key) : undefined
    const content = [template?.content, input.customInstruction].filter(Boolean).join('\n\n')
    const rendered = renderPromptContent(content, {
      date: dateAt(this.prefs.value.timezone),
      ...(accountName ? { accountName } : {}),
      ...input.variables,
    }).trim()
    if (!rendered) throw new Error('请选择提示词模板或填写自定义指令')
    if (rendered.length > 24000) throw new Error('渲染后的提示词不能超过 24000 字符')
    return { template, rendered }
  }
  async injectPromptToAccount(accountId: string, input: InjectPromptRequest) {
    const account = this.registry.get(accountId)
    const { template, rendered } = this.resolvePrompt(input, account.name)
    const { sent, sessionId } = await this.sendProtocolChat(accountId, {
      text: rendered,
      sessionId: input.sessionId,
    })
    if (!sent) throw new Error('协议未确认提示词发送成功')
    return {
      ok: true,
      accountId,
      templateId: template?.id ?? null,
      templateName: template?.name ?? '自定义指令',
      renderedLength: rendered.length,
      sessionId,
    }
  }
  previewPromptInjection(input: InjectPromptRequest, includeConfirmToken = true) {
    const { rendered } = this.resolvePrompt(input)
    return this.dispatch.previewBatch(
      {
        instruction: rendered,
        tag: input.tag,
        accountIds: input.accountIds,
        driver: input.driver,
        limit: input.limit,
        strategy: 'broadcast',
      },
      { includeConfirmToken, routePrefix: '[提示词注入] ' },
    )
  }
  async sendProtocolChat(id: string, input: ProtocolSendChat) {
    const a = this.registry.get(id)
    if (a.driver !== 'protocol') throw new Error('仅 Protocol 驱动支持此操作')
    if (a.connection === 'auth_required') throw new Error('该账号需要重新登录后才能发送消息')
    return this.protocol.sendChatMessage(id, input)
  }
  async protocolCancelChat(id: string, sessionId?: string) {
    const a = this.registry.get(id)
    if (a.driver !== 'protocol') throw new Error('仅 Protocol 驱动支持此操作')
    return this.protocol.cancelChat(id, sessionId)
  }
  async protocolMedia(id: string, refPath: string, mimeHint?: string) {
    const a = this.registry.get(id)
    if (a.driver !== 'protocol') throw new Error('仅 Protocol 驱动支持此操作')
    return this.protocol.fetchMedia(id, refPath, mimeHint)
  }
  async protocolBrowserTasks(id: string) {
    const a = this.registry.get(id)
    if (a.driver !== 'protocol') throw new Error('仅 Protocol 驱动支持此操作')
    return this.protocol.listBrowserTasks(id)
  }
  async protocolBrowserPreview(id: string, taskId: string, sha256Hex: string) {
    const a = this.registry.get(id)
    if (a.driver !== 'protocol') throw new Error('仅 Protocol 驱动支持此操作')
    return this.protocol.fetchBrowserPreview(id, taskId, sha256Hex)
  }
  async protocolConnectors(id: string, mode: 'swr' | 'live' = 'live') {
    const a = this.registry.get(id)
    if (a.driver !== 'protocol') throw new Error('仅 Protocol 驱动支持此操作')
    return this.protocol.listConnectors(id, mode)
  }
  async protocolConnectorDetail(id: string, connectorId: string) {
    const a = this.registry.get(id)
    if (a.driver !== 'protocol') throw new Error('仅 Protocol 驱动支持此操作')
    return this.protocol.getConnectorDetail(id, connectorId)
  }
  async protocolConnectConnector(
    id: string,
    connectorId: string,
    input: ProtocolConnectorConnectRequest,
  ) {
    const a = this.registry.get(id)
    if (a.driver !== 'protocol') throw new Error('仅 Protocol 驱动支持此操作')
    return this.protocol.connectConnector(id, connectorId, input)
  }
  async protocolReconnectConnector(
    id: string,
    connectorId: string,
    input: ProtocolConnectorReconnectRequest,
  ) {
    const a = this.registry.get(id)
    if (a.driver !== 'protocol') throw new Error('仅 Protocol 驱动支持此操作')
    return this.protocol.reconnectConnector(id, connectorId, input)
  }
  async protocolDisconnectConnector(
    id: string,
    connectorId: string,
    input: ProtocolConnectorDisconnectRequest,
  ) {
    const a = this.registry.get(id)
    if (a.driver !== 'protocol') throw new Error('仅 Protocol 驱动支持此操作')
    return this.protocol.disconnectConnector(id, connectorId, input)
  }
  async protocolCustomConnectors(id: string) {
    const a = this.registry.get(id)
    if (a.driver !== 'protocol') throw new Error('仅 Protocol 驱动支持此操作')
    return this.protocol.listCustomConnectors(id)
  }
  async protocolRegisterCustomConnector(
    id: string,
    input: ProtocolCustomConnectorRegisterRequest,
  ) {
    const a = this.registry.get(id)
    if (a.driver !== 'protocol') throw new Error('仅 Protocol 驱动支持此操作')
    return this.protocol.registerCustomConnector(id, input)
  }
  async protocolDeleteCustomConnector(id: string, connectorId: string) {
    const a = this.registry.get(id)
    if (a.driver !== 'protocol') throw new Error('仅 Protocol 驱动支持此操作')
    return this.protocol.deleteCustomConnector(id, connectorId)
  }
  private requireProtocolDriver(id: string) {
    const a = this.registry.get(id)
    if (a.driver !== 'protocol') throw new Error('仅 Protocol 驱动支持此操作')
    return a
  }
  async protocolPeersOverview(id: string) {
    this.requireProtocolDriver(id)
    return this.protocol.getPeersOverview(id)
  }
  async protocolCreatePeerInvite(id: string, input: PeerCreateInviteRequest = {}) {
    this.requireProtocolDriver(id)
    return this.protocol.createPeerInvite(id, input.note)
  }
  async protocolAcceptPeerInvite(id: string, input: PeerAcceptInviteRequest) {
    this.requireProtocolDriver(id)
    return this.protocol.acceptPeerInvite(id, input)
  }
  async protocolAcceptPeerInbox(id: string, deliveryId: string) {
    this.requireProtocolDriver(id)
    return this.protocol.acceptPeerInbox(id, deliveryId)
  }
  async protocolDeclinePeerInbox(id: string, deliveryId: string) {
    this.requireProtocolDriver(id)
    return this.protocol.declinePeerInbox(id, deliveryId)
  }
  async protocolConfirmPeerRequest(id: string, relationshipGenerationId: string) {
    this.requireProtocolDriver(id)
    return this.protocol.confirmPeerRequest(id, relationshipGenerationId)
  }
  async protocolDisconnectPeer(id: string, input: PeerDisconnectRequest) {
    this.requireProtocolDriver(id)
    return this.protocol.disconnectPeer(id, input)
  }
  async groupPeersMatrix(
    groupId: string,
    rows: { accountId: string; museId: string | null }[],
  ): Promise<GroupPeersMatrix> {
    const accounts = rows.map(row => this.registry.get(row.accountId))
    const { overviews, overviewErrors } = await this.readPeerOverviews(accounts)
    const members: GroupPeerMemberStatus[] = accounts.map((account, index) => {
      const { accountId, name, connection } = account
      const status = overviews.get(accountId)?.status
      const failed = overviewErrors.has(accountId)
      return {
        accountId,
        accountName: name,
        connection,
        museId: status?.museId ?? rows[index].museId,
        supported: status?.supported ?? false,
        availability: status?.availability ?? (failed ? 'error' : 'offline'),
        peerCount: status?.peerCount ?? 0,
        pendingCount: (status?.inboxCount ?? 0) + (status?.requestCount ?? 0),
        // Never return bridge errors or invitations, which may contain credentials.
        error: failed ? '读取 Muse Network 状态失败' : null,
      }
    })
    const edges: GroupPeerEdge[] = []
    for (const [index, a] of members.entries()) {
      for (const b of members.slice(index + 1)) {
        const ovA = overviews.get(a.accountId)
        const ovB = overviews.get(b.accountId)
        let status: GroupPeerEdge['status']
        if (a.connection !== 'online' || b.connection !== 'online') status = 'offline'
        else if (a.error || b.error) status = 'error'
        else if (!a.supported || !b.supported) status = 'unsupported'
        else if (pairIsConnected(ovA, ovB, a.museId, b.museId)) status = 'connected'
        else if (hasPendingPeer(ovA, b) || hasPendingPeer(ovB, a)) status = 'pending'
        else status = 'disconnected'
        edges.push({
          accountAId: a.accountId,
          accountAName: a.accountName,
          museAId: a.museId,
          accountBId: b.accountId,
          accountBName: b.accountName,
          museBId: b.museId,
          status,
        })
      }
    }
    return {
      groupId,
      driver: 'protocol',
      members,
      edges,
      connectedPairs: edges.filter(edge => edge.status === 'connected').length,
      totalPairs: edges.length,
      syncedAt: now(),
    }
  }

  private async readPeerOverviews(accounts: Account[]) {
    const overviews = new Map<string, PeerAccountOverview>()
    const overviewErrors = new Map<string, string>()
    await Promise.all(
      accounts
        .filter((account) => account.connection === 'online')
        .map(async (account) => {
          try {
            overviews.set(account.accountId, await this.protocol.getPeersOverview(account.accountId))
          } catch (error) {
            overviewErrors.set(
              account.accountId,
              error instanceof Error ? error.message : '读取 Muse Network 状态失败',
            )
          }
        }),
    )
    return { overviews, overviewErrors }
  }

  async autoMeshPeers(accountIds: string[]): Promise<PeerAutoMeshResponse> {
    const unique = [...new Set(accountIds.map((item) => item.trim()).filter(Boolean))]
    if (unique.length < 2) throw new Error('请至少选择 2 个 Protocol 账号进行一键互联')
    if (unique.length > 20) throw new Error('一键互联最多选择 20 个账号')
    const accounts = unique.map((id) => {
      const account = this.registry.get(id)
      if (account.driver !== 'protocol') throw new Error('仅 Protocol 驱动支持此操作')
      return account
    })
    const { overviews, overviewErrors } = await this.readPeerOverviews(accounts)
    const pairs: PeerAutoMeshPairResult[] = []
    for (let i = 0; i < accounts.length; i++) {
      for (let j = i + 1; j < accounts.length; j++) {
        const a = accounts[i]
        const b = accounts[j]
        const base: PeerAutoMeshPairResult = {
          accountAId: a.accountId,
          accountAName: a.name,
          museAId: overviews.get(a.accountId)?.status.museId ?? null,
          accountBId: b.accountId,
          accountBName: b.name,
          museBId: overviews.get(b.accountId)?.status.museId ?? null,
          status: 'failed',
          message: '',
        }
        try {
          if (a.connection !== 'online' || b.connection !== 'online') {
            const offline = [a, b]
              .filter((item) => item.connection !== 'online')
              .map((item) => item.name)
            pairs.push({
              ...base,
              status: 'failed',
              message: `账号未在线（${offline.join('、')}），无法发起互联`,
            })
            continue
          }
          const overviewError = overviewErrors.get(a.accountId) ?? overviewErrors.get(b.accountId)
          if (overviewError) {
            pairs.push({
              ...base,
              status: 'failed',
              message: `读取 Muse Network 状态失败：${overviewError}`,
            })
            continue
          }
          pairs.push(await this.meshPeerPair(a, b, overviews, base))
        } catch (error) {
          const message = error instanceof Error ? error.message : '未知错误'
          pairs.push({ ...base, status: 'failed', message: `互联失败：${message}` })
        }
      }
    }
    const connected = pairs.filter(
      (pair) => pair.status === 'connected' || pair.status === 'already_connected',
    ).length
    const pending = pairs.filter(
      (pair) => pair.status === 'pending_confirmation' || pair.status === 'pending_accept',
    ).length
    const failed = pairs.filter((pair) => pair.status === 'failed').length
    return {
      ok: failed === 0,
      totalPairs: pairs.length,
      connected,
      pending,
      failed,
      pairs,
      generatedAt: now(),
    }
  }
  private async meshPeerPair(
    a: Account,
    b: Account,
    overviews: Map<string, PeerAccountOverview>,
    base: PeerAutoMeshPairResult,
  ): Promise<PeerAutoMeshPairResult> {
    let ovA = overviews.get(a.accountId)
    let ovB = overviews.get(b.accountId)
    const refresh = async () => {
      const [nextA, nextB] = await Promise.all([
        this.protocol.getPeersOverview(a.accountId),
        this.protocol.getPeersOverview(b.accountId),
      ])
      ovA = nextA
      ovB = nextB
      overviews.set(a.accountId, nextA)
      overviews.set(b.accountId, nextB)
    }
    const museA = ovA?.status.museId ?? base.museAId ?? null
    const museB = ovB?.status.museId ?? base.museBId ?? null
    if (pairIsConnected(ovA, ovB, museA, museB)) {
      return {
        ...base,
        museAId: museA,
        museBId: museB,
        status: 'already_connected',
        message: '双方已建立 Muse Network 互联',
      }
    }
    const invite = await this.protocol.createPeerInvite(
      a.accountId,
      `Auto-Mesh · ${a.name} ↔ ${b.name}`,
    )
    const inviteToken = peerInviteToken(invite)
    const accepted = await this.protocol.acceptPeerInvite(b.accountId, {
      ...(invite.link ? { inviteLink: invite.link } : {}),
      ...(inviteToken ? { token: inviteToken } : {}),
      inviteId: invite.inviteId,
    })
    if (!accepted.ok) throw new Error('对方账号未能接受邀请')
    const inviteFields: Partial<PeerAutoMeshPairResult> = {
      inviteId: invite.inviteId,
      ...(invite.link ? { inviteLink: invite.link } : {}),
      ...(inviteToken ? { inviteToken } : {}),
    }
    let sasCode: string | null = null
    let stagnant = 0
    for (let step = 0; step < 7; step++) {
      await refresh()
      if (pairIsConnected(ovA, ovB, museA, museB)) {
        return {
          ...base,
          museAId: museA,
          museBId: museB,
          ...inviteFields,
          ...(sasCode ? { sasCode } : {}),
          status: 'connected',
          message: '已自动完成邀请、接受与关系确认，互联已生效',
        }
      }
      const sides: Array<{
        account: Account
        overview: PeerAccountOverview | undefined
        otherMuseId: string | null
        otherName: string
      }> = [
        { account: a, overview: ovA, otherMuseId: museB, otherName: b.name },
        { account: b, overview: ovB, otherMuseId: museA, otherName: a.name },
      ]
      let progressed = false
      for (const side of sides) {
        const request = findPeerRequest(side.overview, side.otherMuseId, side.otherName)
        if (!request) continue
        const confirmed = await this.protocol.confirmPeerRequest(
          side.account.accountId,
          request.relationshipGenerationId,
        )
        if (confirmed.sasCode) sasCode = confirmed.sasCode
        else if (request.sasCode) sasCode = request.sasCode
        progressed = true
        break
      }
      if (progressed) continue
      for (const side of sides) {
        const item = findPeerInbox(
          side.overview,
          invite.inviteId,
          side.otherMuseId,
          side.otherName,
        )
        if (!item) continue
        await this.protocol.acceptPeerInbox(side.account.accountId, item.deliveryId)
        progressed = true
        break
      }
      if (progressed) continue
      if (stagnant === 0 && step < 5) {
        stagnant += 1
        await new Promise((resolve) => setTimeout(resolve, 300))
        continue
      }
      break
    }
    const pendingRequest =
      findPeerRequest(ovA, museB, b.name) ?? findPeerRequest(ovB, museA, a.name)
    if (pendingRequest?.sasCode && !sasCode) sasCode = pendingRequest.sasCode
    if (pendingRequest) {
      return {
        ...base,
        museAId: museA,
        museBId: museB,
        ...inviteFields,
        ...(sasCode ? { sasCode } : {}),
        status: 'pending_confirmation',
        message: '已发起关系确认，等待双方确认 SAS 码后生效',
      }
    }
    return {
      ...base,
      museAId: museA,
      museBId: museB,
      ...inviteFields,
      ...(sasCode ? { sasCode } : {}),
      status: 'pending_accept',
      message: '邀请已送达，等待对方账号在收件箱中接受',
    }
  }
  async dispatchApiStatus(): Promise<DispatchApiStatus> {
    const hash = await this.prefs.vault.get('dispatch-api-key-hash')
    const createdAt = (await this.prefs.vault.get('dispatch-api-key-at')) ?? null
    return {
      enabled: Boolean(hash),
      createdAt: hash ? createdAt : null,
      endpoint: '/api/dispatch/submit',
      previewEndpoint: '/api/batches/preview',
      dispatchEndpoint: '/api/batches/dispatch',
      statusEndpointTemplate: '/api/batches/:id',
    }
  }
  async issueDispatchApiKey(): Promise<DispatchApiTokenResponse> {
    const token = 'md_' + randomBytes(24).toString('hex')
    const hash = createHash('sha256').update(token).digest('hex')
    const createdAt = now()
    await this.prefs.vault.set('dispatch-api-key-hash', hash)
    await this.prefs.vault.set('dispatch-api-key-at', createdAt)
    return { token, createdAt, endpoint: '/api/dispatch/submit' }
  }
  async revokeDispatchApiKey(): Promise<{ ok: boolean }> {
    await this.prefs.vault.delete('dispatch-api-key-hash')
    await this.prefs.vault.delete('dispatch-api-key-at')
    return { ok: true }
  }
  async verifyDispatchApiKey(authHeader?: string, xApiKey?: string): Promise<boolean> {
    const stored = await this.prefs.vault.get('dispatch-api-key-hash')
    if (!stored) return false
    const raw =
      (xApiKey && xApiKey.trim()) ||
      (authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : '')
    if (!raw) return false
    const incoming = createHash('sha256').update(raw).digest('hex')
    const a = Buffer.from(stored, 'utf8')
    const b = Buffer.from(incoming, 'utf8')
    return a.length === b.length && timingSafeEqual(a, b)
  }
  async submitExternalDispatch(
    authHeader: string | undefined,
    xApiKey: string | undefined,
    input: DispatchSubmitRequest,
  ): Promise<DispatchSubmitResponse> {
    const ok = await this.verifyDispatchApiKey(authHeader, xApiKey)
    if (!ok) throw new Error('分发 API Key 无效或未启用')
    const { dryRun, ...previewReq } = input
    const preview = await this.dispatch.previewBatch(previewReq, {
      includeConfirmToken: true,
      routePrefix: '[API] ',
    })
    if (dryRun) {
      return { dryRun: true, batch: preview, statusUrl: '/api/batches/' + preview.id }
    }
    const dispatched = await this.dispatch.dispatchBatch(preview.id, preview.confirmToken)
    return { dryRun: false, batch: dispatched, statusUrl: '/api/batches/' + dispatched.id }
  }
  async importMuseCookie(id: string, input: ImportMuseCookie) {
    const a = this.registry.get(id)
    if (a.driver !== 'protocol') throw new Error('仅 Protocol 驱动支持此操作')
    const info = await this.protocol.importCookie(id, input, 'manual')
    this.cancelRetry(id)
    await this.journal.ingest({
      ...eventBase(id),
      kind: 'connection',
      connection: 'online',
      freshness: 'reconciled',
    })
    this.dispatch.pump()
    return { account: this.registry.get(id), protocol: info }
  }
  async updateAccountProxy(id: string, update: AccountProxyUpdate) {
    const a = this.registry.get(id)
    if (a.driver !== 'protocol') throw new Error('仅 Protocol 驱动支持此操作')
    return this.protocol.updateAccountProxy(id, update)
  }
  async getSystemCapabilities(): Promise<SystemCapabilities> {
    const platform =
      process.platform === 'win32' || process.platform === 'darwin' || process.platform === 'linux'
        ? process.platform
        : 'other'
    const vaultInfo = this.prefs.vault.status
      ? await this.prefs.vault.status()
      : {
          backend: 'memory' as const,
          label: '本地安全存储',
          securityLevel: 'memory' as const,
          available: true,
        }
    const browserCaps = this.protocol.browser.getCapabilities()
    const pyInfo = detectPythonRuntime()
    const startupBackend =
      platform === 'win32'
        ? 'windows-startup'
        : platform === 'darwin'
          ? 'macos-launchd'
          : platform === 'linux'
            ? 'linux-systemd-user'
            : 'unsupported'
    return {
      platform,
      arch: process.arch,
      nodeVersion: process.version,
      vault: vaultInfo,
      browser: {
        guiAvailable: browserCaps.guiAvailable,
        installed: browserCaps.installed,
        interactiveLogin: browserCaps.interactiveLogin,
        headlessRefresh: browserCaps.headlessRefresh,
        reason: browserCaps.reason,
        candidates: browserCaps.candidates.map((c) => ({ kind: c.kind, label: c.label })),
      },
      python: {
        available: pyInfo.available,
        source: pyInfo.source,
      },
      startup: {
        backend: startupBackend,
        supported: startupBackend !== 'unsupported',
      },
    }
  }
  async startBrowserLogin(id: string, browser: BrowserChoice = 'auto') {
    const a = this.registry.get(id)
    if (a.driver !== 'protocol') throw new Error('仅 Protocol 驱动支持此操作')
    const info = await this.protocol.getAccountInfo(id)
    const eff = await this.proxyPrefs.resolveEffective(info.proxyMode, id)
    return this.protocol.browser.startLogin(id, browser, eff.proxyUrl, async (cookie, expiresAt) => {
      await this.protocol.importCookie(id, { cookie }, 'browser', expiresAt)
      this.cancelRetry(id)
      await this.journal.ingest({
        ...eventBase(id),
        kind: 'connection',
        connection: 'online',
        freshness: 'reconciled',
      })
      this.dispatch.pump()
    })
  }
  async cancelBrowserLogin(id: string) {
    const a = this.registry.get(id)
    if (a.driver !== 'protocol') throw new Error('仅 Protocol 驱动支持此操作')
    await this.protocol.browser.cancelLogin(id)
    return this.protocol.getAccountInfo(id)
  }
  async refreshProtocolAuth(id: string) {
    const a = this.registry.get(id)
    if (a.driver !== 'protocol') throw new Error('仅 Protocol 驱动支持此操作')
    const info = await this.protocol.getAccountInfo(id)
    if (!info.hasProfile) {
      throw new Error('该账号尚未通过独立浏览器登录，请先执行一次一键浏览器登录或手动导入 Cookie')
    }
    const eff = await this.proxyPrefs.resolveEffective(info.proxyMode, id)
    const refreshRes = await this.protocol.browser.headlessRefresh(
      id,
      eff.proxyUrl,
      async (cookie, expiresAt) => {
        await this.protocol.importCookie(id, { cookie }, 'browser', expiresAt)
        this.cancelRetry(id)
      },
    )
    if (refreshRes.status !== 'refreshed') {
      if (refreshRes.status === 'auth_expired') {
        await this.journal.ingest({
          ...eventBase(id),
          kind: 'connection',
          connection: 'auth_required',
          freshness: 'stale',
        })
        const caps = this.protocol.browser.getCapabilities()
        throw new Error(
          caps.interactiveLogin
            ? '静默续期未获取到有效登录态（可能遇到验证码或已登出），请使用一键浏览器手动重登'
            : '静默续期未获取到有效登录态，请通过「手动粘贴 Cookie」重新导入登录态',
        )
      }
      if (refreshRes.status === 'cooldown') {
        throw new Error('静默续期冷却中，请稍后再试或直接手动粘贴 Cookie')
      }
      if (refreshRes.status === 'busy') {
        throw new Error('该账号正在登录或续期中，请稍候')
      }
      if (refreshRes.status === 'unsupported') {
        throw new Error(`当前环境不支持浏览器静默续期（${refreshRes.reason}），请手动粘贴 Cookie`)
      }
      if (refreshRes.status === 'no_profile') {
        throw new Error('该账号尚未通过独立浏览器登录，请先一键登录或手动粘贴 Cookie')
      }
      throw new Error(`静默续期网络异常：${refreshRes.reason}`)
    }
    await this.journal.ingest({
      ...eventBase(id),
      kind: 'connection',
      connection: 'online',
      freshness: 'reconciled',
    })
    this.dispatch.pump()
    return { account: this.registry.get(id), protocol: await this.protocol.getAccountInfo(id) }
  }
  async restoreAuth(id: string) {
    const a = this.registry.get(id)
    if (a.driver === 'mock') {
      await this.listen(a)
      await this.reconcile(id, true)
      await this.journal.ingest({
        ...eventBase(id),
        kind: 'connection',
        connection: 'online',
        freshness: 'live',
      })
    } else if (a.driver === 'connector') {
      if (!(await this.connector.hasToken(id))) {
        throw new Error('请先签发新的 Connector 令牌并完成客户端握手')
      }
      await this.journal.ingest({
        ...eventBase(id),
        kind: 'connection',
        connection: 'unavailable',
        freshness: 'unknown',
      })
    } else {
      return this.connectProtocol(id)
    }
    this.dispatch.pump()
    return this.registry.get(id)
  }
  async removeAccount(id: string) {
    const a = this.registry.get(id)
    if (['running', 'dispatching', 'queued', 'waiting_approval', 'delivery_uncertain'].includes(a.execution)) {
      throw new Error('账号存在进行中、待审批或待核查任务，无法删除')
    }
    this.cancelRetry(id)
    this.subscriptions.get(id)?.abort()
    this.subscriptions.delete(id)
    this.beats.delete(id)
    this.connectorSeen.delete(id)
    this.hub.clearStream(id)
    await this.registry.drivers[a.driver].disconnect(id).catch(() => {})
    await this.connector.revokeToken(id).catch(() => {})
    await this.protocol.cleanupAccount(id).catch(() => {})
    await this.db.write(() => {
      this.db.run('DELETE FROM protocol_attempts WHERE accountId=?', id)
      this.db.run('DELETE FROM protocol_accounts WHERE accountId=?', id)
      this.db.run('DELETE FROM connector_outbox WHERE accountId=?', id)
      this.db.run('DELETE FROM connector_events WHERE accountId=?', id)
      this.db.run('DELETE FROM connector_meta WHERE accountId=?', id)
      this.db.run('DELETE FROM connector_task_extras WHERE accountId=?', id)
      this.db.run('DELETE FROM batch_assignments WHERE accountId=?', id)
      this.db.run(
        'DELETE FROM dispatch_attempts WHERE taskId IN (SELECT id FROM tasks WHERE accountId=?)',
        id,
      )
      this.db.run(
        'DELETE FROM artifacts WHERE taskId IN (SELECT id FROM tasks WHERE accountId=?)',
        id,
      )
      this.db.run(
        'DELETE FROM task_digests WHERE taskId IN (SELECT id FROM tasks WHERE accountId=?)',
        id,
      )
      this.db.run('DELETE FROM approvals WHERE accountId=?', id)
      this.db.run('DELETE FROM events WHERE accountId=?', id)
      this.db.run('DELETE FROM sync_cursors WHERE accountId=?', id)
      this.db.run('DELETE FROM daily_digests WHERE accountId=?', id)
      this.db.run('UPDATE account_state SET taskId=NULL WHERE accountId=?', id)
      this.db.run('DELETE FROM tasks WHERE accountId=?', id)
      this.db.run('DELETE FROM account_state WHERE accountId=?', id)
      this.db.run('DELETE FROM accounts WHERE accountId=?', id)
      this.groups.removeAccountFromGroups(id)
      this.db.afterCommit(this.hub.snapshot)
    }, true)
    return { ok: true }
  }
  async clearMockAccounts() {
    const mocks = this.registry.list().filter((a) => a.driver === 'mock')
    for (const a of mocks) {
      const pendingRetry = this.retryTimers.get(a.accountId)
      if (pendingRetry) {
        clearTimeout(pendingRetry)
        this.timers.delete(pendingRetry)
        this.retryTimers.delete(a.accountId)
      }
      this.subscriptions.get(a.accountId)?.abort()
      this.subscriptions.delete(a.accountId)
      this.beats.delete(a.accountId)
      this.hub.clearStream(a.accountId)
      await this.mock.disconnect(a.accountId).catch(() => {})
    }
    const removed = await this.db.write(() => {
      const ids = this.db
        .all<{ accountId: string }>("SELECT accountId FROM accounts WHERE driver='mock'")
        .map((r) => r.accountId)
      if (!ids.length) return 0
      const mockTaskFilter = "SELECT id FROM tasks WHERE accountId IN (SELECT accountId FROM accounts WHERE driver='mock')"
      const mockAcctFilter = "SELECT accountId FROM accounts WHERE driver='mock'"
      this.db.run(`DELETE FROM batch_assignments WHERE accountId IN (${mockAcctFilter})`)
      this.db.run(`DELETE FROM dispatch_attempts WHERE taskId IN (${mockTaskFilter})`)
      this.db.run(`DELETE FROM artifacts WHERE taskId IN (${mockTaskFilter})`)
      this.db.run(`DELETE FROM task_digests WHERE taskId IN (${mockTaskFilter})`)
      this.db.run(`DELETE FROM approvals WHERE accountId IN (${mockAcctFilter})`)
      this.db.run(`DELETE FROM events WHERE accountId IN (${mockAcctFilter})`)
      this.db.run(`DELETE FROM sync_cursors WHERE accountId IN (${mockAcctFilter})`)
      this.db.run(`DELETE FROM daily_digests WHERE accountId IN (${mockAcctFilter})`)
      this.db.run(`UPDATE account_state SET taskId=NULL WHERE accountId IN (${mockAcctFilter})`)
      this.db.run(`DELETE FROM tasks WHERE accountId IN (${mockAcctFilter})`)
      this.db.run(`DELETE FROM account_state WHERE accountId IN (${mockAcctFilter})`)
      for (const mockAccountId of ids) this.groups.removeAccountFromGroups(mockAccountId)
      this.db.run("DELETE FROM accounts WHERE driver='mock'")
      // Remove orphaned mock-only batches that have no remaining tasks
      this.db.run(
        `DELETE FROM batch_summaries WHERE batchId IN (
          SELECT id FROM batches WHERE id NOT IN (SELECT DISTINCT batchId FROM tasks)
        )`,
      )
      this.db.run(
        `DELETE FROM batch_confirmations WHERE batchId IN (
          SELECT id FROM batches WHERE id NOT IN (SELECT DISTINCT batchId FROM tasks)
        )`,
      )
      this.db.run(
        'DELETE FROM batches WHERE id NOT IN (SELECT DISTINCT batchId FROM tasks)',
      )
      this.db.afterCommit(this.hub.snapshot)
      this.db.afterCommit(this.hub.approvals)
      this.db.afterCommit(() => this.hub.emit({ type: 'refresh', resource: 'batches' }))
      this.db.afterCommit(() => this.hub.emit({ type: 'refresh', resource: 'daily' }))
      return ids.length
    }, true)
    return { ok: true, removed }
  }
  async issueConnectorToken(id: string) {
    const a = this.registry.get(id)
    if (a.driver !== 'connector') throw new Error('仅 Connector 驱动支持此操作')
    const token = await this.connector.issueToken(id)
    // Issuing a token does NOT mark the account online; wait for first authenticated handshake.
    await this.journal.ingest({
      ...eventBase(id),
      kind: 'connection',
      connection: 'unavailable',
      freshness: 'unknown',
    })
    return {
      accountId: id,
      token,
      pullUrl: `/api/connector/${id}/pull-task`,
      reportUrl: `/api/connector/${id}/report`,
    }
  }
  private async touchConnectorPresence(id: string, seenAt: number) {
    const current = this.registry.get(id)
    if (current.connection === 'online' && current.syncedAt && seenAt - Date.parse(current.syncedAt) < 10_000)
      return
    const wasOffline = current.connection !== 'online'
    await this.db.write(() => {
      const fresh = this.registry.get(id)
      if (fresh.connection !== 'online') {
        this.journal.append({
          ...eventBase(id),
          kind: 'connection',
          connection: 'online',
          freshness: 'reconciled',
        })
      } else {
        this.db.run('UPDATE account_state SET syncedAt=? WHERE accountId=?', now(), id)
      }
    }, true)
    if (wasOffline) this.dispatch.pump()
  }

  async connectorPull(
    id: string,
    authHeader: string | undefined,
    waitSec = 0,
    signal?: AbortSignal,
  ) {
    const a = this.registry.get(id)
    if (a.driver !== 'connector') throw new Error('仅 Connector 驱动支持此操作')
    if (a.connection === 'auth_required' || !(await this.connector.verifyToken(id, authHeader)))
      throw new Error('Connector 令牌无效')
    const seenAt = Date.now()
    this.connectorSeen.set(id, seenAt)
    const wait = Math.max(0, Math.min(25, Number.isFinite(waitSec) ? waitSec : 0))
    if (wait > 0) {
      // Bring the account online before blocking so the dispatcher can target it.
      await this.touchConnectorPresence(id, seenAt)
      const next = await this.connector.pullNextWait(id, wait, signal)
      if (signal?.aborted) return { task: null }
      this.connectorSeen.set(id, Date.now())
      if (next) {
        await this.db.write(() => {
          const current = this.registry.get(id)
          if (current.connection !== 'online') {
            this.journal.append({
              ...eventBase(id),
              kind: 'connection',
              connection: 'online',
              freshness: 'reconciled',
            })
          } else {
            this.db.run('UPDATE account_state SET syncedAt=? WHERE accountId=?', now(), id)
          }
          this.journal.append({
            ...eventBase(id),
            taskId: next.taskId,
            kind: 'step',
            step: `Connector 已领取任务（第 ${next.attempts} 次租约）`,
          })
        }, true)
      } else {
        const current = this.registry.get(id)
        if (
          current.connection === 'online' &&
          (!current.syncedAt || Date.now() - Date.parse(current.syncedAt) >= 10_000)
        ) {
          await this.db.write(() => {
            this.db.run('UPDATE account_state SET syncedAt=? WHERE accountId=?', now(), id)
          }, true)
        }
      }
      return { task: next }
    }
    // pullNext starts an urgent lease transaction even when the outbox is empty.
    // A positive read still goes through its atomic lease/reclaim check.
    const available = this.db.one(
      `SELECT 1 FROM connector_outbox WHERE accountId=? AND
       (state='available' OR (state='leased' AND leaseExpiresAt<=?)) LIMIT 1`,
      id,
      new Date(seenAt).toISOString(),
    )
    const next = available ? await this.connector.pullNext(id) : null
    if (!next && a.connection === 'online' && a.syncedAt && seenAt - Date.parse(a.syncedAt) < 10_000)
      return { task: null }
    // Avoid WAL/SSE event storm on idle polls: only write a durable connection event on state change!
    await this.db.write(() => {
      if (a.connection !== 'online') {
        this.journal.append({
          ...eventBase(id),
          kind: 'connection',
          connection: 'online',
          freshness: 'reconciled',
        })
      } else {
        this.db.run('UPDATE account_state SET syncedAt=? WHERE accountId=?', now(), id)
      }
      if (next) {
        this.journal.append({
          ...eventBase(id),
          taskId: next.taskId,
          kind: 'step',
          step: `Connector 已领取任务（第 ${next.attempts} 次租约）`,
        })
      }
    }, true)
    if (a.connection !== 'online') this.dispatch.pump()
    return { task: next }
  }

  async connectorHeartbeat(
    id: string,
    authHeader: string | undefined,
    input: ConnectorHeartbeatRequest,
  ): Promise<ConnectorHeartbeatResponse> {
    const a = this.registry.get(id)
    if (a.driver !== 'connector') throw new Error('仅 Connector 驱动支持此操作')
    if (a.connection === 'auth_required' || !(await this.connector.verifyToken(id, authHeader)))
      throw new Error('Connector 令牌无效')
    this.connectorSeen.set(id, Date.now())
    const result = await this.db.write(() => {
      const at = now()
      this.connector.recordMetaInTx(id, input.worker, at)
      const current = this.registry.get(id)
      let becameOnline = false
      if (current.connection !== 'online') {
        becameOnline = true
        this.journal.append({
          ...eventBase(id),
          kind: 'connection',
          connection: 'online',
          freshness: 'reconciled',
        })
      } else {
        this.db.run('UPDATE account_state SET syncedAt=? WHERE accountId=?', at, id)
      }
      let leaseExpiresAt: string | undefined
      let taskId = input.taskId
      if (input.taskId && input.leaseId) {
        leaseExpiresAt = this.connector.renewLeaseInTx(id, input.taskId, input.leaseId, at)
      } else if (!taskId) {
        taskId = this.connector.activeTaskId(id)
      }
      const cancelRequested = taskId ? this.connector.isCancelRequested(taskId) : false
      return { leaseExpiresAt, taskId, cancelRequested, becameOnline }
    }, true)
    if (result.becameOnline) this.dispatch.pump()
    const delta = input.delta ?? ''
    if (delta.length > 0) {
      const taskId = result.taskId ?? input.taskId ?? ''
      this.hub.delta({ ...eventBase(id), taskId, kind: 'delta', text: delta })
    }
    return {
      ok: true,
      accountId: id,
      serverTime: now(),
      ...(result.leaseExpiresAt ? { leaseExpiresAt: result.leaseExpiresAt } : {}),
      cancelRequested: result.cancelRequested,
      ...(result.taskId ? { taskId: result.taskId } : {}),
    }
  }

  async connectorInfo(id: string): Promise<ConnectorAccountInfo> {
    const a = this.registry.get(id)
    if (a.driver !== 'connector') throw new Error('仅 Connector 驱动支持此操作')
    return this.connector.accountInfo(id, await this.connector.hasToken(id))
  }

  async revokeConnectorToken(id: string) {
    const a = this.registry.get(id)
    if (a.driver !== 'connector') throw new Error('仅 Connector 驱动支持此操作')
    await this.connector.revokeToken(id)
    this.connectorSeen.delete(id)
    await this.db.write(() => {
      this.journal.append({
        ...eventBase(id),
        kind: 'connection',
        connection: 'auth_required',
        freshness: 'stale',
      })
    }, true)
    return { ok: true as const, accountId: id }
  }

  async cancelConnectorTask(id: string, taskId?: string) {
    const a = this.registry.get(id)
    if (a.driver !== 'connector') throw new Error('仅 Connector 驱动支持此操作')
    const target = await this.db.write(() => {
      let target = taskId?.trim() || undefined
      if (!target) target = this.connector.activeTaskId(id)
      if (!target) throw new Error('当前没有可取消的活跃任务')
      const task = this.db.one<{ id: string }>(
        'SELECT id FROM tasks WHERE id=? AND accountId=?',
        target,
        id,
      )
      if (!task) throw new Error('任务不存在')
      this.connector.markCancelRequestedInTx(id, target, now())
      this.journal.append({
        ...eventBase(id),
        taskId: target,
        kind: 'step',
        step: '已请求取消 Connector 任务',
      })
      this.db.afterCommit(this.hub.snapshot)
      this.db.afterCommit(this.hub.batches)
      return target
    }, true)
    return { ok: true as const, accountId: id, taskId: target, cancelRequested: true as const }
  }

  async batchConnectorTokens(
    input: ConnectorBatchTokensRequest,
  ): Promise<ConnectorBatchTokensResponse> {
    const all = this.registry.list()
    const byId = new Map(all.map((a) => [a.accountId, a]))
    const skipped: string[] = []
    const candidates: Account[] = []
    if (input.accountIds?.length) {
      const seen = new Set<string>()
      for (const id of input.accountIds) {
        if (seen.has(id)) {
          skipped.push(id)
          continue
        }
        seen.add(id)
        const account = byId.get(id)
        if (!account || account.driver !== 'connector') {
          skipped.push(id)
          continue
        }
        candidates.push(account)
      }
    } else {
      candidates.push(...all.filter((a) => a.driver === 'connector'))
    }
    const rotate = input.rotateExisting ?? false
    const issued: ConnectorBatchTokensResponse['issued'] = []
    for (const account of candidates) {
      if (!rotate && (await this.connector.hasToken(account.accountId))) {
        skipped.push(account.accountId)
        continue
      }
      const token = await this.connector.issueToken(account.accountId)
      issued.push({ accountId: account.accountId, name: account.name, token })
    }
    if (issued.length) {
      await this.db.write(() => {
        for (const item of issued) {
          const current = this.registry.get(item.accountId)
          if (current.connection !== 'unavailable' || current.freshness !== 'unknown') {
            this.journal.append({
              ...eventBase(item.accountId),
              kind: 'connection',
              connection: 'unavailable',
              freshness: 'unknown',
            })
          }
        }
        this.db.afterCommit(this.hub.snapshot)
      }, true)
    }
    return { issued, skipped }
  }

  async connectorAttachment(id: string, authHeader: string | undefined, uploadId: string) {
    const a = this.registry.get(id)
    if (a.driver !== 'connector') throw new Error('仅 Connector 驱动支持此操作')
    if (a.connection === 'auth_required' || !(await this.connector.verifyToken(id, authHeader)))
      throw new Error('Connector 令牌无效')
    this.connectorSeen.set(id, Date.now())
    if (!this.connector.uploadBelongsToAccount(id, uploadId))
      throw new HttpError(403, '无权访问该附件')
    const [item] = this.uploads.resolveMany([uploadId])
    return item
  }

  async connectorReport(id: string, authHeader: string | undefined, report: ConnectorReport) {
    const a = this.registry.get(id)
    if (a.driver !== 'connector') throw new Error('仅 Connector 驱动支持此操作')
    if (a.connection === 'auth_required' || !(await this.connector.verifyToken(id, authHeader)))
      throw new Error('Connector 令牌无效')
    this.connectorSeen.set(id, Date.now())
    const ingested = await this.db.write(() => {
      // Validate task ownership BEFORE recording into connector_events (prevents poison logs)
      const task = this.db.one<Task>('SELECT * FROM tasks WHERE id=? AND accountId=?', report.taskId, id)
      if (!task) throw new Error('任务不存在')
      if (a.connection !== 'online') {
        this.journal.append({
          ...eventBase(id),
          kind: 'connection',
          connection: 'online',
          freshness: 'reconciled',
        })
      }
      const events = this.connector.recordReportInTx(id, report)
      for (const ev of events) this.journal.append(ev)
      // If task reaches terminal state, resolve any still-pending approval on that task cleanly
      if (report.status === 'completed' && !report.approval) {
        this.db.run(
          "UPDATE approvals SET status='approved' WHERE taskId=? AND accountId=? AND status='pending'",
          report.taskId,
          id,
        )
        this.db.afterCommit(this.hub.approvals)
      }
      const maxSeq =
        this.db.one<{ m: number }>('SELECT coalesce(max(seq),0) m FROM connector_events WHERE accountId=?', id)
          ?.m ?? 0
      this.journal.cursor(id, { conversationId: 'main', position: maxSeq })
      this.db.run('UPDATE account_state SET syncedAt=? WHERE accountId=?', now(), id)
      return events.length
    }, true)
    this.dispatch.pump()
    return { ok: true, ingested }
  }
  recentEvents(limit = 25): DurableEvent[] {
    const cap = Math.max(1, Math.min(100, limit))
    return this.db
      .all<{ payload: string }>('SELECT payload FROM events ORDER BY at DESC,rowid DESC LIMIT ?', cap)
      .map((r) => JSON.parse(r.payload) as DurableEvent)
  }
  private cursor(id: string, conversationId = 'main') {
    return this.db.one<SyncCursor>(
      'SELECT conversationId,position FROM sync_cursors WHERE accountId=? AND conversationId=?',
      id,
      conversationId,
    )
  }
  async reconcile(id: string, recovering = false) {
    if (this.closed || this.syncing.has(id)) return
    this.syncing.add(id)
    let hasProtocolSlot = false
    try {
      let account = this.registry.get(id)
      if (!recovering && account.connection !== 'online') return
      if (account.driver === 'protocol') {
        // Queue at most one job per account across overlapping ticks and reconnects.
        const queued = this.protocolSlots === 0
        if (!queued) this.protocolSlots--
        else await new Promise<void>((resolve) => this.protocolWaiters.push(resolve))
        hasProtocolSlot = true
        if (this.closed) return
        if (queued) {
          // Recheck eligibility after waiting for other accounts to finish.
          const current = this.registry.get(id)
          if (!recovering && current.connection !== 'online') return
          if (current.connection === 'auth_required' && account.connection !== 'auth_required') return
          account = current
        }
      } else if (account.connection === 'auth_required') return
      const driver = this.registry.drivers[account.driver]
      if (!driver.capabilities().historyReconciliation) return
      let convId = 'main'
      if (account.driver === 'protocol') {
        const activeSession = this.db.one<{ sessionId: string | null }>(
          `SELECT p.sessionId FROM protocol_attempts p JOIN tasks t ON t.id=p.taskId
           WHERE p.accountId=? AND t.execution IN ('dispatching','delivery_uncertain','running','waiting_approval')
           ORDER BY p.generation DESC, p.rowid DESC LIMIT 1`,
          id,
        )?.sessionId
        if (activeSession) convId = activeSession
      }
      const cursor = this.cursor(id, convId)
      let page
      try {
        page = await driver.reconcile(id, cursor)
      } catch (err) {
        // connectProtocol owns auth and retry handling during recovery.
        if (this.closed || account.driver !== 'protocol' || recovering) throw err
        if (err instanceof BridgeError && err.code === 'AUTH_EXPIRED') {
          this.cancelRetry(id)
          await this.journal.ingest({
            ...eventBase(id),
            kind: 'connection',
            connection: 'auth_required',
            freshness: 'stale',
          })
          return
        }
        if (isTransientBridgeError(err)) {
          const failures = (this.protocolFailures.get(id) ?? 0) + 1
          this.protocolFailures.set(id, failures)
          if (failures >= 3 && this.registry.get(id).connection === 'online') {
            await this.journal.ingest({
              ...eventBase(id),
              kind: 'connection',
              connection: 'unavailable',
              freshness: 'stale',
            })
            if (this.options.background !== false) this.retry(id, 0, 0)
          }
        }
        throw err
      }
      if (this.closed) return
      if (account.driver === 'protocol') this.protocolFailures.delete(id)
      if (
        !recovering &&
        !page.events.length &&
        Object.keys(page.receipts).length === 0 &&
        cursor?.conversationId === page.cursor.conversationId &&
        cursor?.position === page.cursor.position &&
        account.execution !== 'delivery_uncertain'
      ) {
        if (account.driver === 'protocol') {
          await this.db.write(() => {
            this.db.run('UPDATE account_state SET syncedAt=? WHERE accountId=?', now(), id)
            this.db.afterCommit(this.hub.snapshot)
          })
        }
        return
      }
      await this.db.write(
        () => {
          this.dispatch.reconcile(id, page)
          for (const event of page.events) {
            if (event.accountId !== id) throw new Error('错配账号')
            this.journal.append(event)
          }
          this.journal.cursor(id, page.cursor)
          if (recovering) {
            this.beats.delete(id)
            this.journal.append({
              ...eventBase(id),
              kind: 'connection',
              connection: 'online',
              freshness: 'reconciled',
            })
          } else this.db.run('UPDATE account_state SET syncedAt=? WHERE accountId=?', now(), id)
        },
        recovering ||
          Object.keys(page.receipts).length > 0 ||
          page.events.some((e) => e.kind === 'approval' || e.kind === 'execution'),
      )
      this.dispatch.pump()
    } finally {
      this.syncing.delete(id)
      if (hasProtocolSlot) {
        const next = this.protocolWaiters.shift()
        if (next) next()
        else this.protocolSlots++
      }
    }
  }
  private retry(id: string, attempt: number, delay: number, startup = false) {
    if (this.closed) return
    const prev = this.retryTimers.get(id)
    if (prev) {
      clearTimeout(prev)
      this.timers.delete(prev)
    }
    const timer = setTimeout(
      async () => {
        this.timers.delete(timer)
        this.retryTimers.delete(id)
        if (this.closed) return
        try {
          const account = this.registry.get(id)
          if (account.connection === 'auth_required') return
          if (account.driver === 'protocol') {
            if (account.connection !== 'online') await this.connectProtocol(id)
            return
          }
          await this.listen(account)
          await this.reconcile(id, true)
        } catch (err) {
          if (err instanceof Error && err.message === '账号不存在') return
          if (err instanceof BridgeError && err.code === 'AUTH_EXPIRED') return
          if (!startup || attempt < 4) this.retry(id, attempt + 1, 0, startup)
        }
      },
      delay + (startup && attempt === 0 ? 0 : backoff(attempt)),
    )
    this.timers.add(timer)
    this.retryTimers.set(id, timer)
  }
  async reconnect(id: string, stagger: number) {
    const a = this.registry.get(id)
    if (a.connection === 'auth_required' || a.driver !== 'mock') return
    this.subscriptions.get(id)?.abort()
    await this.mock.disconnect(id)
    await this.journal.ingest({
      ...eventBase(id),
      kind: 'connection',
      connection: 'reconnecting',
      freshness: 'stale',
    })
    if (!this.closed) this.retry(id, 0, stagger)
  }
  tick(time = Date.now()) {
    const sleep = this.gap.tick(time)
    const online = this.registry.list().filter((a) => a.connection === 'online')
    const fleet = online.filter((a) => a.driver === 'mock')
    this.tickCount++
    for (const [index, a] of fleet.entries()) {
      if (sleep) void this.reconnect(a.accountId, index * 120)
      else {
        this.beats.set(a.accountId, now())
        if (a.freshness === 'reconciled' && a.capabilities.liveEvents)
          void this.journal.ingest({
            ...eventBase(a.accountId),
            kind: 'connection',
            connection: 'online',
            freshness: 'live',
          })
        if (this.tickCount % 3 === index % 3)
          void this.reconcile(a.accountId).catch(() => this.reconnect(a.accountId, 0))
      }
    }
    // Protocol account reconciliation: active tasks poll every tick (5s); idle accounts probe staggered every ~60s
    const protocolAccounts = online.filter((a) => a.driver === 'protocol')
    for (const [index, a] of protocolAccounts.entries()) {
      const busy = ['running', 'waiting_approval', 'delivery_uncertain'].includes(a.execution)
      if (sleep || busy || this.tickCount % 12 === index % 12) {
        void this.reconcile(a.accountId).catch(() => {})
      }
    }
    // Connector timeout watchdog: mark silent connector accounts stale/unavailable
    for (const a of online) {
      if (a.driver !== 'connector') continue
      const lastMs =
        this.connectorSeen.get(a.accountId) ?? (a.syncedAt ? Date.parse(a.syncedAt) : 0)
      if (lastMs > 0 && time - lastMs > this.connectorTimeoutMs) {
        void this.journal
          .ingest({
            ...eventBase(a.accountId),
            kind: 'connection',
            connection: 'unavailable',
            freshness: 'stale',
          })
          .catch(() => {})
      }
    }
    if (!sleep && fleet.length && this.tickCount % 12 === 0)
      void this.reconnect(fleet[this.tickCount % fleet.length].accountId, 8000).catch(() => {})
    if (this.tickCount % 6 === 0) this.scheduler.tick(time)
    this.hub.snapshot()
  }
  approvals() {
    return this.db.all<Approval>('SELECT * FROM approvals ORDER BY createdAt DESC')
  }
  async decide(id: string, status: 'approved' | 'rejected') {
    const item = await this.db.write(() => {
      const item = this.db.one<Approval>("SELECT * FROM approvals WHERE id=? AND status='pending'", id)
      if (!item || this.registry.get(item.accountId).driver !== 'mock')
        throw new Error('只能模拟处理待审批项')
      item.status = status
      this.journal.append({
        ...eventBase(item.accountId),
        taskId: item.taskId,
        kind: 'approval',
        approval: item,
      })
      return item
    }, true)
    this.mock.resolve(item)
    return item
  }
  async close() {
    this.closed = true
    this.connector.abortAll()
    for (const group of this.groups.listGroups()) {
      if (group.activeRunId) {
        await this.groups.abortRun(group.id, { silent: true }).catch(() => {})
      }
    }
    for (const timer of this.timers) clearTimeout(timer)
    this.subscriptions.forEach((c) => c.abort())
    await this.dispatch.close()
    await this.protocol.close()
    this.prefs.vault.close?.()
    this.mock.close()
    this.hub.close()
    this.db.close()
  }
}
