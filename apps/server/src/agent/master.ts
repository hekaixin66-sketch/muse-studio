import type {
  Account,
  Activity,
  AgentSkill,
  Approval,
  BatchPreview,
  BatchStatus,
  BatchSummary,
  ChatResponse,
  CompactSessionResponse,
  ConnectionState,
  DriverKind,
  ExecutionState,
  FollowUpPlan,
  PlanBatchResult,
  Progress,
  PromptTemplate,
  ProtocolChatHistory,
  Schedule,
  TaskResult,
  ToolTraceEntry,
} from '@muse/shared'
import type { Fleet } from '../core/fleet.js'
import { Reports } from './reports.js'
import { tools, type ToolName } from './contracts.js'
import { Llm } from './llm.js'
import { zodToJsonSchema } from 'zod-to-json-schema'

/**
 * Read / query / plan / safe-ops tools that the LLM may invoke.
 * `dispatch_batch` and `run_schedule` are intentionally excluded: real-world
 * side effects require explicit human confirmation in the UI.
 */
export const LLM_TOOL_ORDER: ToolName[] = [
  'get_fleet_summary',
  'list_muses',
  'get_muse_status',
  'get_today_activity',
  'get_batch_status',
  'get_task_result',
  'collect_and_summarize',
  'suggest_followup_plan',
  'list_pending_approvals',
  'list_schedules',
  'plan_batch',
  'reconcile_muse',
  'restore_muse_auth',
  'tag_muse',
  'preview_batch',
  'list_prompt_templates',
  'preview_prompt_injection',
  'list_skills',
  'load_skill',
  'read_muse_chat',
  'cancel_muse_chat',
]
export const LLM_ALLOWED_TOOLS = new Set<ToolName>(LLM_TOOL_ORDER)

/** Tools whose results terminate the agent loop and render a rich card. */
const RICH_TOOLS = new Set<ToolName>([
  'preview_batch',
  'preview_prompt_injection',
  'get_batch_status',
  'collect_and_summarize',
  'suggest_followup_plan',
])

const MAX_AGENT_ROUNDS = 5
const MAX_RECONCILE_BATCH = 10

export type FleetSummary = {
  total: number
  drivers: Record<DriverKind, number>
  connections: Record<ConnectionState, number>
  connection: Record<ConnectionState, number>
  executions: Record<ExecutionState, number>
  execution: Record<ExecutionState, number>
  online: number
  idle: number
  busy: number
  error: number
  offline: number
  pendingApprovals: number
  tags: string[]
}

export type ReconcileResult = {
  mode: 'single' | 'batch'
  total: number
  count: number
  reconciled: string[]
  accounts: Account[]
  errors: Array<{ accountId: string; error: string }>
}

type ChatHistoryItem = { role: 'user' | 'assistant'; content: string }

type ChatOptions = {
  sessionId?: string
  parentNodeId?: string | null
  activeSkills?: string[]
  steeringNote?: string
  persist?: boolean
}

type TurnContext = {
  sessionId?: string
  skills: Map<string, string>
  steering: string[]
}

type AgentMessage = {
  role: string
  content: string | null
  tool_call_id?: string
  tool_calls?: unknown[]
}

export function driverLabel(driver: DriverKind): string {
  return driver === 'protocol' ? '真实协议' : driver === 'connector' ? 'Connector' : '模拟'
}

/** Matches Dispatch eligibility: online + idle | completed | failed. */
function isDispatchableAccount(a: Account): boolean {
  return a.connection === 'online' && ['idle', 'completed', 'failed'].includes(a.execution)
}

function detectDriver(message: string): DriverKind | undefined {
  const lower = message.toLowerCase()
  const matched: DriverKind[] = []
  if (lower.includes('protocol') || message.includes('真实') || message.includes('协议'))
    matched.push('protocol')
  if (lower.includes('connector') || message.includes('连接器')) matched.push('connector')
  if (lower.includes('mock') || message.includes('模拟')) matched.push('mock')
  return matched.length === 1 ? matched[0] : undefined
}

