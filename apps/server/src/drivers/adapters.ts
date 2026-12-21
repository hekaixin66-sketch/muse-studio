import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type {
  Approval,
  Artifact,
  ConnectorAccountInfo,
  ConnectorReport,
  ConnectorWorkerMeta,
  DispatchReceipt,
  DispatchRequest,
  DurableEvent,
  MuseDriver,
  MuseEvent,
  SyncCursor,
  SyncResult,
  UploadedAttachment,
} from '@muse/shared'
import type { Store } from '../db/store.js'
import type { Vault } from '../vault/index.js'

const now = () => new Date().toISOString()

function sha256(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = 'HttpError'
  }
}

export type LeasedAttachment = {
  id: string
  filename: string
  mimeType: string
  size: number
  downloadPath: string
}

export type LeasedTask = Omit<DispatchRequest, 'attachments'> & {
  leaseId: string
  leaseExpiresAt: string
  attempts: number
  attachments?: LeasedAttachment[]
}

export const CONNECTOR_ONLINE_MS = 45_000

// A capability is enabled only after an authorized pilot has proved it.
export class ProtocolDriver implements MuseDriver {
  constructor(protected vault: Vault) {}
  capabilities() {
    return {
      liveEvents: false,
      threadedEvents: false,
      historyReconciliation: false,
      dedicatedConversations: false,
      remoteTaskIds: false,
      idempotentDispatch: false,
      approvalVisibility: false,
      cancellation: false,
    }
  }
  protected session(accountId: string) {
    return this.vault.get('pilot-' + accountId)
  }
  saveAuthorizedSession(accountId: string, blob: string) {
    return this.vault.set('pilot-' + accountId, blob)
  }
  async hasAuthorizedSession(accountId: string) {
    return Boolean(await this.session(accountId))
  }
  protected unavailable(): never {
    throw new Error('适配器未验证，需先完成授权试点')
  }
  async connect(_id: string) {
    this.unavailable()
  }
  async disconnect(_id: string) {}
  async getIdentity(_id: string): Promise<{ accountId: string; name: string }> {
    return this.unavailable()
  }
  async dispatch(_request: DispatchRequest): Promise<DispatchReceipt> {
    return this.unavailable()
  }
  async *subscribe(_id: string, _signal: AbortSignal): AsyncIterable<MuseEvent> {
    this.unavailable()
  }
  async reconcile(_id: string, _cursor?: SyncCursor): Promise<SyncResult> {
    return this.unavailable()
  }
  async getPendingApprovals(_id: string): Promise<Approval[]> {
    return this.unavailable()
  }
}

type OutboxRow = {
  taskId: string
  accountId: string
  idempotencyKey: string
  instruction: string
  state: string
  leaseId: string | null
  leaseExpiresAt: string | null
  attempts: number
  createdAt: string
  updatedAt: string
}

/**
 * Durable SQLite-backed Pull/Callback Connector Hub Driver:
 * - Independently implements MuseDriver (decoupled from ProtocolDriver).
 * - Outbox rows & leases survive process restarts (no in-memory task loss).
 * - Monotonic SQLite `connector_events.seq` cursor never breaks after 200 events or restart.
 * - Reports use deterministic/client eventIds and stable approval IDs for idempotency.
 * - Tokens are SHA-256 hashed in DPAPI Vault (cached in-process) and revoked on reauth/delete.
 */
export class ConnectorDriver implements MuseDriver {
  private waiters = new Map<string, Set<(reason: 'wake' | 'abort') => void>>()
  constructor(
    protected vault: Vault,
    private db?: Store,
    private leaseMs = 60_000,
  ) {
    if (db) {
      db.db.exec(`
        CREATE TABLE IF NOT EXISTS connector_meta(
          accountId TEXT PRIMARY KEY, hostname TEXT, platform TEXT, version TEXT, pid INTEGER,
          lastSeenAt TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS connector_task_extras(
          taskId TEXT PRIMARY KEY, accountId TEXT NOT NULL, attachmentsJson TEXT,
          cancelRequested INTEGER NOT NULL DEFAULT 0, updatedAt TEXT NOT NULL
        );
      `)
    }
  }

