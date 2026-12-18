import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type {
  Approval,
  ConnectorReport,
  DispatchReceipt,
  DispatchRequest,
  DurableEvent,
  MuseDriver,
  MuseEvent,
  SyncCursor,
  SyncResult,
} from '@muse/shared'
import type { Store } from '../db/store.js'
import type { Vault } from '../vault/index.js'

const now = () => new Date().toISOString()

function sha256(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

export type LeasedTask = DispatchRequest & {
  leaseId: string
  leaseExpiresAt: string
  attempts: number
}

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
  constructor(
    protected vault: Vault,
    private db?: Store,
    private leaseMs = 60_000,
  ) {}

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
      liveEvents: false,
      threadedEvents: false,
      historyReconciliation: true,
      dedicatedConversations: false,
      remoteTaskIds: true,
      idempotentDispatch: true,
      approvalVisibility: true,
      cancellation: false,
    }
  }

  async issueToken(accountId: string): Promise<string> {
    const token = 'mc_' + randomBytes(24).toString('hex')
    await this.vault.set('connector-token-' + accountId, sha256(token))
    return token
  }

  async revokeToken(accountId: string): Promise<void> {
    await this.vault.delete('connector-token-' + accountId)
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
    }, true)
    return {
      remoteTaskId: request.taskId,
      conversationId: 'connector',
      acceptedAt: ts,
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
      return {
        accountId: row.accountId,
        taskId: row.taskId,
        instruction: row.instruction,
        idempotencyKey: row.idempotencyKey,
        leaseId,
        leaseExpiresAt: expiresAt,
        attempts: row.attempts + 1,
      }
    }, true)
  }

  /**
   * Builds deterministic, idempotent events for a Connector report and persists them
   * to the monotonic `connector_events` journal + updates `connector_outbox` state.
   * Must be called inside a validated SQLite writer transaction.
   */
  recordReportInTx(accountId: string, report: ConnectorReport): DurableEvent[] {
    const db = this.store()
    const at = now()
    const events: DurableEvent[] = []
    const baseEventKey =
      report.eventId ??
      sha256(
        JSON.stringify([
          accountId,
          report.taskId,
          report.status,
          report.step,
          report.result ?? '',
          report.approval?.id ?? report.approval?.action ?? '',
          report.approval?.status ?? '',
        ]),
      ).slice(0, 32)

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

    const nextOutboxState =
      report.status === 'completed' || report.status === 'failed' ? report.status : 'acknowledged'
    db.run(
      'UPDATE connector_outbox SET state=?, updatedAt=? WHERE taskId=? AND accountId=?',
      nextOutboxState,
      at,
      report.taskId,
      accountId,
    )

    for (const ev of events) {
      db.run(
        'INSERT INTO connector_events(accountId,payload) VALUES(?,?)',
        accountId,
        JSON.stringify(ev),
      )
    }
    return events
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