export function metrics(p: Progress) {
  return (
    '已完成 ' +
    p.completed +
    '/' +
    p.total +
    '（' +
    p.percent +
    '%），执行中 ' +
    p.running +
    '，排队 ' +
    p.queued +
    '，待审批 ' +
    p.waiting +
    '，失败 ' +
    p.failed +
    '，待核查 ' +
    p.uncertain +
    '。'
  )
}
export class Master {
  readonly reports: Reports
  constructor(readonly fleet: Fleet) {
    this.reports = new Reports(fleet)
  }
  latest() {
    const latest = this.fleet.dispatch.list().find((b) => b.status === 'dispatched')
    if (!latest) throw new Error('暂无批次')
    return latest.id
  }
  async call(name: string, args: unknown, opts?: { fromMcp?: boolean }) {
    const f = this.fleet
    switch (name) {
      case 'list_prompt_templates':
        tools.list_prompt_templates.schema.parse(args ?? {})
        return f.prompts.list().map(({ content, ...template }) => template)
      case 'preview_prompt_injection':
        return f.previewPromptInjection(
          tools.preview_prompt_injection.schema.parse(args),
          !opts?.fromMcp,
        )
      case 'list_skills':
        tools.list_skills.schema.parse(args ?? {})
        return f.skills
          .list()
          .filter((s) => s.enabled)
          .map(({ instructions, ...skill }) => skill)
      case 'load_skill':
        return this.loadSkill(tools.load_skill.schema.parse(args).slug)
      case 'read_muse_chat': {
        const { accountId, sessionId, limit } = tools.read_muse_chat.schema.parse(args)
        return f.protocolChatHistory(accountId, sessionId, limit ?? 20)
      }
      case 'cancel_muse_chat': {
        const { accountId, sessionId } = tools.cancel_muse_chat.schema.parse(args)
        return f.protocolCancelChat(accountId, sessionId)
      }
      case 'list_muses': {
        const parsed = tools.list_muses.schema.parse(args ?? {})
        let list = f.accounts()
        if (parsed.driver) list = list.filter((a) => a.driver === parsed.driver)
        if (parsed.tag) list = list.filter((a) => a.tags.includes(parsed.tag!))
        if (parsed.connection) list = list.filter((a) => a.connection === parsed.connection)
        if (parsed.onlyIdle) list = list.filter(isDispatchableAccount)
        return list
      }
      case 'get_fleet_summary':
        tools.get_fleet_summary.schema.parse(args ?? {})
        return this.summary()
      case 'get_muse_status':
        return f.registry.get(tools.get_muse_status.schema.parse(args).accountId)
      case 'get_today_activity':
        return f.activity.read(tools.get_today_activity.schema.parse(args ?? {}).date)
      case 'preview_batch':
        return f.dispatch.previewBatch(tools.preview_batch.schema.parse(args), {
          includeConfirmToken: !opts?.fromMcp,
        })
      case 'dispatch_batch': {
        const parsed = tools.dispatch_batch.schema.parse(args)
        return f.dispatch.dispatchBatch(parsed.batchId, parsed.confirmToken)
      }
      case 'get_batch_status':
        return this.reports.status(
          tools.get_batch_status.schema.parse(args ?? {}).batchId ?? this.latest(),
        )
      case 'get_task_result':
        return this.reports.task(tools.get_task_result.schema.parse(args).taskId)
      case 'collect_and_summarize':
        return this.reports.summarize(
          tools.collect_and_summarize.schema.parse(args ?? {}).batchId ?? this.latest(),
        )
      case 'suggest_followup_plan':
        return this.reports.suggestFollowUp(
          tools.suggest_followup_plan.schema.parse(args ?? {}).batchId ?? this.latest(),
        )
      case 'list_pending_approvals':
        return f.approvals().filter((a) => a.status === 'pending')
      case 'list_schedules':
        return f.scheduler.list()
      case 'plan_batch': {
        const parsed = tools.plan_batch.schema.parse(args)
        return this.reports.llm.planBatch(parsed.goal, parsed.maxShards ?? 50)
      }
      case 'reconcile_muse':
        return this.reconcileMuse(tools.reconcile_muse.schema.parse(args ?? {}))
      case 'restore_muse_auth':
        return f.restoreAuth(tools.restore_muse_auth.schema.parse(args).accountId)
      case 'tag_muse': {
        const parsed = tools.tag_muse.schema.parse(args)
        const tags = [...new Set(parsed.tags.map((t) => t.trim()).filter(Boolean))]
        return f.tag(parsed.accountId, tags)
      }
      case 'run_schedule':
        return f.scheduler.runNow(tools.run_schedule.schema.parse(args).scheduleId)
      default:
        throw new Error('未知工具')
    }
  }

  private loadSkill(slug: string) {
    const skill = this.fleet.skills.get(slug)
    if (!skill.enabled) throw new Error('技能已停用')
    return skill
  }

  private async reconcileMuse(input: {
    accountId?: string
    staleOnly?: boolean
  }): Promise<ReconcileResult> {
    const f = this.fleet
    if (input.accountId) {
      const id = input.accountId
      f.registry.get(id)
      await f.reconcile(id)
      return {
        mode: 'single',
        total: 1,
        count: 1,
        reconciled: [id],
        accounts: [f.registry.get(id)],
        errors: [],
      }
    }
    const accounts = f.accounts()
    const candidates = accounts
      .filter((a) =>
        input.staleOnly
          ? a.freshness === 'stale'
          : a.freshness === 'stale' || a.execution === 'delivery_uncertain',
      )
      .sort((a, b) => {
        const pa = a.execution === 'delivery_uncertain' ? 0 : 1
        const pb = b.execution === 'delivery_uncertain' ? 0 : 1
        return pa - pb || a.accountId.localeCompare(b.accountId)
      })
    const targets = candidates.slice(0, MAX_RECONCILE_BATCH)
    const reconciled: string[] = []
    const updated: Account[] = []
    const errors: Array<{ accountId: string; error: string }> = []
    for (const account of targets) {
      try {
        await f.reconcile(account.accountId)
        reconciled.push(account.accountId)
        updated.push(f.registry.get(account.accountId))
      } catch (err) {
        errors.push({
          accountId: account.accountId,
          error: err instanceof Error ? err.message : '对账失败',
        })
      }
    }
    return {
      mode: 'batch',
      total: candidates.length,
      count: reconciled.length,
      reconciled,
      accounts: updated,
      errors,
    }
  }