  async *subscribe(_id: string, signal: AbortSignal): AsyncIterable<MuseEvent> {
    await new Promise<void>((resolve) => {
      if (signal.aborted) return resolve()
      signal.addEventListener('abort', () => resolve(), { once: true })
    })
  }

  private store(): Store {
    if (!this.db) throw new Error('Connector 存储未初始化')
    return this.db
  }

  capabilities() {
    return {
      liveEvents: true,
      threadedEvents: false,
      historyReconciliation: true,
      dedicatedConversations: false,
      remoteTaskIds: true,
      idempotentDispatch: true,
      approvalVisibility: true,
      cancellation: true,
    }
  }

  async issueToken(accountId: string): Promise<string> {
    const token = 'mc_' + randomBytes(24).toString('hex')
    await this.vault.set('connector-token-' + accountId, sha256(token))
    // Abort any long-pollers using the previous token so they cannot claim future tasks.
    this.abortWaiters(accountId)
    return token
  }

  async revokeToken(accountId: string): Promise<void> {
    await this.vault.delete('connector-token-' + accountId)
    this.abortWaiters(accountId)
  }

  async hasToken(accountId: string): Promise<boolean> {
    return Boolean(await this.vault.get('connector-token-' + accountId))
  }

  async verifyToken(accountId: string, bearer: string | undefined): Promise<boolean> {
    if (!bearer || !bearer.startsWith('Bearer ')) return false
    const stored = await this.vault.get('connector-token-' + accountId)
    if (!stored) return false
    const incoming = sha256(bearer.slice(7).trim())
    const a = Buffer.from(stored, 'utf8')
    const b = Buffer.from(incoming, 'utf8')
    return a.length === b.length && timingSafeEqual(a, b)
  }

  async connect(_id: string) {}

  async disconnect(_id: string) {
    // Do NOT delete durable outbox rows on disconnect/reauth; tasks remain safely persisted in SQLite.
  }

  async getIdentity(id: string) {
    return { accountId: id, name: id }
  }

  async dispatch(request: DispatchRequest): Promise<DispatchReceipt> {
    const db = this.store()
    const ts = now()
    const attachmentsJson = request.attachments?.length ? JSON.stringify(request.attachments) : null
    await db.write(() => {
      db.run(
        `INSERT OR IGNORE INTO connector_outbox
         (taskId,accountId,idempotencyKey,instruction,state,leaseId,leaseExpiresAt,attempts,createdAt,updatedAt)
         VALUES(?,?,?,?,'available',NULL,NULL,0,?,?)`,
        request.taskId,
        request.accountId,
        request.idempotencyKey,
        request.instruction,
        ts,
        ts,
      )
      db.run(
        `INSERT INTO connector_task_extras(taskId,accountId,attachmentsJson,cancelRequested,updatedAt)
         VALUES(?,?,?,0,?)
         ON CONFLICT(taskId) DO UPDATE SET attachmentsJson=excluded.attachmentsJson, updatedAt=excluded.updatedAt`,
        request.taskId,
        request.accountId,
        attachmentsJson,
        ts,
      )
    }, true)
    // Wake any long-polling workers waiting on this account immediately after the outbox commit.
    this.wakeWaiters(request.accountId)
    return {
      remoteTaskId: request.taskId,
      conversationId: 'connector',
      acceptedAt: ts,
    }
  }

  private notifyWaiters(accountId: string, reason: 'wake' | 'abort') {
    const set = this.waiters.get(accountId)
    if (!set) return
    this.waiters.delete(accountId)
    for (const notify of [...set]) notify(reason)
  }

  private wakeWaiters(accountId: string) {
    this.notifyWaiters(accountId, 'wake')
  }

  abortWaiters(accountId: string) {
    this.notifyWaiters(accountId, 'abort')
  }

