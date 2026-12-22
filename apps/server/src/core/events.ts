import type { Account, DurableEvent, MuseEvent, SSEEvent, State, SyncCursor, Task } from '@muse/shared'
import type { Store } from '../db/store.js'
import { now } from '../drivers/mock.js'

export const finished = (value: string) => value === 'completed' || value === 'failed'
export function reduce(state: State, event: DurableEvent): State {
  const next = { ...state }
  if (event.kind === 'connection') {
    next.connection = event.connection
    next.freshness = event.freshness
    if (event.connection === 'online') next.observedAt = event.at
    if (event.freshness === 'reconciled') next.syncedAt = event.at
    return next
  }
  if (event.kind === 'artifact') return next
  if (event.taskId !== state.taskId) {
    if (event.kind !== 'execution' || event.execution !== 'queued') return next
    next.taskId = event.taskId
    next.startedAt = null
  }
  if (event.kind === 'execution') {
    next.execution = event.execution
    next.step = event.step
    if (event.execution === 'dispatching' || (event.execution === 'running' && !next.startedAt))
      next.startedAt = event.at
  } else if (event.kind === 'step') next.step = event.step
  else {
    next.execution =
      event.approval.status === 'pending'
        ? 'waiting_approval'
        : event.approval.status === 'approved'
          ? 'running'
          : 'failed'
    next.step = {
      pending: '等待 Sentinel 审批',
      approved: '审批通过，继续处理',
      rejected: '审批已拒绝',
    }[event.approval.status]
  }
  if (next.connection === 'online') {
    next.observedAt = event.at
    if (next.freshness !== 'reconciled') next.freshness = 'live'
  }
  return next
}
export class Hub {
  private listeners = new Set<(e: SSEEvent) => void>()
  private streams = new Map<string, { taskId: string; text: string }>()
  private chatUpdates = new Map<string, Extract<SSEEvent, { type: 'protocol_chat' }>>()
  private dirty = new Set<string>()
  private snapshotTimer?: NodeJS.Timeout
  private dailyTimer?: NodeJS.Timeout
  private flush = setInterval(() => {
    for (const accountId of this.dirty) {
      const stream = this.streams.get(accountId)
      if (stream) this.emit({ type: 'stream', accountId, ...stream })
    }
    this.dirty.clear()
    for (const event of this.chatUpdates.values()) this.emit(event)
    this.chatUpdates.clear()
  }, 120)
  private heartbeat = setInterval(() => this.emit({ type: 'heartbeat', at: now() }), 10000)
  constructor(private accounts: () => Account[]) {}
  subscribe(fn: (e: SSEEvent) => void) {
    this.listeners.add(fn)
    fn({ type: 'snapshot', accounts: this.accounts() })
    for (const [accountId, stream] of this.streams) fn({ type: 'stream', accountId, ...stream })
    return () => this.listeners.delete(fn)
  }
  emit(event: SSEEvent) {
    for (const fn of this.listeners) fn(event)
  }
  snapshot = () => {
    if (!this.listeners.size || this.snapshotTimer) return
    this.snapshotTimer = setTimeout(() => {
      this.snapshotTimer = undefined
      if (this.listeners.size) this.emit({ type: 'snapshot', accounts: this.accounts() })
    }, 250)
  }
  batches = () => this.emit({ type: 'refresh', resource: 'batches' })
  approvals = () => this.emit({ type: 'refresh', resource: 'approvals' })
  daily = () => {
    if (!this.listeners.size || this.dailyTimer) return
    this.dailyTimer = setTimeout(() => {
      this.dailyTimer = undefined
      this.emit({ type: 'refresh', resource: 'daily' })
    }, 1000)
  }
  delta(event: Extract<MuseEvent, { kind: 'delta' }>) {
    const prior = this.streams.get(event.accountId)
    this.streams.set(event.accountId, {
      taskId: event.taskId,
      text: ((prior?.taskId === event.taskId ? prior.text : '') + event.text).slice(-6000),
    })
    this.dirty.add(event.accountId)
  }
  protocolChat(accountId: string, sessionId: string, maxSeq: number) {
    if (!this.listeners.size) return
    const key = JSON.stringify([accountId, sessionId])
    this.chatUpdates.set(key, {
      type: 'protocol_chat',
      accountId,
      sessionId,
      maxSeq: Math.max(this.chatUpdates.get(key)?.maxSeq ?? 0, maxSeq),
      updatedAt: now(),
    })
  }
  groupUpdate(groupId: string, kind: 'message' | 'status' | 'deleted') {
    if (!this.listeners.size) return
    this.emit({ type: 'group_update', groupId, kind, updatedAt: now() })
  }
  clearStream(accountId: string) {
    for (const [key, event] of this.chatUpdates) {
      if (event.accountId === accountId) this.chatUpdates.delete(key)
    }
    this.streams.delete(accountId)
    this.dirty.delete(accountId)
  }
  close() {
    clearTimeout(this.snapshotTimer)
    clearTimeout(this.dailyTimer)
    clearInterval(this.flush)
    clearInterval(this.heartbeat)
    this.listeners.clear()
  }
}
export class Journal {
  constructor(
    readonly store: Store,
    readonly hub: Hub,
  ) {}
  // Called only inside a writer job. One history page shares a transaction with its cursor.
  append(e: DurableEvent) {
    const db = this.store
    if (
      !db.run(
        'INSERT OR IGNORE INTO events VALUES(?,?,?,?,?,?)',
        e.id,
        e.accountId,
        'taskId' in e ? e.taskId : null,
        e.at,
        e.kind,
        JSON.stringify(e),
      ).changes
    )
      return
    const state = db.one<State>('SELECT * FROM account_state WHERE accountId=?', e.accountId)!
    const next = reduce(state, e)
    if (e.kind !== 'connection') {
      const task = db.one<Task>('SELECT * FROM tasks WHERE id=? AND accountId=?', e.taskId, e.accountId)
      if (!task) throw new Error('任务账号不匹配')
      if (e.kind === 'artifact') {
        const a = e.artifact
        if (a.taskId !== task.id) throw new Error('产物任务不匹配')
        db.run(
          'INSERT OR IGNORE INTO artifacts VALUES(?,?,?,?,?)',
          a.id,
          task.id,
          a.name,
          a.path,
          a.checksum,
        )
      } else {
        if (finished(task.execution) || next.taskId !== task.id) return
        if (e.kind === 'approval') {
          const a = e.approval
          if (a.accountId !== task.accountId || a.taskId !== task.id) throw new Error('审批账号不匹配')
          db.run(
            `INSERT INTO approvals VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status WHERE approvals.status='pending'`,
            a.id,
            a.accountId,
            a.taskId,
            a.action,
            a.url,
            a.status,
            a.createdAt,
          )
          if (
            a.status === 'approved' &&
            db.one(
              "SELECT 1 FROM approvals WHERE taskId=? AND accountId=? AND status='pending' LIMIT 1",
              task.id,
              task.accountId,
            )
          ) {
            next.execution = 'waiting_approval'
            next.step = '等待 Sentinel 审批'
          }
          db.afterCommit(this.hub.approvals)
        }
        const result = e.kind === 'execution' ? e.result : undefined
        db.run(
          'UPDATE tasks SET execution=?,startedAt=?,endedAt=?,result=?,version=version+1 WHERE id=?',
          next.execution,
          next.startedAt,
          finished(next.execution) ? e.at : null,
          result ?? (next.execution === 'failed' ? next.step : task.result),
          task.id,
        )
      }
      if (e.kind !== 'step') db.afterCommit(this.hub.batches)
    }
    db.run(
      'UPDATE account_state SET connection=?,execution=?,freshness=?,taskId=?,step=?,observedAt=?,syncedAt=?,startedAt=? WHERE accountId=?',
      next.connection,
      next.execution,
      next.freshness,
      next.taskId,
      next.step,
      next.observedAt,
      next.syncedAt,
      next.startedAt,
      e.accountId,
    )
    db.afterCommit(this.hub.snapshot)
    if (e.kind !== 'step') db.afterCommit(this.hub.daily)
  }
  cursor(accountId: string, c: SyncCursor) {
    this.store.run(
      'INSERT INTO sync_cursors VALUES(?,?,?) ON CONFLICT(accountId,conversationId) DO UPDATE SET position=max(position,excluded.position)',
      accountId,
      c.conversationId,
      c.position,
    )
  }
  ingest(event: MuseEvent, cursor?: SyncCursor) {
    if (event.kind === 'heartbeat') return Promise.resolve()
    if (event.kind === 'delta') {
      this.hub.delta(event)
      return Promise.resolve()
    }
    return this.store.write(
      () => {
        this.append(event)
        if (cursor) this.cursor(event.accountId, cursor)
      },
      event.kind === 'approval' || event.kind === 'execution',
    )
  }
}
