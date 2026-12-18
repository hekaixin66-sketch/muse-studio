import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import type {
  Account,
  BatchAssignment,
  BatchPreview,
  DispatchReceipt,
  DispatchStrategy,
  DriverKind,
  PreviewRequest,
  SyncResult,
  Task,
  UploadedAttachment,
} from '@muse/shared'
import { eventBase, now } from '../drivers/mock.js'
import { BridgeError, isTransientBridgeError } from '../drivers/muse/bridge.js'
import type { Journal } from './events.js'
import type { Registry } from './registry.js'
import type { UploadStore } from './uploads.js'

const CONFIRM_TTL_MS = 15 * 60_000

function safeTokenEqual(a: string, b: string) {
  const ba = Buffer.from(a)
  const bb = Buffer.from(b)
  return ba.length === bb.length && timingSafeEqual(ba, bb)
}

function isDispatchable(a: Account | undefined): a is Account {
  return Boolean(
    a &&
      (a.driver === 'mock' || a.driver === 'connector' || a.driver === 'protocol') &&
      a.connection === 'online' &&
      ['idle', 'completed', 'failed'].includes(a.execution),
  )
}

function renderShardInstruction(template: string, chunk: string[]) {
  const joined = chunk.length === 1 ? chunk[0] : chunk.map((c, i) => `${i + 1}. ${c}`).join('\n')
  if (template.includes('{{item}}')) return template.replaceAll('{{item}}', joined)
  return `${template}\n分片目标：${joined}`
}

type BatchRow = Omit<BatchPreview, 'targets'> & { targets: string }
type ConfirmRow = { batchId: string; token: string; strategy: DispatchStrategy; driver: DriverKind; expiresAt: string }