  private registerWaiter(accountId: string) {
    let resolve!: (reason: 'wake' | 'abort') => void
    const promise = new Promise<'wake' | 'abort'>((r) => {
      resolve = r
    })
    let set = this.waiters.get(accountId)
    if (!set) {
      set = new Set()
      this.waiters.set(accountId, set)
    }
    const notify = (reason: 'wake' | 'abort') => resolve(reason)
    set.add(notify)
    const owner = set
    return {
      promise,
      dispose: () => {
        owner.delete(notify)
        if (!owner.size && this.waiters.get(accountId) === owner) this.waiters.delete(accountId)
      },
    }
  }

  private attachmentsFor(taskId: string, accountId: string): LeasedAttachment[] | undefined {
    const row = this.store().one<{ attachmentsJson: string | null }>(
      'SELECT attachmentsJson FROM connector_task_extras WHERE taskId=?',
      taskId,
    )
    if (!row?.attachmentsJson) return undefined
    try {
      const list = JSON.parse(row.attachmentsJson) as Array<Partial<UploadedAttachment>>
      if (!Array.isArray(list)) return undefined
      const attachments = list
        .filter((item) => item && typeof item.id === 'string')
        .map((item) => ({
          id: item.id!,
          filename: typeof item.filename === 'string' ? item.filename : 'attachment.bin',
          mimeType:
            typeof item.mimeType === 'string' ? item.mimeType : 'application/octet-stream',
          size: typeof item.size === 'number' ? item.size : 0,
          downloadPath: `/api/connector/${accountId}/attachments/${item.id}`,
        }))
      return attachments.length ? attachments : undefined
    } catch {
      return undefined
    }
  }

  /**
   * Leases the next available task (or reclaims an expired unacknowledged lease) atomically in SQLite.
   */
  async pullNext(accountId: string): Promise<LeasedTask | null> {
    const db = this.store()
    const ts = now()
    const expiresAt = new Date(Date.now() + this.leaseMs).toISOString()
    return db.write(() => {
      const row = db.one<OutboxRow>(
        `SELECT * FROM connector_outbox
         WHERE accountId=? AND (state='available' OR (state='leased' AND leaseExpiresAt<=?))
         ORDER BY createdAt ASC, rowid ASC LIMIT 1`,
        accountId,
        ts,
      )
      if (!row) return null
      const leaseId = randomUUID()
      db.run(
        `UPDATE connector_outbox
         SET state='leased', leaseId=?, leaseExpiresAt=?, attempts=attempts+1, updatedAt=?
         WHERE taskId=?`,
        leaseId,
        expiresAt,
        ts,
        row.taskId,
      )
      const attachments = this.attachmentsFor(row.taskId, accountId)
      return {
        accountId: row.accountId,
        taskId: row.taskId,
        instruction: row.instruction,
        idempotencyKey: row.idempotencyKey,
        leaseId,
        leaseExpiresAt: expiresAt,
        attempts: row.attempts + 1,
        ...(attachments ? { attachments } : {}),
      }
    }, true)
  }

