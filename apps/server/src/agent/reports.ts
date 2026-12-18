import { createHash } from 'node:crypto'
import type {
  Artifact,
  BatchStatus,
  BatchSummary,
  FollowUpItem,
  FollowUpPlan,
  Progress,
  Task,
  TaskDigest,
  TaskResult,
} from '@muse/shared'
import type { Fleet } from '../core/fleet.js'
import { now } from '../drivers/mock.js'
import { Llm } from './llm.js'

export class Reports {
  readonly llm: Llm
  constructor(private fleet: Fleet) {
    this.llm = new Llm(fleet.prefs, fleet.proxyPrefs, fleet.protocol.bridge)
  }
  get db() {
    return this.fleet.db
  }
  progress(id: string) {
    return this.db.one<Progress>(
      `SELECT count(*) total,
   count(*) FILTER(WHERE execution='completed') completed,
   count(*) FILTER(WHERE execution='failed') failed,
   count(*) FILTER(WHERE execution='waiting_approval') waiting,
   count(*) FILTER(WHERE execution='delivery_uncertain') uncertain,
   count(*) FILTER(WHERE execution IN ('running','dispatching')) running,
   count(*) FILTER(WHERE execution='queued') queued,
   coalesce(round(100.0*count(*) FILTER(WHERE execution='completed')/count(*),1),0) percent
   FROM tasks WHERE batchId=?`,
      id,
    )!
  }
  status(id: string): BatchStatus {
    const batch = this.fleet.dispatch.batch(id)
    const report = this.db.one<{ payload: string }>(
      'SELECT payload FROM batch_summaries WHERE batchId=?',
      id,
    )
    return {
      batch,
      progress: this.progress(id),
      tasks: this.db.all<Task>('SELECT * FROM tasks WHERE batchId=? ORDER BY rowid', id),
      report: report ? JSON.parse(report.payload) : null,
    }
  }
  task(id: string): TaskResult {
    const task = this.db.one<Task>('SELECT * FROM tasks WHERE id=?', id)
    if (!task) throw new Error('任务不存在')
    return { ...task, artifacts: this.db.all<Artifact>('SELECT * FROM artifacts WHERE taskId=?', id) }
  }
  private async digest(task: Task): Promise<TaskDigest> {
    const model = this.llm.model + '#v1'
    const hash = createHash('sha256').update(task.result).digest('hex')
    const cached = this.db.one<TaskDigest>(
      'SELECT * FROM task_digests WHERE taskId=? AND hash=? AND model=?',
      task.id,
      hash,
      model,
    )
    if (cached) return cached
    const summary =
      this.llm.model === 'local'
        ? task.result.slice(0, 300)
        : await this.llm.summarize('单任务摘要', [task.result.slice(0, 10000)])
    await this.db.write(
      () =>
        this.db.run('INSERT OR IGNORE INTO task_digests VALUES(?,?,?,?)', task.id, hash, model, summary),
      true,
    )
    return { taskId: task.id, hash, model, summary }
  }
  private async combine(level: string, lines: string[]) {
    if (this.llm.model !== 'local') return this.llm.summarize(level, lines)
    const counts = new Map<string, number>()
    for (const line of lines) counts.set(line, (counts.get(line) ?? 0) + 1)
    return [...counts].map(([line, count]) => (count > 1 ? '×' + count + ' ' : '') + line).join('\n')
  }
  async summarize(batchId: string): Promise<BatchSummary> {
    const snapshot = this.status(batchId)
    const results = snapshot.tasks.filter((t) => t.execution === 'completed' || t.execution === 'failed')
    const groups: string[] = []
    for (let i = 0; i < results.length; i += 10) {
      const digests: TaskDigest[] = []
      const chunk = results.slice(i, i + 10)
      for (let j = 0; j < chunk.length; j += 3)
        digests.push(...(await Promise.all(chunk.slice(j, j + 3).map((t) => this.digest(t)))))
      groups.push(
        await this.combine(
          '分组摘要',
          digests.map((d, index) => (chunk[index].execution === 'failed' ? '异常 · ' : '') + d.summary),
        ),
      )
    }
    const summary = groups.length ? await this.combine('全局简报', groups) : '暂无终态结果。'
    const report = {
      batchId,
      summary,
      groups,
      evidence: results.map((t) => t.id),
      createdAt: now(),
      progress: snapshot.progress,
    }
    await this.db.write(() => {
      this.db.run(
        'INSERT OR REPLACE INTO batch_summaries VALUES(?,?,?)',
        batchId,
        report.createdAt,
        JSON.stringify(report),
      )
      this.db.afterCommit(this.fleet.hub.batches)
    }, true)
    return report
  }
  suggestFollowUp(batchId: string): FollowUpPlan {
    const snapshot = this.status(batchId)
    const accounts = new Map(this.fleet.accounts().map((a) => [a.accountId, a]))
    const recommendations: FollowUpItem[] = []

    const failedTasks = snapshot.tasks.filter((t) => t.execution === 'failed')
    if (failedTasks.length > 0) {
      const retryableIds = failedTasks
        .map((t) => t.accountId)
        .filter((id) => {
          const a = accounts.get(id)
          return a && a.connection === 'online' && ['idle', 'completed', 'failed'].includes(a.execution)
        })
      const uniqueInstructions = [...new Set(failedTasks.map((t) => t.instruction))]
      recommendations.push({
        title: `重试 ${failedTasks.length} 项失败任务`,
        kind: 'retry_failed',
        summary:
          retryableIds.length > 0
            ? `原账号中有 ${retryableIds.length} 个当前在线空闲，可直接复测；其余失败项可改为分片重新分配。`
            : '原失败账号当前不可用，建议使用均衡路由重新分配给空闲节点。',
        draft:
          uniqueInstructions.length > 1
            ? {
                instruction: '补跑失败分片：{{item}}',
                strategy: 'shard',
                items: uniqueInstructions,
              }
            : {
                instruction: uniqueInstructions[0] ?? snapshot.batch.instruction,
                ...(retryableIds.length > 0
                  ? { accountIds: retryableIds, strategy: 'broadcast' }
                  : { strategy: 'least_busy', limit: failedTasks.length }),
              },
      })
    }

    const uncertainTasks = snapshot.tasks.filter((t) => t.execution === 'delivery_uncertain')
    if (uncertainTasks.length > 0) {
      const names = uncertainTasks
        .map((t) => accounts.get(t.accountId)?.name ?? t.accountId)
        .join('、')
      recommendations.push({
        title: `优先对账 ${uncertainTasks.length} 项未确认投递`,
        kind: 'reconcile_uncertain',
        summary: `涉及账号：${names}。系统不会自动重发，请先在账号详情或健康巡检中完成历史对账，确认未送达后再派单。`,
      })
    }

    const completedTasks = snapshot.tasks.filter((t) => t.execution === 'completed')
    if (completedTasks.length > 0) {
      recommendations.push({
        title: '发起二次交叉复核与深度提炼',
        kind: 'deep_dive',
        summary: `本批次已完成 ${completedTasks.length}/${snapshot.progress.total} 项。可抽取 2 个最空闲的 Muse 对核心结论做交叉验证与差异复核。`,
        draft: {
          instruction: `请针对上一批次任务「${snapshot.batch.instruction.slice(0, 120)}」的产出做交叉复核，重点核查数据一致性与遗漏风险。`,
          strategy: 'least_busy',
          limit: 2,
        },
      })
    }

    if (!recommendations.length) {
      recommendations.push({
        title: '等待当前任务收敛',
        kind: 'deep_dive',
        summary: `当前仍有 ${snapshot.progress.running + snapshot.progress.queued} 项在执行/排队、${snapshot.progress.waiting} 项待审批，建议待首批结果返回后再制定跟进计划。`,
      })
    }

    return {
      batchId,
      generatedAt: now(),
      progress: snapshot.progress,
      recommendations,
    }
  }
}
