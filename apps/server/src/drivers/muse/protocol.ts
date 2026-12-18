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
  ProtocolAccountInfo,
  ProtocolBrowserTask,
  ProtocolChatHistory,
  ProtocolSendChat,
  ProtocolSession,
  ProxyTestRequest,
  ProxyTestResult,
  SyncCursor,
  SyncResult,
} from '@muse/shared'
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

export class RealProtocolDriver implements MuseDriver {
  readonly bridge: BridgeTransport
  readonly browser: BrowserLoginManager
  private readonly uploads?: UploadStore
  private polls = new Map<
    string,
    { attempt: string; approvalsAt?: number; stepAt?: number; stepId?: string }
  >()
  private mediaCache = new Map<string, { buffer: Buffer; mime: string; at: number }>()

  constructor(
    readonly vault: Vault,
    readonly db: Store,
    readonly proxyPrefs: ProxyPreferences,
    dir: string,
    opts?: { bridge?: BridgeTransport; browser?: BrowserLoginManager; uploads?: UploadStore },
  ) {
    this.bridge = opts?.bridge ?? new BridgePool()
    this.browser = opts?.browser ?? new BrowserLoginManager(dir)
    this.uploads = opts?.uploads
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
      { accountId, cookies: normalized.header },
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

    return this.getAccountInfo(accountId)
  }

  async testProxy(req: ProxyTestRequest): Promise<ProxyTestResult> {
    let mode = req.mode ?? this.proxyPrefs.value.mode
    let proxyUrl = ''
    let proxyDisplay = '本地直连'

    if (req.accountId) {
      const row = this.getOrCreateRow(req.accountId)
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
      }>(proxyUrl, 'proxy.test', {}, 20_000)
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
    const { cookies, proxyUrl } = await this.getCredentials(accountId)
    const verified = await this.bridge.call<{
      ok: boolean
      vmId?: string | null
      remoteIdentity?: string | null
    }>(proxyUrl, 'account.verify', { accountId, cookies }, 35_000)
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
      { accountId: request.accountId, cookies, sessionId, limit: 1 },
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

    return { cookies, proxyUrl, sessionId, baselineSeq, nodeId: row.nodeId, upload }
  }

