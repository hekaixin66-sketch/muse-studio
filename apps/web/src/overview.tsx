import { useMemo, useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import type { Account, Activity, Approval, BatchPreview, BatchStatus, DurableEvent } from '@muse/shared'
import { prefetchProtocolChat } from './api'
import {
  active,
  api,
  client,
  clock,
  duration,
  elapsed,
  eventLabel,
  getMuseMood,
  groupLabel,
  isIdle,
  isIssue,
  Meter,
  moodMeta,
  MuseAvatar,
  primaryGroup,
  UiIcon,
  UNGROUPED,
  useData,
  useFleet,
  type MuseMood,
} from './common'
import { MuseOfficeCanvas } from './MuseOfficeCanvas'

const MOOD_ORDER: MuseMood[] = ['working', 'busy', 'sleeping', 'approval', 'error', 'offline']

/** Warm the protocol chat snapshot when hovering/focusing an online Muse entry point. */
function warmProtocolChat(a: Account): void {
  if (a.driver === 'protocol' && a.connection === 'online') prefetchProtocolChat(a.accountId)
}

function BatchRailRow({ batch }: { batch: BatchPreview }) {
  const { data: status } = useData<BatchStatus>('batches/' + batch.id)
  const { openBatch, settings } = useFleet()
  return (
    <button className="rail-batch-row" onClick={() => openBatch(batch.id)}>
      <div className="flex items-center justify-between gap-2 mb-1">
        <strong className="truncate text-[13px] text-[var(--ink)]">{batch.instruction}</strong>
        <small className="shrink-0 font-mono text-[11px]">
          {clock(batch.createdAt, settings?.timezone)}
        </small>
      </div>
      {status ? (
        <Meter p={status.progress} compact />
      ) : (
        <small>目标 {batch.targets.length} 个账号 · 加载中…</small>
      )}
    </button>
  )
}

export function Overview() {
  const {
    accounts,
    now,
    live,
    lastSyncedAt,
    settings,
    openAccount,
    openFleet,
    openBatch,
    openBatches,
    openApprovals,
    openToday,
    openNewBatch,
    openNewAccount,
    notify,
  } = useFleet()

  const zone = settings?.timezone ?? 'Asia/Shanghai'
  const todayStr = new Date(now).toLocaleDateString('sv-SE', { timeZone: zone })
  const { data: activity } = useData<Activity>('activity?date=' + todayStr)
  const { data: approvals = [] } = useData<Approval[]>('approvals')
  const { data: batches = [] } = useData<BatchPreview[]>('batches')
  const { data: recentEvents = [] } = useData<DurableEvent[]>('events/recent?limit=6')

  const [panoramaMode, setPanoramaMode] = useState<'office' | 'matrix'>('office')
  const [filterMood, setFilterMood] = useState<MuseMood | ''>('')
  const [focusGroup, setFocusGroup] = useState('')
  const [search, setSearch] = useState('')

  const decideMock = useMutation({
    mutationFn: ({ id, decision }: { id: string; decision: 'approved' | 'rejected' }) =>
      api('mock/approvals/' + id, { decision }),
    onSuccess: (_, vars) => {
      void client.invalidateQueries({ queryKey: ['approvals'] })
      notify(vars.decision === 'approved' ? '已模拟通过审批' : '已模拟拒绝审批')
    },
  })

  const clearMock = useMutation({
    mutationFn: () => api<{ ok: boolean; removed: number }>('accounts/clear-mock', {}),
    onSuccess: (res) => {
      void client.invalidateQueries()
      notify(`已清空 ${res.removed} 个模拟账号，仅保留真实账号`)
    },
  })
  const mockCount = accounts.filter((a) => a.driver === 'mock').length

  const moodCounts = useMemo(() => {
    const c: Record<MuseMood, number> = {
      sleeping: 0,
      working: 0,
      busy: 0,
      approval: 0,
      error: 0,
      offline: 0,
    }
    for (const a of accounts) c[getMuseMood(a, now)]++
    return c
  }, [accounts, now])

  const onlineCount = accounts.filter((a) => a.connection === 'online').length
  const activeCount = accounts.filter(active).length
  const idleCount = accounts.filter(isIdle).length
  const issueCount = accounts.filter(isIssue).length
  const pendingApprovals = approvals.filter((a) => a.status === 'pending')

  const todayStats = useMemo(() => {
    const items = activity?.items ?? []
    let completed = 0
    let failed = 0
    let seconds = 0
    for (const it of items) {
      completed += it.completed
      failed += it.failed
      seconds += it.seconds
    }
    const total = completed + failed
    const rateLabel = total > 0 ? Math.round((completed / total) * 100) + '%' : '—'
    return { completed, failed, seconds, rateLabel }
  }, [activity])

  const groups = useMemo(() => {
    const map = new Map<string, { key: string; total: number; active: number; sleeping: number; issues: number }>()
    for (const a of accounts) {
      const g = primaryGroup(a)
      let row = map.get(g)
      if (!row) {
        row = { key: g, total: 0, active: 0, sleeping: 0, issues: 0 }
        map.set(g, row)
      }
      row.total++
      if (active(a)) row.active++
      if (isIdle(a)) row.sleeping++
      if (isIssue(a)) row.issues++
    }
    return [...map.values()].sort((a, b) => b.total - a.total)
  }, [accounts])

  const attentionAccounts = useMemo(
    () => accounts.filter(isIssue).slice(0, 4),
    [accounts],
  )

  const matrixAccounts = useMemo(() => {
    const q = search.trim().toLowerCase()
    return accounts.filter((a) => {
      if (filterMood && getMuseMood(a, now) !== filterMood) return false
      if (focusGroup && primaryGroup(a) !== focusGroup) return false
      if (q && ![a.name, a.accountId, a.step, ...a.tags].join(' ').toLowerCase().includes(q)) {
        return false
      }
      return true
    })
  }, [accounts, filterMood, focusGroup, search, now])

  return (
    <div className="studio-overview">
      {/* Compact Editorial Page Header */}
      <div className="overview-bar">
        <div className="flex items-center gap-3 flex-wrap">
          <h1>运行总览</h1>
          <small>
            更新于{' '}
            <span className="font-mono">
              {lastSyncedAt ? clock(new Date(lastSyncedAt).toISOString(), zone) : '同步中'}
            </span>
          </small>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          {mockCount > 0 && (
            <button
              className="subtle-action"
              disabled={clearMock.isPending}
              onClick={() => clearMock.mutate()}
              title="仅删除模拟演示账号，不会影响真实账号和代理配置"
            >
              <UiIcon icon="lucide:trash-2" size={14} />
              {clearMock.isPending ? '清空中…' : `清空模拟账号 (${mockCount})`}
            </button>
          )}
          <button onClick={openNewAccount}>
            <UiIcon icon="lucide:user-plus" size={14} />
            新增账号
          </button>
          <button onClick={() => openFleet()}>
            <UiIcon icon="lucide:users" size={14} />
            全部名册
          </button>
        </div>
      </div>

      {/* Continuous Hairline-Divided Telemetry KPI Ribbon */}
      <div className="kpi-ribbon">
        <button className="kpi-cell is-primary" onClick={() => openFleet({ preset: 'all' })}>
          <span className="kpi-index" aria-hidden="true">01</span>
          <span className="kpi-label">在线节点</span>
          <div className="kpi-num-row">
            <strong>{onlineCount}</strong>
            <span className="kpi-denom">/ {accounts.length}</span>
          </div>
          <div className="kpi-segments" aria-hidden="true">
            {Array.from({ length: 10 }, (_, idx) => {
              const lit = accounts.length > 0 && idx < Math.round((onlineCount / accounts.length) * 10)
              return <i key={idx} className={lit ? 'lit' : ''} />
            })}
          </div>
        </button>

        <button className="kpi-cell" onClick={() => openFleet({ preset: 'active' })}>
          <span className="kpi-index" aria-hidden="true">02</span>
          <span className="kpi-label">
            <i className="dot" style={{ background: 'var(--ink)' }} />
            执行中
          </span>
          <div className="kpi-num-row">
            <strong>{activeCount}</strong>
          </div>
          <small>
            工作 {moodCounts.working} · 忙碌 {moodCounts.busy}
          </small>
        </button>

        <button className="kpi-cell" onClick={() => openFleet({ preset: 'idle' })}>
          <span className="kpi-index" aria-hidden="true">03</span>
          <span className="kpi-label">
            <i className="dot" style={{ background: 'transparent', border: '1.5px solid var(--idle)' }} />
            休眠空闲
          </span>
          <div className="kpi-num-row">
            <strong>{idleCount}</strong>
          </div>
          <small>可随时接单</small>
        </button>

        <button className="kpi-cell" onClick={openApprovals}>
          <span className="kpi-index" aria-hidden="true">04</span>
          <span className="kpi-label">
            <i className="dot" style={{ background: 'var(--warn)' }} />
            待审批
          </span>
          <div className="kpi-num-row">
            <strong>{pendingApprovals.length}</strong>
          </div>
          <small>Sentinel 安全确认</small>
        </button>

        <button className="kpi-cell" onClick={() => openFleet({ preset: 'issues' })}>
          <span className="kpi-index" aria-hidden="true">05</span>
          <span className="kpi-label">
            <i className="dot" style={{ background: 'var(--danger)' }} />
            异常离线
          </span>
          <div className="kpi-num-row">
            <strong>{issueCount}</strong>
          </div>
          <small>
            异常 {moodCounts.error} · 离线 {moodCounts.offline}
          </small>
        </button>

        <button className="kpi-cell" onClick={openToday}>
          <span className="kpi-index" aria-hidden="true">06</span>
          <span className="kpi-label">
            <i className="dot" style={{ background: 'var(--ok)' }} />
            今日完成
          </span>
          <div className="kpi-num-row">
            <strong>{todayStats.completed}</strong>
          </div>
          <small>
            成功率 {todayStats.rateLabel} · {duration(todayStats.seconds)}
          </small>
        </button>
      </div>

      {/* Hero Primary Workspace: Left Live Studio Office (75%) + Right Action Rail (25%) */}
      <div className="hero-grid">
        <section className="studio-stage-card tac-corners">
          <div className="stage-toolbar">
            <div className="flex items-center gap-2.5 flex-wrap">
              <div className="mode-seg">
                <button
                  className={panoramaMode === 'office' ? 'active' : ''}
                  onClick={() => setPanoramaMode('office')}
                >
                  <UiIcon icon="lucide:building-2" size={12} />
                  实时办公室
                </button>
                <button
                  className={panoramaMode === 'matrix' ? 'active' : ''}
                  onClick={() => setPanoramaMode('matrix')}
                >
                  <UiIcon icon="lucide:grid-3x3" size={12} />
                  头像矩阵
                </button>
              </div>

              <div className="mood-legend-strip">
                {MOOD_ORDER.map((m) => (
                  <button
                    key={m}
                    className={'legend-chip ' + (filterMood === m ? 'active' : '')}
                    onClick={() => setFilterMood(filterMood === m ? '' : m)}
                  >
                    <i className="dot" style={{ background: moodMeta[m].color }} />
                    {moodMeta[m].short}
                    <span>{moodCounts[m]}</span>
                  </button>
                ))}
              </div>
            </div>

            <div className="search compact">
              <UiIcon icon="lucide:search" size={13} />
              <input
                aria-label="定位 Muse"
                placeholder="定位账号或步骤…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
          </div>

          {panoramaMode === 'office' ? (
            <MuseOfficeCanvas
              accounts={accounts}
              now={now}
              pendingApprovalsCount={pendingApprovals.length}
              filterMood={filterMood}
              filterGroup={focusGroup}
              filterQuery={search}
              focusGroup={focusGroup}
              onClearFocus={() => setFocusGroup('')}
              onSelectAccount={(id) => {
                const target = accounts.find((a) => a.accountId === id)
                if (target) warmProtocolChat(target)
                openAccount(id)
              }}
            />
          ) : (
            <div className="avatar-matrix">
              {matrixAccounts.map((a, idx) => {
                const mood = getMuseMood(a, now)
                const meta = moodMeta[mood]
                return (
                  <button
                    key={a.accountId}
                    className="matrix-tile"
                    onClick={() => openAccount(a.accountId)}
                    onMouseEnter={() => warmProtocolChat(a)}
                    onFocus={() => warmProtocolChat(a)}
                    title={`${a.name} (${a.tags.join('/') || '未分组'}) · ${meta.label}\n${a.step}`}
                  >
                    <span className="tile-index" aria-hidden="true">
                      {String(idx + 1).padStart(2, '0')}
                    </span>
                    <MuseAvatar account={a} now={now} size={50} />
                    <strong className="truncate w-full text-center">{a.name}</strong>
                    <span className="matrix-sub truncate w-full text-center">
                      {mood === 'sleeping'
                        ? '休眠 · Zzz'
                        : mood === 'working' || mood === 'busy'
                          ? `${meta.short} · ${elapsed(a, now)}`
                          : meta.short}
                    </span>
                  </button>
                )
              })}
              {!matrixAccounts.length && (
                <div className="col-span-full text-center text-xs text-[var(--ink-muted)] py-10">
                  当前筛选条件下没有 Muse 节点
                </div>
              )}
            </div>
          )}

          {/* Integrated Group Control Strip (click to smoothly focus bay in studio!) */}
          <div className="group-dock">
            {groups.map((g) => {
              const isFocused = focusGroup === g.key
              const pct = g.total ? Math.round((g.active / g.total) * 100) : 0
              return (
                <button
                  key={g.key}
                  className={'group-tab ' + (isFocused ? 'active' : '')}
                  onClick={() => setFocusGroup(isFocused ? '' : g.key)}
                >
                  <div className="flex items-center justify-between gap-2 w-full">
                    <span className="font-medium text-[var(--ink)] truncate">{groupLabel(g.key)}</span>
                    <span className="font-mono text-[11px] text-[var(--ink-muted)]">
                      {g.active}/{g.total}
                    </span>
                  </div>
                  <div className="group-bar">
                    <div style={{ width: pct + '%' }} />
                  </div>
                </button>
              )
            })}
          </div>

          {focusGroup && (
            <div className="focus-bar">
              <span className="text-xs text-[var(--ink-secondary)]">
                已聚焦 <strong className="text-[var(--ink)]">{groupLabel(focusGroup)}</strong>
              </span>
              <div className="flex items-center gap-2 ml-auto">
                {focusGroup !== UNGROUPED && (
                  <button
                    className="tiny-btn primary-mini"
                    onClick={() => openNewBatch({ tag: focusGroup })}
                  >
                    <UiIcon icon="lucide:send" size={11} />
                    给该组派单
                  </button>
                )}
                <button
                  className="tiny-btn"
                  onClick={() => openFleet({ group: focusGroup })}
                >
                  进入名册
                </button>
                <button className="tiny-btn" onClick={() => setFocusGroup('')}>
                  恢复全景
                </button>
              </div>
            </div>
          )}
        </section>

        {/* Right Operations Rail: Needs Attention + Recent Batches */}
        <aside className="ops-rail">
          <div className="rail-section">
            <div className="rail-head">
              <h3>需要处理</h3>
              <button className="link text-xs" onClick={openApprovals}>
                全部 ({pendingApprovals.length + issueCount})
              </button>
            </div>

            {pendingApprovals.length === 0 && attentionAccounts.length === 0 ? (
              <div className="calm-status">
                <UiIcon icon="lucide:check-circle-2" size={14} style={{ color: 'var(--ok)' }} />
                全舰队状态平稳，无待办阻塞
              </div>
            ) : (
              <div className="rail-list">
                {pendingApprovals.slice(0, 3).map((ap) => {
                  const acc = accounts.find((a) => a.accountId === ap.accountId)
                  return (
                    <div key={ap.id} className="rail-item">
                      {acc && <MuseAvatar account={acc} now={now} size={34} />}
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <button
                            className="link text-xs font-semibold text-[var(--ink)] truncate"
                            onClick={() => openAccount(ap.accountId)}
                          >
                            {acc?.name ?? ap.accountId}
                          </button>
                          <span className="rail-tag warn">待审批</span>
                        </div>
                        <small className="block truncate">{ap.action}</small>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        {acc?.driver === 'mock' ? (
                          <>
                            <button
                              className="tiny-btn"
                              disabled={decideMock.isPending}
                              onClick={() => decideMock.mutate({ id: ap.id, decision: 'rejected' })}
                            >
                              拒
                            </button>
                            <button
                              className="tiny-btn primary-mini"
                              disabled={decideMock.isPending}
                              onClick={() => decideMock.mutate({ id: ap.id, decision: 'approved' })}
                            >
                              准
                            </button>
                          </>
                        ) : (
                          <a className="tiny-btn" href={ap.url} target="_blank" rel="noreferrer">
                            原生处理
                          </a>
                        )}
                      </div>
                    </div>
                  )
                })}

                {attentionAccounts.slice(0, 3).map((acc) => {
                  const offlineOnly = acc.connection !== 'online'
                  return (
                    <button
                      key={acc.accountId}
                      className="rail-item clickable"
                      onClick={() => openAccount(acc.accountId)}
                      onMouseEnter={() => warmProtocolChat(acc)}
                      onFocus={() => warmProtocolChat(acc)}
                    >
                      <MuseAvatar account={acc} now={now} size={34} />
                      <div className="min-w-0 flex-1 text-left">
                        <div className="flex items-center gap-1.5">
                          <strong className="text-xs text-[var(--ink)] truncate">{acc.name}</strong>
                          <span className={'rail-tag ' + (offlineOnly ? 'muted' : 'danger')}>
                            {offlineOnly ? '离线' : '异常'}
                          </span>
                        </div>
                        <small className="block truncate">{acc.step}</small>
                      </div>
                      <UiIcon icon="lucide:chevron-right" size={14} className="text-[var(--ink-muted)] shrink-0" />
                    </button>
                  )
                })}
              </div>
            )}
          </div>

          <div className="rail-divider" />

          <div className="rail-section flex-1">
            <div className="rail-head">
              <h3>近期批次</h3>
              <button className="link text-xs" onClick={openBatches}>
                全部 ({batches.length})
              </button>
            </div>
            <div className="rail-list">
              {batches.slice(0, 4).map((b) => (
                <BatchRailRow key={b.id} batch={b} />
              ))}
              {!batches.length && (
                <div className="text-xs text-[var(--ink-muted)] py-4 text-center">暂无已派发批次</div>
              )}
            </div>
          </div>
        </aside>
      </div>

      {/* Compact Live Studio Activity Ticker */}
      {recentEvents.length > 0 && (
        <section className="surface-card">
          <div className="flex items-center justify-between mb-2">
            <div className="flex items-center gap-2">
              <UiIcon icon="lucide:activity" size={14} style={{ color: 'var(--hud-cyan)' }} />
              <h3>最近动态</h3>
            </div>
            <button className="link text-xs" onClick={openToday}>
              查看今日复盘 →
            </button>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-x-6 gap-y-1.5">
            {recentEvents.map((ev) => {
              const acc = accounts.find((a) => a.accountId === ev.accountId)
              return (
                <button
                  key={ev.id}
                  className="flex items-center gap-2 py-1 px-1.5 rounded border-0 bg-transparent text-left hover:bg-[var(--surface-hover)] min-h-0"
                  onClick={() => openAccount(ev.accountId)}
                  onMouseEnter={() => acc && warmProtocolChat(acc)}
                  onFocus={() => acc && warmProtocolChat(acc)}
                >
                  <small className="font-mono shrink-0 text-[11px]">{clock(ev.at, zone)}</small>
                  {acc && <MuseAvatar account={acc} now={now} size={20} />}
                  <strong className="text-xs text-[var(--ink)] shrink-0">
                    {acc?.name ?? ev.accountId}
                  </strong>
                  <span className="text-xs text-[var(--ink-secondary)] truncate">
                    {eventLabel(ev)}
                  </span>
                </button>
              )
            })}
          </div>
        </section>
      )}
    </div>
  )
}