  /**
   * Long-poll variant of pullNext: waits until a task is dispatched, the timeout expires,
   * or the client disconnects (AbortSignal).
   */
  async pullNextWait(
    accountId: string,
    waitSec: number,
    signal?: AbortSignal,
  ): Promise<LeasedTask | null> {
    const capped = Math.max(0, Math.min(25, Number.isFinite(waitSec) ? waitSec : 0))
    if (capped <= 0) return this.pullNext(accountId)
    const deadline = Date.now() + capped * 1000
    while (true) {
      if (signal?.aborted) return null
      // Register the wake listener BEFORE polling so a dispatch cannot slip in between.
      const waiter = this.registerWaiter(accountId)
      let next: LeasedTask | null
      try {
        next = await this.pullNext(accountId)
      } catch (error) {
        waiter.dispose()
        throw error
      }
      if (next) {
        waiter.dispose()
        return next
      }
      const left = deadline - Date.now()
      if (left <= 0) {
        waiter.dispose()
        return null
      }
      const outcome = await new Promise<'wake' | 'timeout' | 'abort'>((resolve) => {
        let settled = false
        const settle = (value: 'wake' | 'timeout' | 'abort') => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          resolve(value)
        }
        const timer = setTimeout(() => settle('timeout'), Math.min(left, 2000))
        const onAbort = () => settle('abort')
        if (signal?.aborted) return settle('abort')
        signal?.addEventListener('abort', onAbort, { once: true })
        waiter.promise.then((reason) => settle(reason))
      })
      waiter.dispose()
      if (outcome === 'abort') return null
      if (outcome === 'timeout' && Date.now() >= deadline) return null
    }
  }

  private assertLeaseInTx(accountId: string, taskId: string, leaseId: string, at: string) {
    const db = this.store()
    const row = db.one<{ leaseId: string | null; state: string; leaseExpiresAt: string | null }>(
      'SELECT leaseId,state,leaseExpiresAt FROM connector_outbox WHERE taskId=? AND accountId=?',
      taskId,
      accountId,
    )
    if (!row || row.leaseId !== leaseId) throw new HttpError(409, 'Connector 租约无效或已被接管')
    if (row.state === 'completed' || row.state === 'failed') return
    if (!['leased', 'acknowledged'].includes(row.state))
      throw new HttpError(409, 'Connector 租约无效或已被接管')
    if (!row.leaseExpiresAt || Date.parse(row.leaseExpiresAt) <= Date.parse(at))
      throw new HttpError(409, 'Connector 租约已过期')
  }

  /**
   * Builds deterministic, idempotent events for a Connector report and persists them
   * to the monotonic `connector_events` journal + updates `connector_outbox` state.
   * Must be called inside a validated SQLite writer transaction.
   */
  recordReportInTx(accountId: string, report: ConnectorReport): DurableEvent[] {
    const db = this.store()
    const at = now()
    if (report.leaseId) this.assertLeaseInTx(accountId, report.taskId, report.leaseId, at)
    const events: DurableEvent[] = []
    const artifactsDigest = report.artifacts?.length
      ? sha256(JSON.stringify(report.artifacts.map((a) => [a.label, a.kind, a.value])))
      : ''
    const keyParts: unknown[] = [
      accountId,
      report.taskId,
      report.status,
      report.step,
      report.result ?? '',
      report.approval?.id ?? report.approval?.action ?? '',
      report.approval?.status ?? '',
    ]
    if (artifactsDigest) keyParts.push(artifactsDigest)
    const baseEventKey = report.eventId ?? sha256(JSON.stringify(keyParts)).slice(0, 32)

    if (report.approval) {
      const approvalId =
        report.approval.id ??
        'ap_' + sha256(`${accountId}:${report.taskId}:${report.approval.action}`).slice(0, 24)
      const approval: Approval = {
        id: approvalId,
        accountId,
        taskId: report.taskId,
        action: report.approval.action,
        url: report.approval.url,
        status: report.approval.status,
        createdAt: at,
      }
      events.push({
        id: `cev_ap_${baseEventKey}_${approval.status}`,
        accountId,
        taskId: report.taskId,
        at,
        kind: 'approval',
        approval,
      })
    }

    events.push({
      id: `cev_ex_${baseEventKey}`,
      accountId,
      taskId: report.taskId,
      at,
      kind: 'execution',
      execution: report.status,
      step: report.step,
      ...(report.result !== undefined ? { result: report.result } : {}),
    })

    if (report.artifacts?.length) {
      report.artifacts.forEach((item, index) => {
        const artifact: Artifact = {
          id:
            'ca_' +
            sha256(
              `${accountId}:${report.taskId}:${index}:${item.kind}:${item.label}:${item.value}`,
            ).slice(0, 24),
          taskId: report.taskId,
          name: item.label,
          path: item.value,
          checksum: sha256(item.value),
        }
        db.run(
          'INSERT OR IGNORE INTO artifacts VALUES(?,?,?,?,?)',
          artifact.id,
          artifact.taskId,
          artifact.name,
          artifact.path,
          artifact.checksum,
        )
        events.push({
          id: `cev_art_${baseEventKey}_${index}`,
          accountId,
          taskId: report.taskId,
          at,
          kind: 'artifact',
          artifact,
        })
      })
    }

    const nextOutboxState =
      report.status === 'completed' || report.status === 'failed' ? report.status : 'acknowledged'
    db.run(
      'UPDATE connector_outbox SET state=?, updatedAt=? WHERE taskId=? AND accountId=?',
      nextOutboxState,
      at,
      report.taskId,
      accountId,
    )
    if (nextOutboxState === 'completed' || nextOutboxState === 'failed') {
      db.run(
        'UPDATE connector_task_extras SET cancelRequested=0, updatedAt=? WHERE taskId=? AND accountId=?',
        at,
        report.taskId,
        accountId,
      )
    }

    for (const ev of events) {
      db.run(
        'INSERT INTO connector_events(accountId,payload) VALUES(?,?)',
        accountId,
        JSON.stringify(ev),
      )
    }
    return events
  }

  recordMetaInTx(accountId: string, worker: ConnectorWorkerMeta | undefined, at: string) {
    const db = this.store()
    db.run(
      `INSERT INTO connector_meta(accountId,hostname,platform,version,pid,lastSeenAt)
       VALUES(?,?,?,?,?,?)
       ON CONFLICT(accountId) DO UPDATE SET
         hostname=COALESCE(excluded.hostname, connector_meta.hostname),
         platform=COALESCE(excluded.platform, connector_meta.platform),
         version=COALESCE(excluded.version, connector_meta.version),
         pid=COALESCE(excluded.pid, connector_meta.pid),
         lastSeenAt=excluded.lastSeenAt`,
      accountId,
      worker?.hostname ?? null,
      worker?.platform ?? null,
      worker?.version ?? null,
      worker?.pid ?? null,
      at,
    )
  }

  renewLeaseInTx(accountId: string, taskId: string, leaseId: string, at: string): string {
    const db = this.store()
    this.assertLeaseInTx(accountId, taskId, leaseId, at)
    const row = db.one<{ state: string }>(
      'SELECT state FROM connector_outbox WHERE taskId=? AND accountId=?',
      taskId,
      accountId,
    )
    if (!row || !['leased', 'acknowledged'].includes(row.state))
      throw new HttpError(409, 'Connector 租约无效或已被接管')
    const expiresAt = new Date(Date.parse(at) + this.leaseMs).toISOString()
    db.run(
      'UPDATE connector_outbox SET leaseExpiresAt=?, updatedAt=? WHERE taskId=? AND accountId=? AND leaseId=?',
      expiresAt,
      at,
      taskId,
      accountId,
      leaseId,
    )
    return expiresAt
  }

  activeTaskId(accountId: string): string | undefined {
    return this.store().one<{ taskId: string }>(
      `SELECT taskId FROM connector_outbox
       WHERE accountId=? AND state IN ('leased','acknowledged') AND leaseId IS NOT NULL
       ORDER BY updatedAt DESC, rowid DESC LIMIT 1`,
      accountId,
    )?.taskId
  }

  isCancelRequested(taskId: string): boolean {
    const row = this.store().one<{ cancelRequested: number }>(
      'SELECT cancelRequested FROM connector_task_extras WHERE taskId=?',
      taskId,
    )
    return Boolean(row?.cancelRequested)
  }

  markCancelRequestedInTx(accountId: string, taskId: string, at: string) {
    this.store().run(
      `INSERT INTO connector_task_extras(taskId,accountId,attachmentsJson,cancelRequested,updatedAt)
       VALUES(?,?,NULL,1,?)
       ON CONFLICT(taskId) DO UPDATE SET cancelRequested=1, updatedAt=excluded.updatedAt`,
      taskId,
      accountId,
      at,
    )
  }

  uploadBelongsToAccount(accountId: string, uploadId: string): boolean {
    const rows = this.store().all<{ attachmentsJson: string | null }>(
      'SELECT attachmentsJson FROM connector_task_extras WHERE accountId=? AND attachmentsJson IS NOT NULL',
      accountId,
    )
    for (const row of rows) {
      try {
        const list = JSON.parse(row.attachmentsJson!) as Array<{ id?: unknown }>
        if (Array.isArray(list) && list.some((item) => item && item.id === uploadId)) return true
      } catch {
        // Ignore corrupt extras rows and keep checking the rest.
      }
    }
    return false
  }

  accountInfo(accountId: string, hasToken: boolean): ConnectorAccountInfo {
    const db = this.store()
    const meta = db.one<{
      hostname: string | null
      platform: string | null
      version: string | null
      pid: number | null
      lastSeenAt: string
    }>('SELECT * FROM connector_meta WHERE accountId=?', accountId)
    const queue: ConnectorAccountInfo['queue'] = {
      available: 0,
      leased: 0,
      acknowledged: 0,
      completed: 0,
      failed: 0,
    }
    for (const row of db.all<{ state: string; n: number }>(
      'SELECT state, COUNT(*) n FROM connector_outbox WHERE accountId=? GROUP BY state',
      accountId,
    )) {
      if (Object.prototype.hasOwnProperty.call(queue, row.state)) {
        queue[row.state as keyof ConnectorAccountInfo['queue']] = row.n
      }
    }
    const worker = meta
      ? {
          ...(meta.hostname != null ? { hostname: meta.hostname } : {}),
          ...(meta.platform != null ? { platform: meta.platform } : {}),
          ...(meta.version != null ? { version: meta.version } : {}),
          ...(meta.pid != null ? { pid: meta.pid } : {}),
          lastSeenAt: meta.lastSeenAt,
          online: Date.now() - Date.parse(meta.lastSeenAt) <= CONNECTOR_ONLINE_MS,
        }
      : undefined
    const lease = db.one<{
      taskId: string
      leaseId: string
      leaseExpiresAt: string
      attempts: number
      instruction: string
      updatedAt: string
    }>(
      `SELECT taskId,leaseId,leaseExpiresAt,attempts,instruction,updatedAt FROM connector_outbox
       WHERE accountId=? AND state IN ('leased','acknowledged')
         AND leaseId IS NOT NULL AND leaseExpiresAt IS NOT NULL
       ORDER BY updatedAt DESC, rowid DESC LIMIT 1`,
      accountId,
    )
    const activeLease = lease
      ? {
          taskId: lease.taskId,
          leaseId: lease.leaseId,
          leaseExpiresAt: lease.leaseExpiresAt,
          attempts: lease.attempts,
          cancelRequested: this.isCancelRequested(lease.taskId),
          instruction: lease.instruction,
          updatedAt: lease.updatedAt,
        }
      : undefined
    return {
      accountId,
      hasToken,
      ...(worker ? { worker } : {}),
      queue,
      ...(activeLease ? { activeLease } : {}),
    }
  }

  wakeAll() {
    for (const accountId of [...this.waiters.keys()]) this.wakeWaiters(accountId)
  }

  abortAll() {
    for (const accountId of [...this.waiters.keys()]) this.abortWaiters(accountId)
  }

  async reconcile(accountId: string, cursor?: SyncCursor): Promise<SyncResult> {
    const db = this.store()
    const fromSeq = cursor?.position ?? 0
    const rows = db.all<{ seq: number; payload: string }>(
      'SELECT seq, payload FROM connector_events WHERE accountId=? AND seq>? ORDER BY seq ASC LIMIT 500',
      accountId,
      fromSeq,
    )
    const maxSeq = rows.length ? rows[rows.length - 1].seq : fromSeq
    const outboxRows = db.all<OutboxRow>(
      'SELECT * FROM connector_outbox WHERE accountId=?',
      accountId,
    )
    const receipts: Record<string, DispatchReceipt> = {}
    for (const r of outboxRows) {
      receipts[r.idempotencyKey] = {
        remoteTaskId: r.taskId,
        conversationId: 'connector',
        acceptedAt: r.createdAt,
      }
    }
    return {
      events: rows.map((r) => JSON.parse(r.payload) as DurableEvent),
      cursor: { conversationId: 'main', position: maxSeq },
      receipts,
      confirmedAbsent: [],
    }
  }

  async getPendingApprovals(accountId: string): Promise<Approval[]> {
    const db = this.store()
    return db.all<Approval>(
      "SELECT * FROM approvals WHERE accountId=? AND status='pending' ORDER BY createdAt DESC",
      accountId,
    )
  }
}