export class Dispatcher {
  private running = new Set<Promise<void>>()
  private reserved = new Set<string>()
  private stopped = false
  constructor(
    readonly journal: Journal,
    readonly registry: Registry,
    private jitter = 350,
    private readonly uploads?: UploadStore,
  ) {}
  get db() {
    return this.journal.store
  }
  private loadAssignments(batchId: string): BatchAssignment[] {
    return this.db.all<BatchAssignment>(
      'SELECT accountId, instruction FROM batch_assignments WHERE batchId=? ORDER BY rowid ASC',
      batchId,
    )
  }
  private loadAttachments(batchId?: string, requireAll = false) {
    const byBatch = new Map<string, UploadedAttachment[]>()
    if (!this.uploads) return byBatch
    const rows = this.db.all<{ batchId: string } & UploadedAttachment>(
      `SELECT ba.batchId, u.id, u.filename, u.mimeType, u.size, u.kind, u.createdAt
       FROM batch_attachments ba LEFT JOIN uploads u ON u.id=ba.uploadId
       ${batchId ? 'WHERE ba.batchId=?' : ''} ORDER BY ba.batchId, ba.ord`,
      ...(batchId ? [batchId] : []),
    )
    for (const { batchId: id, ...item } of rows) {
      if (!item.id) {
        if (requireAll) throw new BridgeError('UPLOAD_MISSING', '批次附件已删除，请重新上传并预览', true)
        continue
      }
      const list = byBatch.get(id) ?? []
      list.push(item)
      byBatch.set(id, list)
    }
    return byBatch
  }
  private hydrate(
    row: BatchRow,
    assignments: BatchAssignment[],
    attachments?: UploadedAttachment[],
    conf?: Pick<ConfirmRow, 'strategy' | 'driver'>,
  ): BatchPreview {
    return {
      ...row,
      targets: JSON.parse(row.targets),
      ...(assignments.length ? { assignments } : {}),
      ...(attachments?.length ? { attachments } : {}),
      ...(conf?.strategy ? { strategy: conf.strategy } : {}),
      ...(conf?.driver ? { driver: conf.driver } : {}),
    }
  }
  list() {
    const rows = this.db.all<BatchRow>('SELECT * FROM batches ORDER BY createdAt DESC,rowid DESC')
    if (!rows.length) return []
    const assignmentsByBatch = new Map<string, BatchAssignment[]>()
    for (const a of this.db.all<BatchAssignment & { batchId: string }>(
      'SELECT batchId, accountId, instruction FROM batch_assignments ORDER BY rowid ASC',
    )) {
      const list = assignmentsByBatch.get(a.batchId) ?? []
      list.push({ accountId: a.accountId, instruction: a.instruction })
      assignmentsByBatch.set(a.batchId, list)
    }
    const confByBatch = new Map<string, Pick<ConfirmRow, 'strategy' | 'driver'>>()
    for (const c of this.db.all<Pick<ConfirmRow, 'batchId' | 'strategy' | 'driver'>>(
      'SELECT batchId, strategy, driver FROM batch_confirmations',
    )) {
      confByBatch.set(c.batchId, c)
    }
    const attachments = this.loadAttachments()
    return rows.map((b) =>
      this.hydrate(b, assignmentsByBatch.get(b.id) ?? [], attachments.get(b.id), confByBatch.get(b.id)),
    )
  }
  batch(id: string) {
    const row = this.db.one<BatchRow>('SELECT * FROM batches WHERE id=?', id)
    if (!row) throw new Error('批次不存在')
    const conf = this.db.one<Pick<ConfirmRow, 'strategy' | 'driver'>>(
      'SELECT strategy, driver FROM batch_confirmations WHERE batchId=?',
      id,
    )
    return this.hydrate(row, this.loadAssignments(id), this.loadAttachments(id).get(id), conf)
  }
  private taskLoadByAccount(): Map<string, number> {
    const since = new Date(Date.now() - 86_400_000).toISOString()
    const rows = this.db.all<{ accountId: string; n: number }>(
      'SELECT accountId, COUNT(*) n FROM tasks WHERE endedAt >= ? GROUP BY accountId',
      since,
    )
    return new Map(rows.map((r) => [r.accountId, r.n]))
  }
  previewBatch(
    input: PreviewRequest,
    opts?: { includeConfirmToken?: boolean; routePrefix?: string },
  ) {
    const includeConfirmToken = opts?.includeConfirmToken ?? true
    const routePrefix = opts?.routePrefix ?? ''
    return this.db.write(() => {
      const ids = [...new Set(input.attachmentIds)]
      if (ids.length > 6) throw new Error('最多添加 6 个附件')
      if (ids.length && !this.uploads) throw new Error('附件存储未配置')
      const attachments = this.uploads?.resolveMany(ids).map(({ localPath, ...item }) => item)
      const strategy = input.strategy ?? (input.items?.length ? 'shard' : input.limit ? 'least_busy' : 'broadcast')
      if (strategy === 'shard' && !input.items?.length) {
        throw new Error('分片模式至少需要 1 个分片项')
      }

      const all = this.registry.list()
      if (input.accountIds?.length) {
        const picked = all.filter((a) => input.accountIds!.includes(a.accountId))
        const pickedDrivers = new Set(picked.map((a) => a.driver))
        if (pickedDrivers.size > 1) {
          throw new Error(
            pickedDrivers.has('mock')
              ? '不能在同一批次混合派发模拟账号与真实账号'
              : '不能在同一批次混合派发不同接入驱动的真实账号',
          )
        }
      }

      let eligible = all.filter(
        (a) =>
          isDispatchable(a) &&
          (!input.driver || a.driver === input.driver) &&
          (!input.tag || a.tags.includes(input.tag)) &&
          (!input.accountIds || input.accountIds.includes(a.accountId)),
      )

      if (!eligible.length) {
        if (input.driver === 'connector') throw new Error('没有可用的在线空闲 Connector 账号')
        if (input.driver === 'protocol') throw new Error('没有可用的在线空闲直连 Muse 账号')
        throw new Error('没有可用的空闲模拟账号')
      }

      const eligibleDrivers = new Set(eligible.map((a) => a.driver))
      if (eligibleDrivers.size > 1) {
        throw new Error(
          input.accountIds?.length
            ? '不能在同一批次混合派发模拟账号与真实账号'
            : '存在模拟与真实两类账号，请明确选择派发范围',
        )
      }

      const batchDriver: DriverKind = eligible[0].driver

      if (strategy === 'least_busy' || strategy === 'shard' || input.limit) {
        const load = this.taskLoadByAccount()
        eligible = [...eligible].sort((a, b) => {
          const la = load.get(a.accountId) ?? 0
          const lb = load.get(b.accountId) ?? 0
          if (la !== lb) return la - lb
          return a.accountId.localeCompare(b.accountId)
        })
      }

      const cap =
        strategy === 'shard' && input.items
          ? Math.min(input.limit ?? eligible.length, eligible.length, input.items.length)
          : Math.min(input.limit ?? eligible.length, eligible.length)

      const chosen = eligible.slice(0, cap)
      const targets = chosen.map((a) => a.accountId)

      let assignments: BatchAssignment[] | undefined
      if (strategy === 'shard' && input.items) {
        const buckets: string[][] = targets.map(() => [])
        input.items.forEach((item, idx) => {
          buckets[idx % targets.length].push(item)
        })
        assignments = targets.map((accountId, idx) => ({
          accountId,
          instruction: renderShardInstruction(input.instruction, buckets[idx]),
        }))
      }

      const baseRoute = routePrefix + (input.tag || (input.accountIds ? '指定账号' : '全部空闲账号'))
      const route =
        strategy === 'shard'
          ? `${baseRoute} · 分片 (${input.items?.length ?? 0}项→${targets.length}号)`
          : strategy === 'least_busy' || input.limit
            ? `${baseRoute} · 均衡 (${targets.length}号)`
            : baseRoute

      const confirmToken = randomBytes(24).toString('hex')
      const expiresAt = new Date(Date.now() + CONFIRM_TTL_MS).toISOString()

      const exposeToken = includeConfirmToken || batchDriver === 'mock'
      const batch: BatchPreview = {
        id: randomUUID(),
        instruction: input.instruction,
        targets,
        ...(assignments ? { assignments } : {}),
        ...(attachments?.length ? { attachments } : {}),
        strategy,
        driver: batchDriver,
        ...(exposeToken ? { confirmToken } : {}),
        route,
        createdAt: now(),
        status: 'preview',
      }
      this.db.run(
        'INSERT INTO batches VALUES(?,?,?,?,?,?)',
        batch.id,
        batch.instruction,
        JSON.stringify(targets),
        batch.route,
        batch.createdAt,
        batch.status,
      )
      this.db.run(
        'INSERT INTO batch_confirmations(batchId,token,strategy,driver,expiresAt) VALUES(?,?,?,?,?)',
        batch.id,
        confirmToken,
        strategy,
        batchDriver,
        expiresAt,
      )
      ids.forEach((uploadId, ord) => {
        this.db.run('INSERT INTO batch_attachments(batchId,uploadId,ord) VALUES(?,?,?)', batch.id, uploadId, ord)
      })
      if (assignments) {
        for (const a of assignments) {
          this.db.run(
            'INSERT INTO batch_assignments VALUES(?,?,?)',
            batch.id,
            a.accountId,
            a.instruction,
          )
        }
      }
      return batch
    }, true)
  }
  async dispatchBatch(id: string, confirmToken?: string) {
    const batch = await this.db.write(() => {
      const plan = this.batch(id)
      if (plan.status === 'dispatched') return plan
      const accounts = new Map(this.registry.list().map((a) => [a.accountId, a]))
      const conf = this.db.one<ConfirmRow>('SELECT * FROM batch_confirmations WHERE batchId=?', id)
      const targetDrivers = new Set(
        plan.targets.map((aid) => accounts.get(aid)?.driver).filter((d): d is DriverKind => Boolean(d)),
      )
      if (targetDrivers.has('mock') && targetDrivers.size > 1) {
        throw new Error('不能在同一批次混合派发模拟账号与真实账号')
      }
      const isRealBatch =
        plan.targets.some((aid) => {
          const d = accounts.get(aid)?.driver
          return d && d !== 'mock'
        }) || Boolean(conf && conf.driver !== 'mock')
      if (confirmToken !== undefined) {
        const valid =
          Boolean(conf) &&
          safeTokenEqual(confirmToken, conf!.token) &&
          Date.parse(conf!.expiresAt) > Date.now()
        if (!valid) throw new Error('真实账号派发需要有效的人工确认令牌')
      } else if (isRealBatch) {
        throw new Error('真实账号派发需要有效的人工确认令牌')
      }
      const perAccountInstruction = new Map(
        (plan.assignments ?? []).map((a) => [a.accountId, a.instruction]),
      )
      for (const accountId of plan.targets) {
        const account = accounts.get(accountId)
        if (!isDispatchable(account)) throw new Error('目标账号状态已变化，请重新预览')
        const taskId = randomUUID()
        const taskInstruction = perAccountInstruction.get(accountId) ?? plan.instruction
        this.db.run(
          "INSERT INTO tasks(id,batchId,accountId,execution,instruction) VALUES(?,?,?,'queued',?)",
          taskId,
          id,
          accountId,
          taskInstruction,
        )
        this.journal.append({
          ...eventBase(accountId),
          taskId,
          kind: 'execution',
          execution: 'queued',
          step: '已排队',
        })
      }
      this.db.run("UPDATE batches SET status='dispatched' WHERE id=?", id)
      return this.batch(id)
    }, true)
    this.pump()
    return batch
  }
  async confirmAbsent(taskId: string) {
    const task = await this.db.write(() => {
      const t = this.db.one<Task>('SELECT * FROM tasks WHERE id=?', taskId)
      if (!t) throw new Error('任务不存在')
      if (t.execution !== 'delivery_uncertain') throw new Error('该任务不处于待核查状态')
      const account = this.registry.get(t.accountId)
      if (account.driver === 'protocol') {
        // Rotate idempotencyKey for protocol accounts while preserving old protocol_attempts audit rows
        this.db.run(
          "UPDATE protocol_attempts SET state='confirmed_absent', updatedAt=? WHERE taskId=? AND state IN ('prepared','send_armed')",
          now(),
          t.id,
        )
        const nextKey = randomUUID()
        this.db.run(
          "UPDATE dispatch_attempts SET idempotencyKey=?, status='absent', receipt=NULL WHERE taskId=?",
          nextKey,
          t.id,
        )
      } else {
        this.db.run("UPDATE dispatch_attempts SET status='absent' WHERE taskId=?", t.id)
      }
      this.journal.append({
        ...eventBase(t.accountId),
        taskId: t.id,
        kind: 'execution',
        execution: 'queued',
        step: '人工确认未送达，重新排队',
      })
      return this.db.one<Task>('SELECT * FROM tasks WHERE id=?', taskId)!
    }, true)
    this.pump()
    return task
  }
  recover() {
    return this.db.write(() => {
      for (const task of this.db.all<Task>("SELECT * FROM tasks WHERE execution='dispatching'"))
        this.uncertain(task)
    }, true)
  }
  private uncertain(task: Task) {
    this.db.run("UPDATE dispatch_attempts SET status='delivery_uncertain' WHERE taskId=?", task.id)
    this.journal.append({
      ...eventBase(task.accountId),
      kind: 'execution',
      taskId: task.id,
      execution: 'delivery_uncertain',
      step: '投递未确认，等待对账',
    })
  }
  private accepted(task: Task, receipt: DispatchReceipt) {
    this.db.run(
      "UPDATE dispatch_attempts SET receipt=?,status='accepted' WHERE taskId=?",
      JSON.stringify(receipt),
      task.id,
    )
    this.db.run(
      'UPDATE tasks SET remoteTaskId=?,conversationId=? WHERE id=?',
      receipt.remoteTaskId,
      receipt.conversationId,
      task.id,
    )
    const isConnector = receipt.conversationId === 'connector'
    this.journal.append({
      ...eventBase(task.accountId),
      taskId: task.id,
      kind: 'execution',
      execution: 'running',
      step: isConnector ? '已入队，等待 Connector 拉取' : '已接收任务',
    })
  }
  reconcile(accountId: string, result: SyncResult) {
    const task = this.db.one<Task & { idempotencyKey: string }>(
      `SELECT t.*,a.idempotencyKey FROM tasks t JOIN dispatch_attempts a ON a.taskId=t.id WHERE t.accountId=? AND t.execution='delivery_uncertain'`,
      accountId,
    )
    if (!task) return
    const key = task.idempotencyKey
    if (result.receipts[key]) this.accepted(task, result.receipts[key])
    else if (
      result.confirmedAbsent.includes(key) &&
      !result.events.some((e) => 'taskId' in e && e.taskId === task.id)
    ) {
      this.db.run("UPDATE dispatch_attempts SET status='absent' WHERE taskId=?", task.id)
      this.journal.append({
        ...eventBase(accountId),
        taskId: task.id,
        kind: 'execution',
        execution: 'queued',
        step: '已确认未送达，重新排队',
      })
    }
  }
  pump() {
    if (this.stopped || this.running.size >= 5) return
    const queue = this.db.all<Task>(`SELECT t.* FROM tasks t JOIN account_state s USING(accountId)
     WHERE t.execution='queued' AND s.connection='online' ORDER BY t.rowid LIMIT 5`)
    for (const task of queue) {
      if (this.reserved.has(task.id) || this.running.size >= 5) continue
      this.reserved.add(task.id)
      const job = this.deliver(task)
        .catch(() => console.warn('派单队列处理失败'))
        .finally(() => {
          this.running.delete(job)
          this.reserved.delete(task.id)
          this.pump()
        })
      this.running.add(job)
    }
  }
  private async deliver(task: Task) {
    await wait(Math.floor(this.jitter * Math.random()))
    if (this.stopped) return
    const account = this.registry.get(task.accountId)
    if (account.connection !== 'online') return
    const key = await this.db.write(() => {
      const old = this.db.one<{ idempotencyKey: string; status: string }>(
        'SELECT * FROM dispatch_attempts WHERE taskId=?',
        task.id,
      )
      if (old && old.status !== 'absent') throw new Error('重复派单')
      const key = old?.idempotencyKey ?? randomUUID()
      this.db.run(
        `INSERT INTO dispatch_attempts VALUES(?,?,?,'dispatching',NULL,1)
       ON CONFLICT(taskId) DO UPDATE SET attempts=attempts+1,status='dispatching',createdAt=excluded.createdAt`,
        key,
        task.id,
        now(),
      )
      this.journal.append({
        ...eventBase(task.accountId),
        kind: 'execution',
        taskId: task.id,
        execution: 'dispatching',
        step: '正在投递',
      })
      return key
    }, true)
    let receipt: DispatchReceipt
    try {
      const attachments = this.loadAttachments(task.batchId, true).get(task.batchId)
      receipt = await this.registry.drivers[account.driver].dispatch({
        accountId: task.accountId,
        taskId: task.id,
        instruction: task.instruction,
        idempotencyKey: key,
        ...(attachments ? { attachments } : {}),
      })
    } catch (error) {
      await this.db.write(() => {
        if (
          account.driver !== 'protocol' ||
          !(error instanceof BridgeError) ||
          error.preSend !== true ||
          error.code === 'DELIVERY_UNCONFIRMED'
        ) {
          this.uncertain(task)
          return
        }
        const { attempts } = this.db.one<{ attempts: number }>(
          "UPDATE dispatch_attempts SET status='absent' WHERE taskId=? RETURNING attempts",
          task.id,
        )!
        if (error.code === 'AUTH_EXPIRED') {
          this.journal.append({
            ...eventBase(task.accountId),
            kind: 'connection',
            connection: 'auth_required',
            freshness: 'stale',
          })
        }
        const retry = isTransientBridgeError(error) && attempts <= 3
        this.journal.append({
          ...eventBase(task.accountId),
          kind: 'execution',
          taskId: task.id,
          execution: retry ? 'queued' : 'failed',
          step: retry ? `投递前连接失败，重试 ${attempts}/3` : `投递准备失败（${error.code}）`,
        })
      }, true)
      return
    }
    await this.db
      .write(() => this.accepted(task, receipt), true)
      .catch(() => this.db.write(() => this.uncertain(task), true))
  }
  async idle() {
    while (this.running.size) await Promise.all(this.running)
  }
  async close() {
    this.stopped = true
    await this.idle()
  }
}
