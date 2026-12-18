import { useMemo, useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import type {
  Activity,
  Approval,
  BatchPreview,
  BatchStatus,
  ExecutionState,
  FollowUpPlan,
  Schedule,
  ScheduleKind,
} from '@muse/shared'
import {
  api,
  Badge,
  client,
  clock,
  duration,
  Evidence,
  execution,
  Meter,
  MuseAvatar,
  UiIcon,
  useData,
  useFleet,
} from './common'

const lanes: [string, ExecutionState[], string][] = [
  ['排队中', ['queued'], 'var(--offline)'],
  ['执行中', ['running', 'dispatching'], 'var(--info)'],
  ['待审批', ['waiting_approval'], 'var(--warn)'],
  ['已完成', ['completed'], 'var(--ok)'],
  ['失败 / 待核查', ['failed', 'delivery_uncertain'], 'var(--danger)'],
]

function download(status: BatchStatus, format: 'csv' | 'md', name: (id: string) => string) {
  const rows = [
    ['账号', '任务', '状态', '结果', '证据 ID'],
    ...status.tasks.map((t) => [
      name(t.accountId),
      t.instruction,
      execution[t.execution],
      t.result,
      t.id,
    ]),
  ]
  const csv = (s: string) => '"' + (/^[\s]*[=+@-]/.test(s) ? "'" : '') + s.replaceAll('"', '""') + '"'
  const escape = (s: string) =>
    s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('|', '\\|').replace(/\r?\n/g, '<br>')
  const text =
    format === 'csv'
      ? '\uFEFF' + rows.map((r) => r.map(csv).join(',')).join('\r\n')
      : '# ' +
        escape(status.batch.instruction) +
        '\n\n' +
        rows
          .map((r, i) => '| ' + r.map(escape).join(' | ') + ' |' + (i ? '' : '\n|---|---|---|---|---|'))
          .join('\n') +
        '\n\n' +
        escape(status.report?.summary ?? '')
  const link = document.createElement('a')
  link.href = URL.createObjectURL(
    new Blob([text], {
      type: format === 'csv' ? 'text/csv;charset=utf-8' : 'text/markdown;charset=utf-8',
    }),
  )
  link.download = 'Muse-' + status.batch.id + '.' + format
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}

export function Batches({ selected, select }: { selected: string; select: (id: string) => void }) {
  const { accounts, openTask, openNewBatch, settings, now } = useFleet()
  const { data: batches, isLoading: loadingList } = useData<BatchPreview[]>('batches')
  const id = selected || batches?.[0]?.id || ''
  const { data: b, isLoading: loadingBatch } = useData<BatchStatus>('batches/' + id, !!id)
  const [viewMode, setViewMode] = useState<'kanban' | 'table'>('kanban')
  const [filterState, setFilterState] = useState('')
  const [search, setSearch] = useState('')

  const getAccount = (accountId: string) => accounts.find((a) => a.accountId === accountId)
  const name = (accountId: string) => getAccount(accountId)?.name ?? accountId

  const summary = useMutation({
    mutationFn: (batch: string) => api('batches/' + batch + '/summary', {}),
    onSuccess: (_, batch) => client.invalidateQueries({ queryKey: ['batches/' + batch] }),
  })

  const followup = useMutation({
    mutationFn: (batch: string) => api<FollowUpPlan>('batches/' + batch + '/followup', {}),
  })

  const filteredTasks = useMemo(() => {
    if (!b) return []
    const q = search.trim().toLowerCase()
    return b.tasks.filter((t) => {
      if (filterState && t.execution !== filterState) return false
      if (q && ![name(t.accountId), t.instruction, t.result].join(' ').toLowerCase().includes(q)) return false
      return true
    })
  }, [b, filterState, search, accounts])

  return (
    <>
      <div className="tools">
        <h1>
          批次任务看板 <small>{batches?.length ?? 0}</small>
        </h1>
        <div className="flex items-center gap-2 flex-wrap">
          <select
            className="max-w-full"
            value={id}
            aria-label="切换批次"
            onChange={(e) => select(e.target.value)}
          >
            {batches?.map((v) => (
              <option key={v.id} value={v.id}>
                {v.instruction.slice(0, 32)} · {clock(v.createdAt, settings?.timezone, true)}
              </option>
            ))}
          </select>
          <button className="primary" onClick={() => openNewBatch()}>
            <UiIcon icon="lucide:plus" size={14} />
            新建批次
          </button>
        </div>
      </div>

      {loadingList || loadingBatch ? (
        <div className="empty">正在加载批次数据…</div>
      ) : !b ? (
        <div className="empty">暂无批次数据</div>
      ) : (
        <>
          <div className="surface-card space-y-3 mb-4">
            <div className="flex items-start justify-between gap-3 flex-wrap">
              <div className="min-w-0 flex-1">
                <h2 className="text-[15px]">{b.batch.instruction}</h2>
                <small className="font-mono">
                  路由 {b.batch.route || '默认'} · 目标 {b.batch.targets.length} 个账号 · 创建于{' '}
                  {clock(b.batch.createdAt, settings?.timezone, true)}
                </small>
              </div>
              <div className="flex items-center gap-2 flex-wrap">
                <button onClick={() => download(b, 'md', name)}>
                  <UiIcon icon="lucide:download" size={13} /> Markdown
                </button>
                <button onClick={() => download(b, 'csv', name)}>
                  <UiIcon icon="lucide:download" size={13} /> CSV
                </button>
                <button
                  disabled={followup.isPending}
                  onClick={() => followup.mutate(id)}
                >
                  <UiIcon icon="lucide:git-branch" size={13} />
                  {followup.isPending ? '分析中…' : '后续跟进建议'}
                </button>
                <button
                  className="primary"
                  disabled={summary.isPending}
                  onClick={() => summary.mutate(id)}
                >
                  <UiIcon icon="lucide:sparkles" size={14} />
                  {summary.isPending ? '正在汇总…' : '生成批次总结'}
                </button>
              </div>
            </div>

            <Meter p={b.progress} />

            {followup.data && followup.data.batchId === id && (
              <div className="well space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <strong className="text-xs text-[var(--ink)]">
                    后续跟进建议（人工审核后才会进入派单）
                  </strong>
                  <button className="tiny-btn" onClick={() => followup.reset()}>
                    收起
                  </button>
                </div>
                <div className="space-y-2">
                  {followup.data.recommendations.map((rec, idx) => (
                    <div
                      key={idx}
                      className="flex items-start justify-between gap-3 p-2.5 rounded-md bg-[var(--surface-raised)] border border-[var(--hairline)] flex-wrap"
                    >
                      <div className="min-w-0 flex-1">
                        <strong className="text-xs text-[var(--ink)] block">{rec.title}</strong>
                        <small className="block mt-0.5">{rec.summary}</small>
                      </div>
                      {rec.draft && (
                        <button
                          className="tiny-btn primary-mini shrink-0"
                          onClick={() => openNewBatch(rec.draft)}
                        >
                          审核并派单预览 →
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {b.report && (
              <details open className="report-details">
                <summary>
                  总结快照 · {clock(b.report.createdAt, settings?.timezone, true)} ·{' '}
                  {b.report.progress.percent}%
                </summary>
                <div className="well whitespace-pre-wrap mt-2">
                  {b.report.summary}
                  <Evidence ids={b.report.evidence} />
                </div>
              </details>
            )}
          </div>

          {/* Shared Filter Bar controlling BOTH Kanban and Result Table */}
          <div className="sub-toolbar">
            <div className="mode-seg">
              <button
                className={viewMode === 'kanban' ? 'active' : ''}
                onClick={() => setViewMode('kanban')}
              >
                <UiIcon icon="lucide:kanban" size={12} />
                状态看板
              </button>
              <button
                className={viewMode === 'table' ? 'active' : ''}
                onClick={() => setViewMode('table')}
              >
                <UiIcon icon="lucide:table" size={12} />
                结果对比 ({filteredTasks.length})
              </button>
            </div>
            <div className="flex items-center gap-2 flex-wrap ml-auto">
              <div className="search compact">
                <UiIcon icon="lucide:search" size={13} />
                <input
                  aria-label="筛选结果"
                  placeholder="筛账号或结果…"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>
              <select
                aria-label="筛选任务状态"
                value={filterState}
                onChange={(e) => setFilterState(e.target.value)}
              >
                <option value="">全部状态</option>
                {Object.entries(execution).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {viewMode === 'kanban' ? (
            <div className="kanban">
              {lanes.map(([title, states, color]) => {
                const tasks = filteredTasks.filter((t) => states.includes(t.execution))
                return (
                  <section key={title} style={{ ['--lane-color' as string]: color }}>
                    <div className="kanban-head">
                      <span className="flex items-center gap-1.5">
                        <i className="dot" style={{ background: color }} />
                        <b>{title}</b>
                      </span>
                      <span className="font-mono text-xs text-[var(--ink-muted)]">
                        {String(tasks.length).padStart(2, '0')}
                      </span>
                    </div>
                    {tasks.map((t) => {
                      const acc = getAccount(t.accountId)
                      // Only display live account step if account is currently executing THIS exact task
                      const liveStep = acc && acc.taskId === t.id ? acc.step : ''
                      return (
                        <button key={t.id} className="kanban-card" onClick={() => openTask(t.id)}>
                          <div className="flex items-center gap-2">
                            {acc && <MuseAvatar account={acc} now={now} size={24} />}
                            <strong className="text-xs truncate text-[var(--ink)]">
                              {name(t.accountId)}
                            </strong>
                          </div>
                          <small className="block truncate mt-1.5">
                            {t.result || liveStep || execution[t.execution]}
                          </small>
                        </button>
                      )
                    })}
                    {!tasks.length && (
                      <div className="text-[11px] text-[var(--ink-muted)] py-4 text-center">无任务</div>
                    )}
                  </section>
                )
              })}
            </div>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>账号</th>
                    <th>状态</th>
                    <th>任务指令</th>
                    <th>输出结果</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredTasks.map((t) => {
                    const acc = getAccount(t.accountId)
                    return (
                      <tr key={t.id} onClick={() => openTask(t.id)}>
                        <td>
                          <div className="flex items-center gap-2">
                            {acc && <MuseAvatar account={acc} now={now} size={26} />}
                            <button className="link text-[var(--ink)] font-medium">
                              {name(t.accountId)}
                            </button>
                          </div>
                        </td>
                        <td>
                          <Badge state={t.execution} />
                        </td>
                        <td>{t.instruction}</td>
                        <td>{t.result || '—'}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </>
  )
}

export function Today() {
  const { accounts, settings, notify, openAccount, now } = useFleet()
  const [chosen, setChosen] = useState('')
  const [onlyActive, setOnlyActive] = useState(false)
  const zone = settings?.timezone ?? 'Asia/Shanghai'
  const date = chosen || new Date(now).toLocaleDateString('sv-SE', { timeZone: zone })
  const path = 'activity?date=' + date
  const { data, isLoading } = useData<Activity>(path)

  const rebuild = useMutation({
    mutationFn: (d: string) => api<Activity>('activity/rebuild', { date: d }),
    onSuccess: (d) => {
      client.setQueryData(['activity?date=' + d.date], d)
      notify('已从事件与任务重建日报')
    },
  })

  const getAccount = (id: string) => accounts.find((a) => a.accountId === id)
  const name = (id: string) => getAccount(id)?.name ?? id

  const summary = useMemo(() => {
    const items = data?.items ?? []
    let completed = 0
    let failed = 0
    let approvals = 0
    let seconds = 0
    for (const v of items) {
      completed += v.completed
      failed += v.failed
      approvals += v.approvals
      seconds += v.seconds
    }
    const rate =
      completed + failed > 0 ? Math.round((completed / (completed + failed)) * 100) + '%' : '—'
    return { completed, failed, approvals, seconds, rate }
  }, [data])

  const anomalies = data?.items.filter((v) => v.anomalies.length) ?? []
  const { data: schedules = [] } = useData<Schedule[]>('schedules')
  const [showAddSched, setShowAddSched] = useState(false)
  const [schedName, setSchedName] = useState('')
  const [schedKind, setSchedKind] = useState<ScheduleKind>('daily_digest')
  const [schedTime, setSchedTime] = useState('18:30')
  const [schedInterval, setSchedInterval] = useState('60')

  const runSchedule = useMutation({
    mutationFn: (id: string) => api<Schedule>('schedules/' + id + '/run', {}),
    onSuccess: (s) => {
      void client.invalidateQueries({ queryKey: ['schedules'] })
      void client.invalidateQueries({ queryKey: [path] })
      notify(`${s.name}：${s.lastSummary}`)
    },
  })
  const toggleSchedule = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      api<Schedule>('schedules/' + id, { enabled }, 'PATCH'),
    onSuccess: () => client.invalidateQueries({ queryKey: ['schedules'] }),
  })
  const createSchedule = useMutation({
    mutationFn: () =>
      api<Schedule>('schedules', {
        name: schedName.trim(),
        kind: schedKind,
        timeOfDay: schedTime,
        intervalMinutes: Math.max(1, Number(schedInterval) || 30),
        enabled: true,
      }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['schedules'] })
      setSchedName('')
      setShowAddSched(false)
      notify('已新增定时任务')
    },
  })
  const removeSchedule = useMutation({
    mutationFn: async (id: string) => {
      const res = await fetch('/api/schedules/' + id, { method: 'DELETE' })
      if (!res.ok) throw new Error('删除定时任务失败')
      return res.json()
    },
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['schedules'] })
      notify('已删除定时任务')
    },
  })

  function exportDailyMarkdown() {
    const lines = [
      `# Muse Studio 每日复盘 · ${date}`,
      '',
      `- 报告时区：${zone}`,
      `- 当日完成：${summary.completed} 项（成功率 ${summary.rate}）`,
      `- 当日失败：${summary.failed} 项 · 触发审批：${summary.approvals} 次 · 累计耗时：${duration(summary.seconds)}`,
      '',
      '## 异常记录',
      ...(anomalies.length
        ? anomalies.map((v) => `- **${name(v.accountId)}**：${v.anomalies.join('、')}`)
        : ['- 暂无异常']),
      '',
      '## 账号明细',
      '| 账号 | 完成 | 失败 | 审批 | 耗时 | 重点产出 |',
      '|---|---:|---:|---:|---:|---|',
      ...rows.map(
        (v) =>
          `| ${name(v.accountId)} | ${v.completed} | ${v.failed} | ${v.approvals} | ${duration(v.seconds)} | ${v.highlights.join(' · ').replaceAll('|', '\\|') || '—'} |`,
      ),
    ]
    const link = document.createElement('a')
    link.href = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' }))
    link.download = `Muse-Daily-${date}.md`
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 1000)
  }
  const rows = [...(data?.items ?? [])]
    .filter(
      (v) => !onlyActive || v.completed > 0 || v.failed > 0 || v.approvals > 0 || v.anomalies.length > 0,
    )
    .sort((a, b) => b.completed - a.completed || b.failed - a.failed || b.seconds - a.seconds)

  return (
    <>
      <div className="tools">
        <div className="flex items-baseline gap-2.5 flex-wrap">
          <h1>今日复盘</h1>
          <small className="font-mono">{zone}</small>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <input
            aria-label="复盘日期"
            type="date"
            value={date}
            onChange={(e) => setChosen(e.target.value)}
          />
          <button
            className={onlyActive ? 'selected' : ''}
            onClick={() => setOnlyActive(!onlyActive)}
          >
            <UiIcon icon="lucide:filter" size={14} />
            仅看有产出
          </button>
          <button disabled={rebuild.isPending} onClick={() => rebuild.mutate(date)}>
            <UiIcon icon="lucide:refresh-cw" size={14} />
            重建日报
          </button>
          <button onClick={exportDailyMarkdown}>
            <UiIcon icon="lucide:download" size={14} />
            导出日报
          </button>
        </div>
      </div>

      {/* Continuous 5-metric ribbon */}
      <div className="kpi-ribbon cols-5 mb-4">
        <div className="kpi-cell static">
          <span className="kpi-label">当日完成</span>
          <div className="kpi-num-row">
            <strong>{summary.completed}</strong>
          </div>
        </div>
        <div className="kpi-cell static">
          <span className="kpi-label">成功率</span>
          <div className="kpi-num-row">
            <strong>{summary.rate}</strong>
          </div>
        </div>
        <div className="kpi-cell static">
          <span className="kpi-label">当日失败</span>
          <div className="kpi-num-row">
            <strong style={{ color: summary.failed > 0 ? 'var(--danger)' : undefined }}>
              {summary.failed}
            </strong>
          </div>
        </div>
        <div className="kpi-cell static">
          <span className="kpi-label">触发审批</span>
          <div className="kpi-num-row">
            <strong>{summary.approvals}</strong>
          </div>
        </div>
        <div className="kpi-cell static">
          <span className="kpi-label">累计执行时长</span>
          <div className="kpi-num-row">
            <strong>{duration(summary.seconds)}</strong>
          </div>
        </div>
      </div>

      <div className="surface-card mb-4">
        <div className="flex items-center gap-2 mb-2">
          <UiIcon icon="lucide:alert-circle" size={14} style={{ color: 'var(--warn)' }} />
          <h3>异常与待关注 ({anomalies.length})</h3>
        </div>
        {anomalies.length > 0 ? (
          <div className="flex flex-wrap gap-2">
            {anomalies.map((v) => (
              <button
                key={v.accountId}
                className="anomaly-chip"
                onClick={() => openAccount(v.accountId, date)}
              >
                <strong>{name(v.accountId)}</strong>
                <span>· {v.anomalies.join('、')}</span>
              </button>
            ))}
          </div>
        ) : (
          <small>该日期暂无异常记录</small>
        )}
      </div>

      {isLoading ? (
        <div className="empty">正在加载复盘数据…</div>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                {['账号', '分组', '完成', '失败', '审批', '耗时', '重点产出'].map((t) => (
                  <th key={t}>{t}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((v) => {
                const acc = getAccount(v.accountId)
                return (
                  <tr key={v.accountId} onClick={() => openAccount(v.accountId, date)}>
                    <td>
                      <div className="flex items-center gap-2">
                        {acc && <MuseAvatar account={acc} now={now} size={28} />}
                        <button className="link font-medium text-[var(--ink)]">
                          {name(v.accountId)}
                        </button>
                      </div>
                    </td>
                    <td>{acc?.tags.join(' · ') || '未分组'}</td>
                    <td className="font-mono font-semibold" style={{ color: v.completed > 0 ? 'var(--ok)' : undefined }}>
                      {v.completed}
                    </td>
                    <td className="font-mono font-semibold" style={{ color: v.failed > 0 ? 'var(--danger)' : undefined }}>
                      {v.failed}
                    </td>
                    <td className="font-mono">{v.approvals}</td>
                    <td className="font-mono text-xs">{duration(v.seconds)}</td>
                    <td>{v.highlights.join(' · ') || '—'}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* Scheduled Automation Routines */}
      <div className="surface-card mt-4">
        <div className="flex items-center justify-between mb-2.5 flex-wrap gap-2">
          <div className="flex items-center gap-2">
            <UiIcon icon="lucide:clock" size={14} style={{ color: 'var(--hud-cyan)' }} />
            <h3>定时巡检与自动日报 ({schedules.length})</h3>
          </div>
          <button className="tiny-btn" onClick={() => setShowAddSched((v) => !v)}>
            <UiIcon icon={showAddSched ? 'lucide:x' : 'lucide:plus'} size={11} />
            {showAddSched ? '取消' : '新增定时'}
          </button>
        </div>

        {showAddSched && (
          <form
            className="well mb-3 grid grid-cols-1 md:grid-cols-4 gap-2.5 items-end"
            onSubmit={(e) => {
              e.preventDefault()
              if (schedName.trim()) createSchedule.mutate()
            }}
          >
            <label>
              任务名称
              <input
                required
                placeholder="例如：晚间自动日报"
                value={schedName}
                onChange={(e) => setSchedName(e.target.value)}
              />
            </label>
            <label>
              任务类型
              <select
                value={schedKind}
                onChange={(e) => setSchedKind(e.target.value as ScheduleKind)}
              >
                <option value="daily_digest">每日自动日报归档</option>
                <option value="health_check">定时健康与对账巡检</option>
              </select>
            </label>
            {schedKind === 'daily_digest' ? (
              <label>
                每日触发时间
                <input
                  type="time"
                  required
                  value={schedTime}
                  onChange={(e) => setSchedTime(e.target.value)}
                />
              </label>
            ) : (
              <label>
                巡检间隔（分钟）
                <input
                  type="number"
                  min={1}
                  max={1440}
                  required
                  value={schedInterval}
                  onChange={(e) => setSchedInterval(e.target.value)}
                />
              </label>
            )}
            <button
              type="submit"
              className="primary"
              disabled={createSchedule.isPending || !schedName.trim()}
            >
              保存定时任务
            </button>
          </form>
        )}

        <div className="divide-y divide-[var(--hairline)]">
          {schedules.map((s) => (
            <div key={s.id} className="flex items-center justify-between gap-3 py-2.5 flex-wrap">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <strong className="text-[13px] text-[var(--ink)]">{s.name}</strong>
                  <span className="badge">
                    {s.kind === 'daily_digest' ? `每日 ${s.timeOfDay}` : `每 ${s.intervalMinutes} 分钟`}
                  </span>
                </div>
                <small className="block mt-0.5">
                  {s.lastRunAt
                    ? `上次运行 ${clock(s.lastRunAt, zone, true)} · ${s.lastSummary}`
                    : s.lastSummary}
                </small>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  className="tiny-btn"
                  disabled={toggleSchedule.isPending}
                  onClick={() => toggleSchedule.mutate({ id: s.id, enabled: !s.enabled })}
                >
                  {s.enabled ? '已启用' : '已暂停'}
                </button>
                <button
                  className="tiny-btn primary-mini"
                  disabled={runSchedule.isPending}
                  onClick={() => runSchedule.mutate(s.id)}
                >
                  <UiIcon icon="lucide:play" size={11} />
                  立即执行
                </button>
                <button
                  className="tiny-btn"
                  aria-label={`删除 ${s.name}`}
                  disabled={removeSchedule.isPending}
                  onClick={() => removeSchedule.mutate(s.id)}
                >
                  <UiIcon icon="lucide:trash-2" size={11} />
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>
    </>
  )
}

export function Approvals() {
  const { accounts, openTask, openAccount, settings, now, notify } = useFleet()
  const { data = [], isLoading } = useData<Approval[]>('approvals')
  const [filter, setFilter] = useState<'all' | 'pending' | 'done'>('all')
  const [selectedId, setSelectedId] = useState('')

  const mutation = useMutation({
    mutationFn: ({ id, decision }: { id: string; decision: string }) =>
      api('mock/approvals/' + id, { decision }),
    onSuccess: (_, vars) => {
      void client.invalidateQueries({ queryKey: ['approvals'] })
      notify(vars.decision === 'approved' ? '已模拟通过审批' : '已模拟拒绝审批')
    },
  })

  const pendingCount = data.filter((d) => d.status === 'pending').length
  const shown = [...data]
    .filter((d) =>
      filter === 'pending' ? d.status === 'pending' : filter === 'done' ? d.status !== 'pending' : true,
    )
    .sort((a, b) => Number(b.status === 'pending') - Number(a.status === 'pending'))

  const activeItem = shown.find((x) => x.id === selectedId) ?? shown[0]
  const activeAccount = activeItem
    ? accounts.find((a) => a.accountId === activeItem.accountId)
    : undefined

  return (
    <>
      <div className="tools">
        <div>
          <h1>
            审批收件箱 <small>{pendingCount} 待处理</small>
          </h1>
          <small>Sentinel 安全门控 · 真实审批操作仅在原生 Muse 界面执行</small>
        </div>
        <div className="flex items-center gap-1.5">
          {[
            ['all', `全部 (${data.length})`],
            ['pending', `待审批 (${pendingCount})`],
            ['done', `已处理 (${data.length - pendingCount})`],
          ].map(([k, label]) => (
            <button
              key={k}
              className={'filter-pill ' + (filter === k ? 'active' : '')}
              onClick={() => setFilter(k as 'all' | 'pending' | 'done')}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {isLoading ? (
        <div className="empty">正在加载审批记录…</div>
      ) : !shown.length ? (
        <div className="empty">暂无符合条件的审批记录</div>
      ) : (
        <div className="approval-split">
          <div className="approval-list">
            {shown.map((item) => {
              const acc = accounts.find((a) => a.accountId === item.accountId)
              const isSelected = activeItem?.id === item.id
              return (
                <button
                  key={item.id}
                  className={'approval-list-item ' + (isSelected ? 'selected' : '')}
                  onClick={() => setSelectedId(item.id)}
                >
                  {acc && <MuseAvatar account={acc} now={now} size={32} />}
                  <div className="min-w-0 flex-1 text-left">
                    <div className="flex items-center justify-between gap-2">
                      <strong className="text-xs text-[var(--ink)] truncate">
                        {acc?.name ?? item.accountId}
                      </strong>
                      <span
                        className={
                          'badge ' +
                          { pending: 'waiting_approval', approved: 'completed', rejected: 'failed' }[
                            item.status
                          ]
                        }
                      >
                        {{ pending: '待审批', approved: '已通过', rejected: '已拒绝' }[item.status]}
                      </span>
                    </div>
                    <div className="text-xs text-[var(--ink-secondary)] truncate mt-0.5">
                      {item.action}
                    </div>
                    <small className="font-mono text-[11px]">
                      {clock(item.createdAt, settings?.timezone, true)}
                    </small>
                  </div>
                </button>
              )
            })}
          </div>

          {activeItem && (
            <div className="approval-detail">
              <div className="flex items-start justify-between gap-3 pb-4 border-b border-[var(--hairline)]">
                <div className="flex items-center gap-3 min-w-0">
                  {activeAccount && <MuseAvatar account={activeAccount} now={now} size={48} />}
                  <div className="min-w-0">
                    <button
                      className="link text-[15px] font-semibold text-[var(--ink)]"
                      onClick={() => openAccount(activeItem.accountId)}
                    >
                      {activeAccount?.name ?? activeItem.accountId}
                    </button>
                    <small className="block">
                      {activeAccount?.tags.join(' · ') || '未分组'} · 发起于{' '}
                      {clock(activeItem.createdAt, settings?.timezone, true)}
                    </small>
                  </div>
                </div>
                <span
                  className={
                    'badge ' +
                    { pending: 'waiting_approval', approved: 'completed', rejected: 'failed' }[
                      activeItem.status
                    ]
                  }
                >
                  {{ pending: '待审批', approved: '已通过', rejected: '已拒绝' }[activeItem.status]}
                </span>
              </div>

              <div className="space-y-3 py-4">
                <div>
                  <small className="block mb-1">请求执行的操作</small>
                  <div className="well text-[13.5px] font-medium text-[var(--ink)]">
                    {activeItem.action}
                  </div>
                </div>
                <div className="flex items-center gap-4 flex-wrap text-xs">
                  <button className="link" onClick={() => openTask(activeItem.taskId)}>
                    <UiIcon icon="lucide:file-text" size={13} />
                    查看关联任务 ({activeItem.taskId.slice(0, 8)})
                  </button>
                  <a className="link" target="_blank" rel="noreferrer" href={activeItem.url}>
                    打开原生 Muse 审批页
                    <UiIcon icon="lucide:external-link" size={13} />
                  </a>
                </div>
              </div>

              {activeAccount?.driver === 'mock' && activeItem.status === 'pending' && (
                <div className="pt-4 border-t border-[var(--hairline)] flex items-center justify-between gap-3 flex-wrap">
                  <small>[模拟测试] 仅限本地模拟账号调试完整审批闭环</small>
                  <div className="flex items-center gap-2">
                    <button
                      disabled={mutation.isPending}
                      onClick={() => mutation.mutate({ id: activeItem.id, decision: 'rejected' })}
                    >
                      拒绝
                    </button>
                    <button
                      className="primary"
                      disabled={mutation.isPending}
                      onClick={() => mutation.mutate({ id: activeItem.id, decision: 'approved' })}
                    >
                      通过
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </>
  )
}