  private summary(): FleetSummary {
    const accounts = this.fleet.accounts()
    const drivers: Record<DriverKind, number> = { protocol: 0, connector: 0, mock: 0 }
    const connections: Record<ConnectionState, number> = {
      online: 0,
      reconnecting: 0,
      auth_required: 0,
      unavailable: 0,
    }
    const executions: Record<ExecutionState, number> = {
      idle: 0,
      queued: 0,
      dispatching: 0,
      running: 0,
      waiting_approval: 0,
      completed: 0,
      failed: 0,
      delivery_uncertain: 0,
    }
    let online = 0
    let idle = 0
    let busy = 0
    let error = 0
    const tagSet = new Set<string>()
    for (const a of accounts) {
      drivers[a.driver]++
      connections[a.connection]++
      executions[a.execution]++
      for (const t of a.tags) if (t) tagSet.add(t)
      if (a.connection === 'online') online++
      if (isDispatchableAccount(a)) idle++
      if (['queued', 'dispatching', 'running'].includes(a.execution)) busy++
      if (a.connection !== 'online' || ['failed', 'delivery_uncertain'].includes(a.execution))
        error++
    }
    const pendingApprovals = this.fleet.approvals().filter((a) => a.status === 'pending').length
    return {
      total: accounts.length,
      drivers,
      connections,
      connection: { ...connections },
      executions,
      execution: { ...executions },
      online,
      idle,
      busy,
      error,
      offline: accounts.length - online,
      pendingApprovals,
      tags: [...tagSet],
    }
  }

  private fleetSummaryText(batchId?: string): string {
    const s = this.summary()
    return [
      `舰队概览：总数 ${s.total}；[真实协议] protocol=${s.drivers.protocol}；[Connector] connector=${s.drivers.connector}；[模拟] mock=${s.drivers.mock}`,
      `连接态：online=${s.connections.online}，reconnecting=${s.connections.reconnecting}，auth_required=${s.connections.auth_required}，unavailable=${s.connections.unavailable}`,
      `执行态：idle=${s.executions.idle}，completed=${s.executions.completed}，failed=${s.executions.failed}，running=${s.executions.running}，queued=${s.executions.queued}，dispatching=${s.executions.dispatching}，waiting_approval=${s.executions.waiting_approval}，delivery_uncertain=${s.executions.delivery_uncertain}`,
      `在线 ${s.online}，空闲可派发 ${s.idle}，忙碌 ${s.busy}，异常/离线 ${s.error}，待审批 ${s.pendingApprovals} 项`,
      `分组标签：${s.tags.length ? s.tags.join('、') : '无'}`,
      ...(batchId ? [`当前上下文批次：${batchId}`] : []),
    ].join('\n')
  }

  private formatAccountLine(a: Account): string {
    const tags = a.tags.length ? a.tags.join('、') : '未分组'
    return `[${driverLabel(a.driver)}] ${a.name}（${a.accountId}）· connection=${a.connection} · execution=${a.execution} · freshness=${a.freshness} · 标签=${tags} · ${a.step}`
  }

  private formatFleetSummary(s: FleetSummary): string {
    return [
      `舰队概览：共 ${s.total} 个账号（在线 ${s.online}，空闲可派发 ${s.idle}，忙碌 ${s.busy}，异常/离线 ${s.error}，待审批 ${s.pendingApprovals} 项）`,
      `驱动分布：[真实协议] ${s.drivers.protocol}（protocol）· [Connector] ${s.drivers.connector}（connector）· [模拟] ${s.drivers.mock}（mock）`,
      `连接态：online=${s.connections.online} · reconnecting=${s.connections.reconnecting} · auth_required=${s.connections.auth_required} · unavailable=${s.connections.unavailable}`,
      `执行态：idle=${s.executions.idle} · completed=${s.executions.completed} · failed=${s.executions.failed} · running=${s.executions.running} · queued=${s.executions.queued} · dispatching=${s.executions.dispatching} · waiting_approval=${s.executions.waiting_approval} · delivery_uncertain=${s.executions.delivery_uncertain}`,
      `分组标签：${s.tags.length ? s.tags.join('、') : '无'}`,
    ].join('\n')
  }

  private compactAccount(a: Account) {
    return {
      accountId: a.accountId,
      name: a.name,
      driver: a.driver,
      connection: a.connection,
      execution: a.execution,
      freshness: a.freshness,
      tags: a.tags,
      step: a.step,
      taskId: a.taskId,
    }
  }

