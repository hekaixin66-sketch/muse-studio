import type {
  Activity,
  Account,
  Approval,
  BatchPreview,
  BatchStatus,
  BatchSummary,
  ChatResponse,
  FollowUpPlan,
  Progress,
  Schedule,
  TaskResult,
} from '@muse/shared'
import type { Fleet } from '../core/fleet.js'
import { Reports } from './reports.js'
import { tools, type ToolName } from './contracts.js'
import { zodToJsonSchema } from 'zod-to-json-schema'

const LLM_ALLOWED_TOOLS = new Set<ToolName>([
  'list_muses',
  'get_muse_status',
  'get_today_activity',
  'get_batch_status',
  'get_task_result',
  'collect_and_summarize',
  'suggest_followup_plan',
  'list_pending_approvals',
  'list_schedules',
  'preview_batch',
])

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
      case 'list_muses':
        return f.accounts()
      case 'get_muse_status':
        return f.registry.get(tools[name].schema.parse(args).accountId)
      case 'get_today_activity':
        return f.activity.read(tools[name].schema.parse(args).date)
      case 'preview_batch':
        return f.dispatch.previewBatch(tools[name].schema.parse(args), {
          includeConfirmToken: !opts?.fromMcp,
        })
      case 'dispatch_batch': {
        const parsed = tools[name].schema.parse(args)
        return f.dispatch.dispatchBatch(parsed.batchId, parsed.confirmToken)
      }
      case 'get_batch_status':
        return this.reports.status(tools[name].schema.parse(args).batchId ?? this.latest())
      case 'get_task_result':
        return this.reports.task(tools[name].schema.parse(args).taskId)
      case 'collect_and_summarize':
        return this.reports.summarize(tools[name].schema.parse(args).batchId ?? this.latest())
      case 'suggest_followup_plan':
        return this.reports.suggestFollowUp(tools[name].schema.parse(args).batchId ?? this.latest())
      case 'list_pending_approvals':
        return f.approvals().filter((a) => a.status === 'pending')
      case 'list_schedules':
        return f.scheduler.list()
      case 'run_schedule':
        return f.scheduler.runNow(tools[name].schema.parse(args).scheduleId)
      default:
        throw new Error('未知工具')
    }
  }
  private local(message: string, batchId?: string) {
    if (/派发|分配|下发|布置/.test(message)) {
      const tag = this.fleet
        .accounts()
        .flatMap((a) => a.tags)
        .find((t) => message.includes(t))
      const instruction =
        message.replace(/^.*?(派发|分配|下发|布置)(任务)?[：:，,\s]*/, '').trim() ||
        '整理今日重点发现并生成简报'
      return { name: 'preview_batch', args: { instruction, tag } }
    }
    if (/跟进|复核|重试失败|下一步/.test(message))
      return { name: 'suggest_followup_plan', args: { batchId } }
    if (/定时|巡检/.test(message)) return { name: 'list_schedules', args: {} }
    if (/审批/.test(message)) return { name: 'list_pending_approvals', args: {} }
    if (/今天|今日|复盘/.test(message)) return { name: 'get_today_activity', args: {} }
    if (/报告|简报|批次总结|汇总结果/.test(message))
      return { name: 'collect_and_summarize', args: { batchId } }
    if (/舰队|账号/.test(message)) return { name: 'list_muses', args: {} }
    return { name: 'get_batch_status', args: { batchId } }
  }
  async chat(message: string, batchId?: string): Promise<ChatResponse> {
    const local = this.local(message, batchId)
    if (this.fleet.prefs.value.enabled) {
      try {
        const allowed = Object.entries(tools).filter(([key]) => LLM_ALLOWED_TOOLS.has(key as ToolName))
        const intent = await this.reports.llm.intent(
          message,
          allowed.map(([name, tool]) => ({
            type: 'function',
            function: {
              name,
              description: tool.description,
              parameters: zodToJsonSchema(tool.schema, { $refStrategy: 'none' }),
            },
          })),
        )
        if (intent && 'reply' in intent && intent.reply) {
          return { message: intent.reply }
        }
        if (intent && 'name' in intent && intent.name && LLM_ALLOWED_TOOLS.has(intent.name as ToolName)) {
          if (batchId && ['get_batch_status', 'collect_and_summarize'].includes(intent.name))
            intent.args.batchId ??= batchId
          return await this.present(intent.name as ToolName, intent.args)
        }
      } catch (err) {
        if (local.name === 'collect_and_summarize') {
          const reason = err instanceof Error ? err.message : '模型暂时不可用'
          return { message: `${reason}，请检查「设置 → 常规与模型」或代理配置后重试。` }
        }
      }
    }
    if (local.name === 'get_batch_status' && !batchId && !this.fleet.dispatch.list().some((b) => b.status === 'dispatched')) {
      const online = this.fleet.accounts().filter((a) => a.connection === 'online').length
      return {
        message: `当前共有 ${this.fleet.accounts().length} 个账号（在线 ${online} 个），尚无已派发批次。你可以点击「新建批次」或在下方输入「给调研组派发任务：...」来预览派发计划。`,
      }
    }
    return this.present(local.name as ToolName, local.args)
  }
  private async present(name: ToolName, args: unknown): Promise<ChatResponse> {
    if (!LLM_ALLOWED_TOOLS.has(name)) throw new Error('必须由用户确认')
    const data = await this.call(name, args)
    switch (name) {
      case 'preview_batch':
        return { message: '已冻结目标账号，请核对指令和范围后确认。', preview: data as BatchPreview }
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
        const sum = (key: 'completed' | 'failed' | 'approvals') => items.reduce((n, d) => n + d[key], 0)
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
      case 'list_muses':
        return { message: (data as Account[]).map((a) => a.name + ' · ' + a.step).join('\n') }
      case 'get_muse_status': {
        const a = data as Account
        return { message: a.name + ' · ' + a.connection + ' · ' + a.step + ' · ' + a.freshness }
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
