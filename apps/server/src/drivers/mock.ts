import { randomUUID, createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { EventEmitter, on } from 'node:events'
import type {
  Approval,
  DispatchReceipt,
  DispatchRequest,
  DurableEvent,
  MuseDriver,
  MuseEvent,
  SyncCursor,
  SyncResult,
} from '@muse/shared'

export const groups = ['调研组', '内容组', '竞品组', '运营组', '分析组']
export const examples = [
  ['调研智能办公工具的使用场景', '归纳了会议纪要、知识检索和跨团队协作三类需求，优先验证检索准确率。'],
  ['整理本周选题与发布计划', '整理了 6 个选题，建议周三发布效率工具测评，周五跟进读者问答。'],
  ['核对同类产品的定价变化', '比较了 4 款协作工具的团队套餐，记录试用期和席位限制。'],
  ['复盘社区活动报名转化', '报名主要来自社群分享，建议提前一天发送活动提醒。'],
  ['分析近七日留存趋势', '首次使用引导完成率提升，移动端第二步仍有较多流失。'],
]
export const now = () => new Date().toISOString()
export const eventBase = (accountId: string) => ({ accountId, id: randomUUID(), at: now() })
export function approvalFor(accountId: string, taskId: string): Approval {
  return {
    id: randomUUID(),
    accountId,
    taskId,
    createdAt: now(),
    action: '向外部工作区分享调研文档',
    status: 'pending',
    url: 'https://muse.ai/',
  }
}
export class MockDriver implements MuseDriver {
  private channels = new Map<string, EventEmitter>()
  private channel(id: string) {
    if (!this.channels.has(id)) this.channels.set(id, new EventEmitter())
    return this.channels.get(id)!
  }
  private connected = new Set<string>()
  private timers = new Set<NodeJS.Timeout>()
  private history = new Map<
    string,
    { position: number; events: DurableEvent[]; receipts: Map<string, DispatchReceipt> }
  >()
  private pending = new Map<string, Approval>()
  private active = new Map<string, DispatchRequest>()
  constructor(
    private dir: string,
    private speed = 1,
  ) {}
  capabilities() {
    return {
      liveEvents: true,
      threadedEvents: true,
      historyReconciliation: true,
      dedicatedConversations: true,
      remoteTaskIds: true,
      idempotentDispatch: true,
      approvalVisibility: true,
      cancellation: false,
    }
  }
  async connect(id: string) {
    this.connected.add(id)
  }
  async disconnect(id: string) {
    this.connected.delete(id)
  }
  async getIdentity(accountId: string) {
    return { accountId, name: 'Muse ' + accountId }
  }
  private log(id: string) {
    if (!this.history.has(id)) this.history.set(id, { position: 0, events: [], receipts: new Map() })
    return this.history.get(id)!
  }
  restoreCursor(id: string, position: number) {
    this.log(id).position = position
  }
  private send(event: MuseEvent) {
    if (event.kind !== 'delta' && event.kind !== 'heartbeat') {
      const log = this.log(event.accountId)
      log.events.push(event)
      log.position++
    }
    if (this.connected.has(event.accountId)) this.channel(event.accountId).emit('event', event)
  }
  async *subscribe(id: string, signal: AbortSignal): AsyncIterable<MuseEvent> {
    for await (const [event] of on(this.channel(id), 'event', { signal })) yield event
  }
  async reconcile(id: string, cursor?: SyncCursor): Promise<SyncResult> {
    const log = this.log(id)
    const offset = Math.max(0, (cursor?.position ?? 0) - (log.position - log.events.length))
    log.events.splice(0, offset)
    return {
      cursor: { conversationId: 'main', position: log.position },
      events: [...log.events],
      receipts: Object.fromEntries(log.receipts),
      confirmedAbsent: [],
    }
  }
  async getPendingApprovals(id: string) {
    return [...this.pending.values()].filter((a) => a.accountId === id)
  }
  private later(fn: () => void, ms: number) {
    const timer = setTimeout(() => {
      this.timers.delete(timer)
      fn()
    }, ms * this.speed)
    this.timers.add(timer)
  }
  async dispatch(request: DispatchRequest) {
    const log = this.log(request.accountId)
    const prior = log.receipts.get(request.idempotencyKey)
    if (prior) return prior
    const receipt = {
      remoteTaskId: randomUUID(),
      conversationId: 'mock-' + request.taskId,
      acceptedAt: now(),
    }
    log.receipts.set(request.idempotencyKey, receipt)
    this.resume(request)
    return receipt
  }
  resume(request: DispatchRequest, approval?: Approval, approved = false) {
    const { accountId, taskId, instruction } = request
    if (this.active.has(taskId)) return
    this.active.set(taskId, request)
    if (approval) {
      this.pending.set(approval.id, approval)
      return
    }
    const n = Number(accountId.slice(-2)) || 7
    const steps = ['解析任务目标', '检索相关资料', '交叉核对来源', '整理关键发现', '生成结果报告']
    const step = (i: number) => {
      if (!this.active.has(taskId)) return
      if (i === 2 && !approved && (n % 7 === 0 || instruction.includes('模拟审批'))) {
        const item = approvalFor(accountId, taskId)
        this.pending.set(item.id, item)
        this.send({ ...eventBase(accountId), kind: 'approval', taskId, approval: item })
        return
      }
      if (i === steps.length) {
        this.active.delete(taskId)
        const result = instruction.slice(0, 120) + ' · ' + examples[(n - 1) % 5][1]
        this.send({
          ...eventBase(accountId),
          taskId,
          kind: 'execution',
          execution: 'completed',
          step: '报告已生成',
          result,
        })
        if (n % 3 === 0)
          this.later(() => {
            const name = taskId + '.md'
            const path = join(this.dir, 'artifacts', name)
            try {
              mkdirSync(join(this.dir, 'artifacts'), { recursive: true })
              writeFileSync(path, result)
              this.send({
                ...eventBase(accountId),
                taskId,
                kind: 'artifact',
                artifact: {
                  id: taskId,
                  taskId,
                  name,
                  path: 'artifacts/' + name,
                  checksum: createHash('sha256').update(result).digest('hex'),
                },
              })
            } catch {
              console.warn('模拟产物写入失败')
            }
          }, 3500)
        return
      }
      this.send({ ...eventBase(accountId), taskId, kind: 'step', step: steps[i] })
      const lines = [
        '正在处理「' + instruction.slice(0, 60) + '」',
        '已找到 ' + (n + 5) + ' 条候选记录',
        '剔除重复条目并比对样本',
        '提取结论与证据',
        '正在汇编交付内容',
      ]
      Array.from(lines[i] + '。\n').forEach((text, index) =>
        this.later(
          () => this.send({ ...eventBase(accountId), taskId, kind: 'delta', text }),
          90 * index,
        ),
      )
      this.later(() => step(i + 1), 7800 + Math.random() * 8500)
    }
    this.later(() => step(approved ? 3 : 0), 400 + Math.random() * 3000)
  }
  resolve(item: Approval) {
    const request = this.active.get(item.taskId)
    this.pending.delete(item.id)
    this.active.delete(item.taskId)
    if (request && item.status === 'approved') this.resume(request, undefined, true)
  }
  close() {
    this.timers.forEach((t) => clearTimeout(t))
    this.timers.clear()
    this.channels.clear()
  }
}