  private async sendOnce(
    request: DispatchRequest,
    prepared: Awaited<ReturnType<RealProtocolDriver['prepareDispatch']>>,
  ): Promise<DispatchReceipt> {
    const { cookies, proxyUrl, sessionId, baselineSeq, nodeId, upload } = prepared
    // 4. Strictly single-shot chat.send (ZERO automatic retry)
    await this.bridge.call<{ sent: boolean }>(
      proxyUrl,
      'chat.send',
      {
        accountId: request.accountId,
        cookies,
        sessionId,
        text: request.instruction,
        nodeId,
        ...upload.params,
      },
      upload.timeoutMs,
    )

    // 5. Verify delivery evidence in dedicated side-chat history
    for (let attempt = 0; attempt < 3; attempt++) {
      const hist = await this.bridge.call<{ events: BridgeHistoryEvent[]; maxSeq: number }>(
        proxyUrl,
        'chat.history',
        { accountId: request.accountId, cookies, sessionId, limit: 15 },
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
    const { cookies, proxyUrl } = await this.getCredentials(accountId)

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
      // Still probe VM health so stale accounts reconcile cleanly
      await this.bridge.call(proxyUrl, 'vm.health', { accountId, cookies }, 15_000)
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
    const hist = await this.bridge.call<{ events: BridgeHistoryEvent[]; maxSeq: number }>(
      proxyUrl,
      'chat.history',
      { accountId, cookies, sessionId, limit: 50 },
      20_000,
    )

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
        remote = await this.listApprovals(accountId, taskId, sessionId, proxyUrl, cookies)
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
    const { cookies, proxyUrl } = await this.getCredentials(accountId)
    const active = this.db.one<{ taskId: string; sessionId: string | null }>(
      `SELECT p.taskId, p.sessionId
       FROM protocol_attempts p
       JOIN tasks t ON t.id = p.taskId
       WHERE p.accountId = ? AND t.execution IN ('running','waiting_approval','delivery_uncertain')
       ORDER BY p.generation DESC LIMIT 1`,
      accountId,
    )
    if (!active?.sessionId) return []
    return this.listApprovals(accountId, active.taskId, active.sessionId, proxyUrl, cookies)
  }

  private async listApprovals(
    accountId: string,
    taskId: string,
    sessionId: string,
    proxyUrl: string,
    cookies: string,
  ): Promise<Approval[]> {
    const apRes = await this.bridge.call<{ approvals: BridgeApprovalItem[] }>(
      proxyUrl,
      'approvals.list',
      { accountId, cookies },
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

  async listSessions(accountId: string): Promise<{
    sessions: ProtocolSession[]
    activeSessionId: string | null
  }> {
    const { cookies, proxyUrl } = await this.getCredentials(accountId)
    const res = await this.bridge.call<{ sessions: ProtocolSession[] }>(
      proxyUrl,
      'sessions.list',
      { accountId, cookies },
      15_000,
    )
    const activeSessionId =
      this.db.one<{ sessionId: string | null }>(
        `SELECT p.sessionId FROM protocol_attempts p JOIN tasks t ON t.id=p.taskId
         WHERE p.accountId=? AND t.execution IN ('dispatching','delivery_uncertain','running','waiting_approval')
         ORDER BY p.generation DESC, p.rowid DESC LIMIT 1`,
        accountId,
      )?.sessionId ?? null
    const sessions = [...(res.sessions ?? [])].sort((a, b) => {
      if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1
      return b.updatedAtMs - a.updatedAtMs
    })
    return { sessions, activeSessionId }
  }

  async getChatHistory(
    accountId: string,
    sessionId?: string,
    limit = 40,
  ): Promise<ProtocolChatHistory> {
    const { cookies, proxyUrl } = await this.getCredentials(accountId)
    return this.bridge.call<ProtocolChatHistory>(
      proxyUrl,
      'chat.history',
      {
        accountId,
        cookies,
        ...(sessionId ? { sessionId } : {}),
        limit: Math.max(1, Math.min(100, limit)),
      },
      20_000,
    )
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
    const { cookies, proxyUrl } = await this.getCredentials(accountId)
    await this.bridge.call(
      proxyUrl,
      'chat.cancel',
      { accountId, cookies, ...(sessionId ? { sessionId } : {}) },
      15_000,
    )
    return { ok: true }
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
  ): Promise<{ buffer: Buffer; mime: string; size: number }> {
    const clean = refPath.trim()
    if (!clean || clean.includes('..') || clean.length > 1024) {
      throw new Error('非法的媒体文件路径')
    }
    const cacheKey = `media:${accountId}:${clean}`
    const cached = this.getCachedMedia(cacheKey)
    if (cached) return { ...cached, size: cached.buffer.byteLength }

    const { cookies, proxyUrl } = await this.getCredentials(accountId)
    const res = await this.bridge.call<{ mime: string; size: number; base64: string }>(
      proxyUrl,
      'media.fetch',
      { accountId, cookies, path: clean, ...(mimeHint ? { mime: mimeHint } : {}) },
      45_000,
    )
    const buffer = Buffer.from(res.base64, 'base64')
    const mime = res.mime || 'application/octet-stream'
    this.putCachedMedia(cacheKey, buffer, mime)
    return { buffer, mime, size: buffer.byteLength }
  }

  async listBrowserTasks(accountId: string): Promise<ProtocolBrowserTask[]> {
    const { cookies, proxyUrl } = await this.getCredentials(accountId)
    const res = await this.bridge.call<{ tasks: ProtocolBrowserTask[] }>(
      proxyUrl,
      'computer.context',
      { accountId, cookies },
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

    const { cookies, proxyUrl } = await this.getCredentials(accountId)
    const res = await this.bridge.call<{ mime: string; base64: string }>(
      proxyUrl,
      'computer.preview',
      { accountId, cookies, taskId, sha256: sha256Hex },
      20_000,
    )
    const buffer = Buffer.from(res.base64, 'base64')
    const mime = res.mime || 'image/webp'
    this.putCachedMedia(cacheKey, buffer, mime)
    return { buffer, mime }
  }

  async cleanupAccount(accountId: string): Promise<void> {
    this.polls.delete(accountId)
    await this.browser.removeProfile(accountId)
    await this.bridge.closeAccount(accountId)
    await this.vault.delete(museCookieVaultKey(accountId)).catch(() => {})
    await this.vault.delete(accountProxyVaultKey(accountId)).catch(() => {})
    await this.vault.delete('pilot-' + accountId).catch(() => {})
  }

  async close(): Promise<void> {
    await this.browser.closeAll()
    await this.bridge.closeAll()
  }
}