  private compactResult(name: ToolName, data: unknown): string {
    let payload: unknown = data
    switch (name) {
      case 'list_muses':
        payload = (data as Account[]).map((a) => this.compactAccount(a))
        break
      case 'read_muse_chat': {
        const { sessionId, events } = data as ProtocolChatHistory
        payload = {
          sessionId,
          events: events.map(({ seq, role, text, files }) => ({
            seq,
            role,
            text,
            files: files?.map((file) => file.name),
          })),
        }
        break
      }
      case 'get_muse_status':
      case 'restore_muse_auth':
      case 'tag_muse':
        payload = this.compactAccount(data as Account)
        break
      case 'get_task_result': {
        const t = data as TaskResult
        payload = {
          ...t,
          result: t.result.slice(0, 3000),
          artifacts: t.artifacts.slice(0, 20),
        }
        break
      }
      case 'get_today_activity': {
        const act = data as Activity
        payload = {
          date: act.date,
          items: act.items.slice(0, 50).map((d) => ({
            accountId: d.accountId,
            completed: d.completed,
            failed: d.failed,
            approvals: d.approvals,
            highlights: d.highlights.slice(0, 3),
            anomalies: d.anomalies.slice(0, 3),
          })),
        }
        break
      }
      case 'list_pending_approvals':
        payload = (data as Approval[]).map((a) => ({
          id: a.id,
          accountId: a.accountId,
          taskId: a.taskId,
          action: a.action,
          url: a.url,
        }))
        break
      case 'list_schedules':
        payload = (data as Schedule[]).map((s) => ({
          id: s.id,
          name: s.name,
          kind: s.kind,
          enabled: s.enabled,
          timeOfDay: s.timeOfDay,
          lastSummary: s.lastSummary,
        }))
        break
      case 'reconcile_muse': {
        const r = data as ReconcileResult
        payload = { ...r, accounts: r.accounts.map((a) => this.compactAccount(a)) }
        break
      }
    }
    let text: string
    try {
      text = JSON.stringify(payload)
    } catch {
      text = String(payload)
    }
    return text.length > 8000 ? text.slice(0, 8000) + '…(已截断)' : text
  }

  private traceSummary(name: ToolName, res: ChatResponse): string {
    switch (name) {
      case 'preview_prompt_injection':
      case 'preview_batch':
        return res.preview
          ? `已生成预览（${res.preview.targets.length} 个账号，待人工确认）`
          : '已生成预览'
      case 'get_batch_status':
        return res.progress
          ? `批次 ${res.batchId ?? ''} · 已完成 ${res.progress.completed}/${res.progress.total}`
          : '已读取批次状态'
      case 'collect_and_summarize':
        return res.batchId ? `已生成批次 ${res.batchId.slice(0, 8)} 简报` : '已生成简报'
      case 'suggest_followup_plan':
        return '已生成后续跟进建议'
      default:
        return '完成'
    }
  }

  private summaryOf(name: ToolName, data: unknown): string {
    switch (name) {
      case 'load_skill':
        return '已加载技能 ' + (data as AgentSkill).slug
      case 'list_prompt_templates':
        return `共 ${(data as unknown[]).length} 个提示词模板`
      case 'list_skills':
        return `共 ${(data as unknown[]).length} 个可用技能`
      case 'read_muse_chat':
        return '已读取协议会话'
      case 'cancel_muse_chat':
        return '已请求停止生成'
      case 'get_fleet_summary': {
        const s = data as FleetSummary
        return `共 ${s.total} 个账号（真实协议 ${s.drivers.protocol} / Connector ${s.drivers.connector} / 模拟 ${s.drivers.mock}）`
      }
      case 'list_muses':
        return `返回 ${(data as Account[]).length} 个账号`
      case 'get_muse_status': {
        const a = data as Account
        return `[${driverLabel(a.driver)}] ${a.name} · ${a.connection}/${a.execution}/${a.freshness}`
      }
      case 'get_today_activity':
        return `读取 ${(data as Activity).items.length} 条日报`
      case 'get_task_result': {
        const t = data as TaskResult
        return `读取任务 ${t.id.slice(0, 8)}`
      }
      case 'list_pending_approvals':
        return `${(data as Approval[]).length} 项待审批`
      case 'list_schedules':
        return `${(data as Schedule[]).length} 个定时任务`
      case 'plan_batch': {
        const plan = data as PlanBatchResult
        return `生成 ${plan.items.length} 个分片（${plan.strategy}）`
      }
      case 'reconcile_muse': {
        const r = data as ReconcileResult
        return `对账 ${r.reconciled.length} 个账号${r.errors.length ? `，失败 ${r.errors.length} 个` : ''}`
      }
      case 'restore_muse_auth': {
        const a = data as Account
        return `恢复 ${a.name}（${a.connection}）`
      }
      case 'tag_muse': {
        const a = data as Account
        return `更新 ${a.name} 标签（${a.tags.join('、') || '无'}）`
      }
      default:
        return '完成'
    }
  }

  private local(message: string, batchId?: string): { name: ToolName; args: Record<string, unknown> } {
    const driver = detectDriver(message)
    if (/派发|分配|下发|布置/.test(message)) {
      const tag = this.fleet
        .accounts()
        .flatMap((a) => a.tags)
        .find((t) => message.includes(t))
      const instruction =
        message.replace(/^.*?(派发|分配|下发|布置)(任务)?[：:，,\s]*/, '').trim() ||
        '整理今日重点发现并生成简报'
      return {
        name: 'preview_batch',
        args: {
          instruction,
          ...(tag ? { tag } : {}),
          ...(driver ? { driver } : {}),
        },
      }
    }
    if (/概览|统计|汇总状态/.test(message)) return { name: 'get_fleet_summary', args: {} }
    if (/对账|同步状态/.test(message)) {
      const matched = this.fleet
        .accounts()
        .find((a) => message.includes(a.accountId) || message.includes(a.name))
      return {
        name: 'reconcile_muse',
        args: matched ? { accountId: matched.accountId } : {},
      }
    }
    if (/跟进|复核|重试失败|下一步/.test(message))
      return { name: 'suggest_followup_plan', args: { batchId } }
    if (/定时|巡检/.test(message)) return { name: 'list_schedules', args: {} }
    if (/审批/.test(message)) return { name: 'list_pending_approvals', args: {} }
    if (/今天|今日|复盘/.test(message)) return { name: 'get_today_activity', args: {} }
    if (/报告|简报|批次总结|汇总结果/.test(message))
      return { name: 'collect_and_summarize', args: { batchId } }
    if (/舰队|账号/.test(message))
      return { name: 'list_muses', args: driver ? { driver } : {} }
    return { name: 'get_batch_status', args: { batchId } }
  }

  private latestProgress(): { progress: Progress; batchId: string } | undefined {
    try {
      const batchId = this.latest()
      const status = this.reports.status(batchId)
      return { progress: status.progress, batchId }
    } catch {
      return undefined
    }
  }

  private refusal(toolName: string): ChatResponse {
    const latest = this.latestProgress()
    const action =
      toolName === 'dispatch_batch'
        ? '派发任务'
        : toolName === 'run_schedule'
          ? '立即执行定时任务'
          : `调用高风险工具「${toolName}」`
    return {
      message:
        `出于安全边界，${action}（${toolName}）必须由用户在界面中人工确认后才能执行，主控智能体不能代替您直接派发或运行。` +
        '请先核对预览卡片 / 批次 / 定时任务内容，再手动点击确认按钮。',
      ...(latest ? { progress: latest.progress, batchId: latest.batchId } : {}),
      toolTrace: [{ name: toolName, ok: false, summary: '需要人工确认，已拒绝自动执行' }],
    }
  }

  private async runAgentLoop(
    message: string,
    batchId: string | undefined,
    history: ChatHistoryItem[],
    toolDefs: unknown[],
    context: TurnContext,
  ): Promise<ChatResponse | undefined> {
    const fleetSummaryText = this.fleetSummaryText(batchId)
    const catalog = this.fleet.skills.buildSkillCatalogText()
    const messages: AgentMessage[] = [
      ...history.map((h) => ({ role: h.role, content: h.content })),
      { role: 'user', content: message },
    ]
    const trace: ToolTraceEntry[] = []
    let lastFormatted: string | undefined
    let lastContent: string | null = null

    for (let round = 0; round < MAX_AGENT_ROUNDS; round++) {
      if (round > 0 && context.sessionId) {
        context.steering.push(...this.fleet.agentSessions.drainSteering(context.sessionId))
      }
      const step = await this.reports.llm.agentStep(
        messages,
        toolDefs,
        fleetSummaryText,
        catalog,
        [...context.skills.values()],
        [...context.steering],
      )
      if (step.content) lastContent = step.content

      if (!step.toolCalls.length) {
        if (step.content) {
          return { message: step.content, ...(trace.length ? { toolTrace: trace } : {}) }
        }
        if (round === 0) return undefined
        break
      }

      // Human confirmation boundary: refuse disallowed calls outright, NEVER fall back to local().
      const disallowed = step.toolCalls.find(
        (call) => !LLM_ALLOWED_TOOLS.has(call.name as ToolName),
      )
      if (disallowed) return this.refusal(disallowed.name)

      const assistantToolCalls = step.toolCalls.map((call) => ({
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) },
      }))
      const toolResults: Array<{ id: string; content: string }> = []

      for (const call of step.toolCalls) {
        const name = call.name as ToolName
        const args: Record<string, unknown> = { ...(call.args ?? {}) }
        if (
          batchId &&
          ['get_batch_status', 'collect_and_summarize', 'suggest_followup_plan'].includes(name)
        ) {
          args.batchId ??= batchId
        }
        try {
          if (RICH_TOOLS.has(name)) {
            const presented = await this.present(name, args)
            trace.push({ name, ok: true, summary: this.traceSummary(name, presented) })
            return { ...presented, toolTrace: [...trace] }
          }
          const data = await this.call(name, args)
          if (name === 'load_skill') {
            const skill = data as AgentSkill
            context.skills.set(skill.slug, skill.instructions)
          }
          const formatted = this.formatTool(name, data)
          lastFormatted = formatted.message
          trace.push({ name, ok: true, summary: this.summaryOf(name, data) })
          toolResults.push({ id: call.id, content: this.compactResult(name, data) })
        } catch (err) {
          const reason = err instanceof Error ? err.message : '工具执行失败'
          trace.push({ name, ok: false, summary: reason })
          toolResults.push({
            id: call.id,
            content: JSON.stringify({ ok: false, error: reason }),
          })
        }
      }

      messages.push({
        role: 'assistant',
        content: step.content ?? null,
        tool_calls: assistantToolCalls,
      })
      for (const result of toolResults) {
        messages.push({ role: 'tool', tool_call_id: result.id, content: result.content })
      }
    }

    if (lastFormatted) {
      return { message: lastFormatted, ...(trace.length ? { toolTrace: trace } : {}) }
    }
    if (lastContent) {
      return { message: lastContent, ...(trace.length ? { toolTrace: trace } : {}) }
    }
    if (trace.length) {
      return {
        message: trace.map((t) => `${t.ok ? '✓' : '✗'} ${t.name}：${t.summary}`).join('\n'),
        toolTrace: trace,
      }
    }
    return undefined
  }

  private async chatWithLegacyIntent(
    message: string,
    batchId: string | undefined,
    toolDefs: unknown[],
  ): Promise<ChatResponse | 'fallback'> {
    const intent = await this.reports.llm.intent(message, toolDefs)
    if (intent && 'reply' in intent && intent.reply) {
      return { message: intent.reply }
    }
    if (intent && 'name' in intent && intent.name) {
      const name = intent.name as ToolName
      if (!LLM_ALLOWED_TOOLS.has(name)) return this.refusal(intent.name)
      const args = intent.args ?? {}
      if (
        batchId &&
        ['get_batch_status', 'collect_and_summarize', 'suggest_followup_plan'].includes(name)
      ) {
        args.batchId ??= batchId
      }
      return await this.present(name, args)
    }
    return 'fallback'
  }

  async compactSession(
    sessionId: string,
    fromNodeId?: string | null,
    meta?: Pick<ChatResponse, 'slashCommand' | 'appliedSteering' | 'loadedSkills'>,
  ): Promise<CompactSessionResponse> {
    const sessions = this.fleet.agentSessions
    const session = sessions.ensureSession(sessionId)
    const parentId = fromNodeId === undefined ? session.activeNodeId : fromNodeId
    const turns = sessions.getContextHistory(sessionId, parentId, session.nodeCount)
    const content = await this.reports.llm.compactConversation(turns)
    const compactNode = sessions.appendNode({
      sessionId,
      parentId,
      role: 'compact',
      content,
      label: '会话记忆',
      meta,
    })
    return { session: sessions.ensureSession(sessionId), compactNode, compactedCount: turns.length }
  }

  async chat(
    message: string,
    batchId?: string,
    history: ChatHistoryItem[] = [],
    opts: ChatOptions = {},
  ): Promise<ChatResponse> {
    const sessions = this.fleet.agentSessions
    const command = message.startsWith('/') ? message.split(/\s+/, 1)[0] : undefined
    const skills = new Map<string, string>()
    for (const slug of opts.activeSkills ?? []) {
      const skill = this.loadSkill(slug)
      skills.set(skill.slug, skill.instructions)
    }
    if (opts.parentNodeId && !opts.sessionId) throw new Error('节点不属于当前会话')
    const persist = opts.persist ?? Boolean(opts.sessionId || command === '/compact')
    const session = persist ? sessions.ensureSession(opts.sessionId, message) : undefined
    const parentId =
      opts.parentNodeId === undefined ? (session?.activeNodeId ?? null) : opts.parentNodeId
    if (session && (session.nodeCount || opts.parentNodeId !== undefined)) {
      history = sessions.getContextHistory(session.id, parentId)
    }
    const steering = session ? sessions.drainSteering(session.id) : []
    if (opts.steeringNote) steering.push(opts.steeringNote)
    const context: TurnContext = { sessionId: session?.id, skills, steering }
    const metadata = () => ({
      ...(command ? { slashCommand: command } : {}),
      ...(skills.size ? { loadedSkills: [...skills.keys()] } : {}),
      ...(steering.length ? { appliedSteering: steering } : {}),
    })

    if (command === '/compact') {
      if (!session) return { message: '请先选择要压缩的会话。', ...metadata() }
      const { compactNode } = await this.compactSession(session.id, parentId, metadata())
      return {
        message: compactNode.content,
        sessionId: session.id,
        nodeId: compactNode.id,
        parentNodeId: parentId,
        ...metadata(),
      }
    }

    const user =
      session && sessions.appendNode({ sessionId: session.id, parentId, role: 'user', content: message })
    const result = command
      ? await this.slash(command, message.slice(command.length).trim(), batchId, history, context)
      : await this.respond(message, batchId, history, context)
    const response = { ...result, ...metadata() }
    if (!user) return response
    const node = sessions.appendNode({
      sessionId: user.sessionId,
      parentId: user.id,
      role: 'assistant',
      content: response.message,
      meta: response,
    })
    return { ...response, sessionId: node.sessionId, nodeId: node.id, parentNodeId: node.parentId }
  }

  private async slash(
    command: string,
    args: string,
    batchId: string | undefined,
    history: ChatHistoryItem[],
    context: TurnContext,
  ): Promise<ChatResponse> {
    if (command === '/help') {
      return {
        message: [
          '/help 帮助 · /fleet 舰队概览 · /reconcile 对账过时账号 · /compact 压缩当前分支',
          '/skill <技能> [任务] 加载技能 · /inject <模板> [驱动] [tag=标签] [补充说明] 预览注入',
          '模板快捷命令：' +
            this.fleet.prompts
              .list()
              .map((t) => '/' + t.slug)
              .join('、'),
          '可用技能：' +
            this.fleet.skills
              .list()
              .filter((s) => s.enabled)
              .map((s) => s.slug)
              .join('、'),
        ].join('\n'),
      }
    }
    if (command === '/fleet' || command === '/reconcile') {
      const name = command === '/fleet' ? 'get_fleet_summary' : 'reconcile_muse'
      const data = await this.call(name, name === 'reconcile_muse' ? { staleOnly: true } : {})
      return {
        ...this.formatTool(name, data),
        toolTrace: [{ name, ok: true, summary: this.summaryOf(name, data) }],
      }
    }
    const first = args.split(/\s+/, 1)[0]
    const rest = args.slice(first.length).trim()
    if (command === '/skill') {
      const skill = this.fleet.skills.list().find((s) => s.slug === first && s.enabled)
      if (!skill) return { message: '未找到可用技能。输入 /help 查看技能列表。' }
      context.skills.set(skill.slug, skill.instructions)
      return rest ? this.respond(rest, batchId, history, context) : this.formatTool('load_skill', skill)
    }
    const slug = command === '/inject' ? first : command.slice(1)
    if (!this.fleet.prompts.list().some((t) => t.slug === slug)) {
      return { message: '未找到命令或模板。输入 /help 查看可用命令和模板。' }
    }
    let note = command === '/inject' ? rest : args
    let driver: DriverKind | undefined
    let tag: string | undefined
    const tags = this.summary().tags
    while (note) {
      const token = note.split(/\s+/, 1)[0]
      const driverHint = token.match(
        /^(?:driver[=:])?(mock|protocol|connector|模拟|真实协议|真实|协议|连接器)$/i,
      )
      const tagHint = token.match(/^(?:tag[=:]|#|标签[=:：])(.+)$/)
      if (driverHint && !driver) driver = detectDriver(driverHint[1])
      else if (!tag && (tagHint || tags.includes(token))) tag = tagHint?.[1] ?? token
      else break
      note = note.slice(token.length).trim()
    }
    const name = 'preview_prompt_injection'
    try {
      const card = await this.present(name, { slug, driver, tag, customInstruction: note || undefined })
      return { ...card, toolTrace: [{ name, ok: true, summary: this.traceSummary(name, card) }] }
    } catch (err) {
      const reason = err instanceof Error ? err.message : ''
      if (/混合派发|明确选择派发范围/.test(reason)) {
        return {
          message: `不同驱动不能混合派发。请明确选择派发范围，例如 /inject ${slug} mock、/inject ${slug} protocol 或 /inject ${slug} connector。`,
        }
      }
      if (reason.startsWith('没有可用的')) return { message: reason + '，请检查驱动、标签和在线状态。' }
      throw err
    }
  }

  private async respond(
    message: string,
    batchId: string | undefined,
    history: ChatHistoryItem[],
    context: TurnContext,
  ): Promise<ChatResponse> {
    const local = this.local(message, batchId)
    if (this.fleet.prefs.value.enabled) {
      try {
        const toolDefs = LLM_TOOL_ORDER.map((name) => {
          const tool = tools[name]
          return {
            type: 'function',
            function: {
              name,
              description: tool.description,
              parameters: zodToJsonSchema(tool.schema, { $refStrategy: 'none' }),
            },
          }
        })
        // Preserve custom `intent` overrides (e.g. tests or downstream monkey-patches).
        const customIntent = this.reports.llm.intent !== Llm.prototype.intent
        if (customIntent) {
          const legacy = await this.chatWithLegacyIntent(message, batchId, toolDefs)
          if (legacy !== 'fallback') return legacy
        } else {
          const result = await this.runAgentLoop(message, batchId, history, toolDefs, context)
          if (result) return result
        }
      } catch (err) {
        if (local.name === 'collect_and_summarize') {
          const reason = err instanceof Error ? err.message : '模型暂时不可用'
          return { message: `${reason}，请检查「设置 → 常规与模型」或代理配置后重试。` }
        }
      }
    }
    if (
      local.name === 'get_batch_status' &&
      !batchId &&
      !this.fleet.dispatch.list().some((b) => b.status === 'dispatched')
    ) {
      const online = this.fleet.accounts().filter((a) => a.connection === 'online').length
      return {
        message: `当前共有 ${this.fleet.accounts().length} 个账号（在线 ${online} 个），尚无已派发批次。你可以点击「新建批次」或在下方输入「给调研组派发任务：...」来预览派发计划。`,
      }
    }
    try {
      return await this.present(local.name, local.args)
    } catch (err) {
      const reason = err instanceof Error ? err.message : ''
      if (local.name === 'preview_batch' && /混合派发|明确选择派发范围/.test(reason)) {
        const accounts = this.fleet.accounts()
        const idleOf = (d: DriverKind) =>
          accounts.filter((a) => a.driver === d && isDispatchableAccount(a)).length
        return {
          message:
            `当前存在多类可用账号（[真实协议] ${idleOf('protocol')} 个 · [Connector] ${idleOf('connector')} 个 · [模拟] ${idleOf('mock')} 个空闲），` +
            '模拟与真实账号以及不同真实接入驱动之间不能在同一批次混合派发。' +
            '请明确指定派发范围，例如「给真实协议账号派发任务：...」「给 Connector 账号派发任务：...」或「给模拟账号派发任务：...」。',
        }
      }
      throw err
    }
  }

  private async present(name: ToolName, args: unknown): Promise<ChatResponse> {
    if (!LLM_ALLOWED_TOOLS.has(name)) throw new Error('必须由用户确认')
    const data = await this.call(name, args)
    return this.formatTool(name, data)
  }

  private formatTool(name: ToolName, data: unknown): ChatResponse {
    switch (name) {
      case 'list_prompt_templates':
        return {
          message:
            (data as PromptTemplate[]).map((t) => `/${t.slug} · ${t.name}`).join('\n') || '暂无模板',
        }
      case 'list_skills':
        return {
          message:
            (data as AgentSkill[]).map((s) => `${s.slug} · ${s.name}`).join('\n') || '暂无可用技能',
        }
      case 'load_skill': {
        const skill = data as AgentSkill
        return {
          message: `已加载技能 ${skill.slug} · ${skill.name}\n${skill.description}`,
          loadedSkills: [skill.slug],
        }
      }
      case 'read_muse_chat': {
        const { events } = data as ProtocolChatHistory
        const lines = events.map((e) => `${e.role}：${e.text || e.card?.title || '（附件）'}`)
        return { message: lines.join('\n') || '暂无会话消息。' }
      }
      case 'cancel_muse_chat':
        return { message: '已请求停止生成。' }
      case 'preview_prompt_injection':
      case 'preview_batch':
        return {
          message: '已冻结目标账号，请核对指令和范围后确认。',
          preview: data as BatchPreview,
        }
      case 'get_batch_status': {
        const b = data as BatchStatus
        return {
          message: b.batch.instruction + '\n' + metrics(b.progress),
          progress: b.progress,
          batchId: b.batch.id,
          ...(b.report ? { report: b.report } : {}),
        }
      }
      case 'collect_and_summarize': {
        const report = data as BatchSummary
        return {
          message: metrics(report.progress),
          report,
          progress: report.progress,
          batchId: report.batchId,
        }
      }
      case 'list_pending_approvals': {
        const pending = data as Approval[]
        return {
          message:
            '待审批 ' +
            pending.length +
            ' 项。\n' +
            pending.map((a) => this.fleet.registry.get(a.accountId).name + ' · ' + a.action).join('\n'),
        }
      }
      case 'get_today_activity': {
        const { items, date } = data as Activity
        const sum = (key: 'completed' | 'failed' | 'approvals') =>
          items.reduce((n, d) => n + d[key], 0)
        return {
          message:
            date +
            ' 完成 ' +
            sum('completed') +
            ' 项，失败 ' +
            sum('failed') +
            ' 项，发起审批 ' +
            sum('approvals') +
            ' 次。\n' +
            [...new Set(items.flatMap((d) => d.highlights))].slice(0, 4).join('\n'),
        }
      }
      case 'list_muses': {
        const list = data as Account[]
        if (!list.length) return { message: '没有符合条件的 Muse 账号。' }
        return { message: list.map((a) => this.formatAccountLine(a)).join('\n') }
      }
      case 'get_muse_status':
        return { message: this.formatAccountLine(data as Account) }
      case 'get_fleet_summary':
        return { message: this.formatFleetSummary(data as FleetSummary) }
      case 'plan_batch': {
        const plan = data as PlanBatchResult
        const lines = plan.items.length
          ? plan.items.map((item, i) => `${i + 1}. ${item}`)
          : ['（单条广播指令，无分片项）']
        return {
          message: [
            `已生成任务拆解方案（策略：${plan.strategy}，分片：${plan.items.length} 项，${plan.usedLlm ? 'AI 模型' : '本地规则'}）：`,
            `执行指令模板：${plan.instruction}`,
            ...lines,
            `拆解说明：${plan.reasoning}`,
          ].join('\n'),
        }
      }
      case 'reconcile_muse': {
        const r = data as ReconcileResult
        if (!r.reconciled.length && !r.errors.length) {
          return { message: '当前没有需要人工对账的过时（stale）或待核查（delivery_uncertain）账号。' }
        }
        const lines = r.accounts.map((a) => this.formatAccountLine(a))
        const errorLines = r.errors.map((e) => `${e.accountId}：${e.error}`)
        return {
          message: [
            `已完成对账 ${r.reconciled.length} 个账号（共扫描 ${r.total} 个）：`,
            ...lines,
            ...(errorLines.length ? [`对账失败 ${errorLines.length} 个：`, ...errorLines] : []),
          ].join('\n'),
        }
      }
      case 'restore_muse_auth':
        return {
          message: `已请求恢复在线会话：${this.formatAccountLine(data as Account)}`,
        }
      case 'tag_muse':
        return {
          message: `已更新分组标签：${this.formatAccountLine(data as Account)}`,
        }
      case 'get_task_result': {
        const t = data as TaskResult
        return { message: t.result || '暂无结果', batchId: t.batchId }
      }
      case 'suggest_followup_plan': {
        const plan = data as FollowUpPlan
        const lines = plan.recommendations.map((r, i) => `${i + 1}. ${r.title}：${r.summary}`)
        return {
          message: `已生成需人工审核的后续跟进建议（${metrics(plan.progress)}）：\n` + lines.join('\n'),
          progress: plan.progress,
          batchId: plan.batchId,
        }
      }
      case 'list_schedules': {
        const list = data as Schedule[]
        return {
          message:
            `当前共有 ${list.length} 个定时任务：\n` +
            list
              .map((s) => `${s.name}（${s.enabled ? '启用' : '暂停'}）· ${s.lastSummary}`)
              .join('\n'),
        }
      }
      case 'run_schedule': {
        const s = data as Schedule
        return { message: `已执行「${s.name}」：${s.lastSummary}` }
      }
      default:
        throw new Error('必须由用户确认')
    }
  }
}
