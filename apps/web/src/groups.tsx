import { useCallback, useEffect, useMemo, useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import type { DriverKind } from '@muse/shared'
import type { GroupAdminTab, GroupsIntent, GroupView, NewGroupSeed, PhaseIGroup, RoomDraft } from './api'
import { deleteGroup, getGroup, listGroups, updateGroup } from './api'
import { client, clock, UiIcon, useFleet } from './common'
import {
  computeGroupStats,
  countByStatus,
  DEFAULT_GROUP_FILTER,
  DEFAULT_ROOM_DRAFT,
  DRIVER_META,
  filterGroups,
  GROUP_SORTS,
  GROUP_STATUS_FILTERS,
  groupKeys,
  isGroupArchived,
  isGroupPinned,
  isGroupRunning,
  modeShort,
  roleFlow,
  sortedMembers,
  type GroupFilterState,
} from './groupModel'
import { GroupAdminPanel, ConfirmDialog, NewGroupModal } from './groupAdmin'
import { GroupRoom } from './groupRoom'

export interface NewGroupRequest {
  nonce: number
  seed?: NewGroupSeed
}

/**
 * 「群聊」一级页容器：
 *  - 视图 A：群聊管理台（筛选 / 搜索 / 排序 / 卡片·列表 / 置顶 / 克隆 / 归档 / 删除）
 *  - 视图 B：沉浸式协作室 + 右侧可折叠群管理面板
 * 筛选状态与未发送草稿保存在本容器层，管理台 ↔ 协作室切换不丢失。
 */
export function Groups({
  intent,
  newGroupRequest,
  onIntentHandled,
  onNewGroupHandled,
}: {
  intent: GroupsIntent | null
  newGroupRequest: NewGroupRequest | null
  onIntentHandled: (nonce: number) => void
  onNewGroupHandled: (nonce: number) => void
}) {
  const { accounts, settings, notify } = useFleet()
  const [view, setView] = useState<GroupView>('console')
  const [activeId, setActiveId] = useState('')
  // Group currently being deleted through this UI — disables the detail query so a
  // `deleted` SSE / cache removal never triggers a doomed GET /groups/:id (404).
  const [closingId, setClosingId] = useState('')
  const [filter, setFilter] = useState<GroupFilterState>(DEFAULT_GROUP_FILTER)
  const [layout, setLayout] = useState<'cards' | 'table'>('cards')
  const [drafts, setDrafts] = useState<Record<string, RoomDraft>>({})
  const [openNew, setOpenNew] = useState<{
    seed?: NewGroupSeed
    cloneFrom?: PhaseIGroup
  } | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<PhaseIGroup | null>(null)
  const [adminTab, setAdminTab] = useState<GroupAdminTab>('members')
  const [panelOpen, setPanelOpen] = useState<boolean>(() => {
    try {
      // ≥1200px: persistent pushing sidebar, defaults to open and remembers the preference.
      // <1200px: overlay drawer / full-screen sheet, starts closed unless explicitly opened.
      if (typeof window !== 'undefined' && window.innerWidth < 1200) return false
      return localStorage.getItem('muse-group-panel-open') !== '0'
    } catch {
      return true
    }
  })

  useEffect(() => {
    try {
      if (typeof window !== 'undefined' && window.innerWidth < 1200) return
      localStorage.setItem('muse-group-panel-open', panelOpen ? '1' : '0')
    } catch {
      // ignore storage errors
    }
  }, [panelOpen])

  const groupsQuery = useQuery<PhaseIGroup[]>({
    queryKey: groupKeys.all,
    queryFn: listGroups,
    refetchInterval: (query) => (query.state.data?.some((group) => group.activeRunId) ? 2000 : false),
  })
  const groups = groupsQuery.data ?? []

  const liveQuery = useQuery<PhaseIGroup>({
    queryKey: groupKeys.one(activeId),
    queryFn: () => getGroup(activeId),
    enabled: Boolean(activeId) && activeId !== closingId,
    refetchInterval: (query) => (query.state.data?.activeRunId ? 2500 : false),
    staleTime: 1500,
    retry: false,
  })

  const listGroup = useMemo(() => groups.find((group) => group.id === activeId), [groups, activeId])
  const activeGroup = useMemo<PhaseIGroup | undefined>(() => {
    const single = liveQuery.data && liveQuery.data.id === activeId ? liveQuery.data : undefined
    if (!listGroup) return single
    if (!single) return listGroup
    const listTime = Date.parse(listGroup.updatedAt)
    const singleTime = Date.parse(single.updatedAt)
    return singleTime >= listTime ? single : listGroup
  }, [listGroup, liveQuery.data, activeId])

  // If the active group disappears (deleted elsewhere / notification), fall back to console.
  useEffect(() => {
    if (view !== 'room' || !activeId) return
    if (!groupsQuery.isSuccess) return
    if (listGroup || liveQuery.data) return
    if (liveQuery.isLoading || liveQuery.isFetching) return
    setActiveId('')
    setView('console')
  }, [
    view,
    activeId,
    groupsQuery.isSuccess,
    listGroup,
    liveQuery.data,
    liveQuery.isLoading,
    liveQuery.isFetching,
  ])

  // One-shot deep links: openGroups({ groupId, panel, view }).
  useEffect(() => {
    if (!intent) return
    if (intent.view) setView(intent.view)
    else if (!intent.groupId) setView('console')
    if (intent.groupId) {
      setActiveId(intent.groupId)
      setView('room')
      if (intent.panel === 'closed') setPanelOpen(false)
      else if (intent.panel) {
        setAdminTab(intent.panel)
        setPanelOpen(true)
      }
    }
    onIntentHandled(intent.nonce)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [intent?.nonce])

  // One-shot "new group" requests (Fleet Wall 拉群协作 / command palette).
  useEffect(() => {
    if (!newGroupRequest) return
    const seed = newGroupRequest.seed
    const cloneFrom = seed?.cloneFromId
      ? groups.find((group) => group.id === seed.cloneFromId)
      : undefined
    setOpenNew({ seed, cloneFrom })
    onNewGroupHandled(newGroupRequest.nonce)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [newGroupRequest?.nonce])

  const stats = useMemo(() => computeGroupStats(groups), [groups])
  const counts = useMemo(() => countByStatus(groups), [groups])
  const shown = useMemo(() => filterGroups(groups, filter), [groups, filter])

  const updateDraft = useCallback((groupId: string, patch: Partial<RoomDraft>) => {
    setDrafts((prev) => ({
      ...prev,
      [groupId]: { ...(prev[groupId] ?? DEFAULT_ROOM_DRAFT), ...patch },
    }))
  }, [])

  const patchFilter = (patch: Partial<GroupFilterState>) => setFilter((prev) => ({ ...prev, ...patch }))

  const enterRoom = (groupId: string, tab?: GroupAdminTab) => {
    setActiveId(groupId)
    setView('room')
    if (tab) {
      setAdminTab(tab)
      setPanelOpen(true)
    }
  }

  const applyUpdated = (updated: PhaseIGroup) => {
    client.setQueryData(groupKeys.one(updated.id), updated)
    void client.invalidateQueries({ queryKey: groupKeys.all })
  }

  const pinMutation = useMutation({
    mutationFn: (group: PhaseIGroup) => updateGroup(group.id, { pinned: !group.pinned }),
    onSuccess: (updated) => {
      applyUpdated(updated)
      notify(updated.pinned ? `已置顶「${updated.name}」` : `已取消置顶「${updated.name}」`)
    },
  })

  const archiveMutation = useMutation({
    mutationFn: (group: PhaseIGroup) => updateGroup(group.id, { archived: !group.archivedAt }),
    onSuccess: (updated) => {
      applyUpdated(updated)
      notify(
        updated.archivedAt
          ? `已归档「${updated.name}」，可在「已归档」中查看`
          : `已恢复「${updated.name}」`,
      )
    },
  })

  const deleteMutation = useMutation({
    mutationFn: (id: string) => deleteGroup(id),
    onSuccess: (_, id) => {
      const target = groups.find((group) => group.id === id)
      void client.cancelQueries({ queryKey: groupKeys.one(id) })
      void client.cancelQueries({ queryKey: groupKeys.messages(id) })
      void client.cancelQueries({ queryKey: groupKeys.peers(id) })
      client.setQueryData<PhaseIGroup[]>(groupKeys.all, (prev) =>
        Array.isArray(prev) ? prev.filter((item) => item.id !== id) : prev,
      )
      setDrafts((prev) => {
        if (!(id in prev)) return prev
        const next = { ...prev }
        delete next[id]
        return next
      })
      setConfirmDelete(null)
      setClosingId('')
      if (activeId === id) {
        setActiveId('')
        setView('console')
      }
      queueMicrotask(() => {
        client.removeQueries({ queryKey: groupKeys.one(id), type: 'inactive' })
        client.removeQueries({ queryKey: groupKeys.messages(id), type: 'inactive' })
        client.removeQueries({ queryKey: groupKeys.peers(id), type: 'inactive' })
      })
      void client.invalidateQueries({ queryKey: groupKeys.all })
      notify(`群聊「${target?.name ?? id.slice(0, 8)}」已删除`)
    },
    onError: () => {
      setConfirmDelete(null)
      setClosingId('')
    },
  })

  const handleCreated = (group: PhaseIGroup, kind: 'created' | 'cloned') => {
    setOpenNew(null)
    client.setQueryData(groupKeys.one(group.id), group)
    void client.invalidateQueries({ queryKey: groupKeys.all })
    if (kind === 'created') {
      setActiveId(group.id)
      setView('room')
    }
  }

  /* ---------------------------------------------------------------------- */

  const zone = settings?.timezone
  const roomGroup = activeGroup

  if (view === 'room' && roomGroup) {
    return (
      <div className={'groups-room-layout' + (panelOpen ? ' ga-open' : '')}>
        <GroupRoom
          key={roomGroup.id}
          group={roomGroup}
          draft={drafts[roomGroup.id] ?? DEFAULT_ROOM_DRAFT}
          onDraftChange={(patch) => updateDraft(roomGroup.id, patch)}
          panelOpen={panelOpen}
          onTogglePanel={() => setPanelOpen((value) => !value)}
          onOpenAdmin={(tab) => {
            setAdminTab(tab)
            setPanelOpen(true)
          }}
          onBack={() => setView('console')}
          notify={notify}
        />
        {panelOpen && (
          <GroupAdminPanel
            key={roomGroup.id + ':panel'}
            group={roomGroup}
            accounts={accounts}
            tab={adminTab}
            onTabChange={setAdminTab}
            onClose={() => setPanelOpen(false)}
            onBeginDelete={(id) => setClosingId(id)}
            onDeleted={() => {
              setClosingId('')
              setActiveId('')
              setView('console')
            }}
            notify={notify}
          />
        )}
        {panelOpen && (
          <button
            type="button"
            className="ga-backdrop"
            aria-label="关闭群管理面板"
            tabIndex={-1}
            onClick={() => setPanelOpen(false)}
          />
        )}
      </div>
    )
  }

  return (
    <div className="groups-page">
      <div className="groups-head">
        <div className="groups-head-title">
          <span className="net-kicker">SQUAD OPS // GROUP COMMAND</span>
          <h1>群聊</h1>
          <small>多 Muse 拉群协作 · 群聊管理台 · 协作室与归档</small>
        </div>
        <div className="groups-head-actions">
          <button type="button" className="primary" onClick={() => setOpenNew({})}>
            <UiIcon icon="lucide:plus" size={14} /> 新建群聊
          </button>
        </div>
      </div>

      <div className="grp-stat-strip" role="group" aria-label="群聊统计">
        <div className="grp-stat">
          <span>活跃群</span>
          <strong>{stats.active}</strong>
          <small>不含已归档</small>
        </div>
        <div className="grp-stat">
          <span>运行中</span>
          <strong>{stats.running}</strong>
          <small>正在协作</small>
        </div>
        <div className="grp-stat">
          <span>成员席位</span>
          <strong>{stats.seats}</strong>
          <small>{stats.active ? `均 ${(stats.seats / stats.active).toFixed(1)} 人/群` : '—'}</small>
        </div>
        <div className="grp-stat">
          <span>累计消息</span>
          <strong>{stats.messages}</strong>
          <small>活跃群口径</small>
        </div>
      </div>

      <div className="grp-console-bar">
        <div className="grp-search">
          <UiIcon icon="lucide:search" size={14} />
          <input
            aria-label="搜索群聊"
            placeholder="搜索群名、简介、成员或角色…"
            value={filter.q}
            onChange={(event) => patchFilter({ q: event.target.value })}
          />
          {filter.q && (
            <button
              type="button"
              className="grp-search-clear"
              aria-label="清除搜索"
              onClick={() => patchFilter({ q: '' })}
            >
              <UiIcon icon="lucide:x" size={11} />
            </button>
          )}
        </div>

        <div className="grp-filter-pills" role="group" aria-label="状态筛选">
          {GROUP_STATUS_FILTERS.map((item) => (
            <button
              type="button"
              key={item.key}
              className={'filter-pill' + (filter.status === item.key ? ' active' : '')}
              aria-pressed={filter.status === item.key}
              onClick={() => patchFilter({ status: item.key })}
            >
              {item.label}
              <em className="grp-pill-count">{counts[item.key]}</em>
            </button>
          ))}
        </div>

        <div className="grp-console-bar-right">
          <select
            aria-label="驱动筛选"
            value={filter.driver}
            onChange={(event) => patchFilter({ driver: event.target.value as 'all' | DriverKind })}
          >
            <option value="all">全部驱动</option>
            {(Object.keys(DRIVER_META) as DriverKind[]).map((driver) => (
              <option key={driver} value={driver}>
                {DRIVER_META[driver].label}
              </option>
            ))}
          </select>
          <select
            aria-label="排序方式"
            value={filter.sort}
            onChange={(event) => patchFilter({ sort: event.target.value as GroupFilterState['sort'] })}
          >
            {GROUP_SORTS.map((sort) => (
              <option key={sort.key} value={sort.key}>
                {sort.label}
              </option>
            ))}
          </select>
          <div className="switch" role="group" aria-label="群聊视图切换">
            <button
              type="button"
              aria-label="卡片视图"
              aria-pressed={layout === 'cards'}
              className={layout === 'cards' ? 'selected' : ''}
              onClick={() => setLayout('cards')}
            >
              <UiIcon icon="lucide:layout-grid" size={15} />
            </button>
            <button
              type="button"
              aria-label="列表视图"
              aria-pressed={layout === 'table'}
              className={layout === 'table' ? 'selected' : ''}
              onClick={() => setLayout('table')}
            >
              <UiIcon icon="lucide:list" size={15} />
            </button>
          </div>
        </div>
      </div>

      {groupsQuery.isLoading ? (
        <div className="net-card grp-console-empty">
          <UiIcon icon="lucide:loader-2" size={18} className="spin" />
          <p>正在读取群聊…</p>
        </div>
      ) : groups.length === 0 ? (
        <div className="net-card grp-console-empty">
          <UiIcon icon="lucide:users" size={28} />
          <h2>还没有群聊</h2>
          <p>
            把 2–12 位同驱动 Muse 拉进协作室：并发广播同时开工，或按角色顺序接力圆桌多轮打磨；支持
            @单人、@所有人、群规、附件与 Markdown 导出。
          </p>
          <button type="button" className="primary" onClick={() => setOpenNew({})}>
            <UiIcon icon="lucide:plus" size={14} /> 新建群聊
          </button>
        </div>
      ) : shown.length === 0 ? (
        <div className="net-card grp-console-empty">
          <UiIcon icon="lucide:search" size={24} />
          <h2>没有符合条件的群聊</h2>
          <p>尝试更换搜索关键词，或调整状态 / 驱动 / 排序筛选条件。</p>
          <button type="button" className="tiny-btn" onClick={() => setFilter(DEFAULT_GROUP_FILTER)}>
            清除筛选
          </button>
        </div>
      ) : layout === 'cards' ? (
        <div className="grp-card-grid" role="list" aria-label="群聊列表">
          {shown.map((group) => (
            <GroupCard
              key={group.id}
              group={group}
              zone={zone}
              onEnter={enterRoom}
              onEdit={(id) => enterRoom(id, 'settings')}
              onClone={(target) => setOpenNew({ cloneFrom: target })}
              onPin={(target) => pinMutation.mutate(target)}
              onArchive={(target) => archiveMutation.mutate(target)}
              onDelete={(target) => setConfirmDelete(target)}
              pinBusy={pinMutation.isPending}
              archiveBusy={archiveMutation.isPending}
            />
          ))}
        </div>
      ) : (
        <div className="table-wrap grp-table-wrap">
          <table className="grp-table">
            <thead>
              <tr>
                <th>群聊</th>
                <th>驱动 / 模式</th>
                <th>成员与角色流</th>
                <th>消息</th>
                <th>最近活跃</th>
                <th>状态</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((group) => {
                const members = sortedMembers(group)
                const running = isGroupRunning(group)
                const archived = isGroupArchived(group)
                return (
                  <tr key={group.id} className={archived ? 'archived' : running ? 'running' : ''}>
                    <td>
                      <div className="grp-table-name">
                        <button
                          type="button"
                          className={'grp-pin mini' + (group.pinned ? ' active' : '')}
                          aria-pressed={Boolean(group.pinned)}
                          aria-label={`${group.pinned ? '取消置顶' : '置顶'} ${group.name}`}
                          title={group.pinned ? '取消置顶' : '置顶'}
                          onClick={() => pinMutation.mutate(group)}
                        >
                          <UiIcon icon="lucide:pin" size={12} />
                        </button>
                        <div className="min-w-0">
                          <strong>{group.name}</strong>
                          {group.description && <small>{group.description}</small>}
                        </div>
                      </div>
                    </td>
                    <td>
                      <div className="grp-table-chips">
                        <span className="net-chip">{DRIVER_META[group.driver]?.short}</span>
                        <span className="net-chip">{modeShort(group.mode, group.maxRounds)}</span>
                      </div>
                    </td>
                    <td>
                      <div className="grp-table-members">
                        <span>{members.length} 人</span>
                        <small>{roleFlow(group.members, group.mode)}</small>
                      </div>
                    </td>
                    <td className="font-mono">{group.messageCount}</td>
                    <td className="font-mono">
                      {group.lastMessageAt ? clock(group.lastMessageAt, zone, true) : '—'}
                    </td>
                    <td>
                      {running ? (
                        <span className="net-chip live">
                          <i className="grp-dot" /> 运行中
                        </span>
                      ) : archived ? (
                        <span className="net-chip">已归档</span>
                      ) : (
                        <span className="net-chip">活跃</span>
                      )}
                    </td>
                    <td>
                      <GroupActions
                        group={group}
                        onEnter={enterRoom}
                        onEdit={(id) => enterRoom(id, 'settings')}
                        onClone={(target) => setOpenNew({ cloneFrom: target })}
                        onArchive={(target) => archiveMutation.mutate(target)}
                        onDelete={(target) => setConfirmDelete(target)}
                      />
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      {openNew && (
        <NewGroupModal
          accounts={accounts}
          notify={notify}
          seed={openNew.seed}
          cloneFrom={openNew.cloneFrom}
          close={() => setOpenNew(null)}
          onCreated={handleCreated}
        />
      )}

      {confirmDelete && (
        <ConfirmDialog
          title="删除群聊"
          message={
            <>
              将永久删除群聊「<strong>{confirmDelete.name}</strong>」及其全部{' '}
              <strong>{confirmDelete.messageCount}</strong> 条消息记录（
              {confirmDelete.members.length} 位成员），此操作不可恢复。
            </>
          }
          confirmLabel="确认删除"
          danger
          busy={deleteMutation.isPending}
          onConfirm={() => {
            setClosingId(confirmDelete.id)
            deleteMutation.mutate(confirmDelete.id)
          }}
          onCancel={() => setConfirmDelete(null)}
        />
      )}
    </div>
  )
}

/* ---------------------------------------------------------------------------- *
 * Group card (管理台卡片)
 * ---------------------------------------------------------------------------- */

function GroupCard({
  group,
  zone,
  onEnter,
  onEdit,
  onClone,
  onPin,
  onArchive,
  onDelete,
  pinBusy,
  archiveBusy,
}: {
  group: PhaseIGroup
  zone?: string
  onEnter: (id: string) => void
  onEdit: (id: string) => void
  onClone: (group: PhaseIGroup) => void
  onPin: (group: PhaseIGroup) => void
  onArchive: (group: PhaseIGroup) => void
  onDelete: (group: PhaseIGroup) => void
  pinBusy: boolean
  archiveBusy: boolean
}) {
  const members = sortedMembers(group)
  const running = isGroupRunning(group)
  const archived = isGroupArchived(group)
  const pinned = isGroupPinned(group)
  const flow = roleFlow(group.members, group.mode)
  return (
    <article
      className={
        'grp-card' +
        (pinned ? ' pinned' : '') +
        (running ? ' running' : '') +
        (archived ? ' archived' : '')
      }
      role="listitem"
      aria-label={group.name}
    >
      {running && <span className="grp-card-scan" aria-hidden="true" />}
      <div className="grp-card-top">
        <button
          type="button"
          className={'grp-pin' + (pinned ? ' active' : '')}
          aria-pressed={pinned}
          aria-label={`${pinned ? '取消置顶' : '置顶'} ${group.name}`}
          title={pinned ? '取消置顶' : '置顶'}
          disabled={pinBusy}
          onClick={() => onPin(group)}
        >
          <UiIcon icon="lucide:pin" size={12} />
          {pinned && <span>PIN</span>}
        </button>
        <div className="grp-card-chips">
          <span className="net-chip">{DRIVER_META[group.driver]?.short ?? group.driver}</span>
          <span className="net-chip">{modeShort(group.mode, group.maxRounds)}</span>
          {running && (
            <span className="net-chip live">
              <i className="grp-dot" /> 运行中
            </span>
          )}
          {archived && <span className="net-chip">已归档</span>}
        </div>
      </div>

      <h3 className="grp-card-name">{group.name}</h3>
      <p className="grp-card-desc">{group.description || '暂无群简介'}</p>

      <div className="grp-card-members">
        <div className="grp-avatar-stack" aria-hidden="true">
          {members.slice(0, 4).map((member) => (
            <span className="grp-avatar" key={member.accountId} title={member.accountName}>
              {member.accountName.slice(0, 1)}
            </span>
          ))}
          {members.length > 4 && <span className="grp-avatar more">+{members.length - 4}</span>}
        </div>
        <span className="grp-card-count">{members.length} 位成员</span>
      </div>
      <div
        className="grp-role-flow"
        title={members.map((m) => `${m.accountName} · ${m.role}`).join(' / ')}
      >
        {flow}
      </div>

      <div className="grp-card-meta">
        <span>{group.messageCount} 条消息</span>
        <span>
          {group.lastMessageAt
            ? `最近 ${clock(group.lastMessageAt, zone, true)}`
            : `创建 ${clock(group.createdAt, zone, true)}`}
        </span>
      </div>

      <GroupActions
        group={group}
        onEnter={onEnter}
        onEdit={onEdit}
        onClone={onClone}
        onArchive={onArchive}
        onDelete={onDelete}
        archiveBusy={archiveBusy}
      />
    </article>
  )
}

function GroupActions({
  group,
  onEnter,
  onEdit,
  onClone,
  onArchive,
  onDelete,
  archiveBusy = false,
}: {
  group: PhaseIGroup
  onEnter: (id: string) => void
  onEdit: (id: string) => void
  onClone: (group: PhaseIGroup) => void
  onArchive: (group: PhaseIGroup) => void
  onDelete: (group: PhaseIGroup) => void
  archiveBusy?: boolean
}) {
  const running = isGroupRunning(group)
  const archived = isGroupArchived(group)
  return (
    <div className="grp-card-actions" role="group" aria-label={`${group.name} 操作`}>
      <button type="button" className="tiny-btn primary-mini" onClick={() => onEnter(group.id)}>
        进入协作室
      </button>
      <button type="button" className="tiny-btn" onClick={() => onEdit(group.id)}>
        编辑
      </button>
      <button type="button" className="tiny-btn" onClick={() => onClone(group)}>
        克隆
      </button>
      <button
        type="button"
        className="tiny-btn"
        disabled={running || archiveBusy}
        title={running ? '协作运行中不可归档或恢复' : undefined}
        onClick={() => onArchive(group)}
      >
        {archived ? '恢复' : '归档'}
      </button>
      <button
        type="button"
        className="tiny-btn danger-mini"
        disabled={running}
        title={running ? '协作运行中不可删除' : undefined}
        onClick={() => onDelete(group)}
      >
        删除
      </button>
    </div>
  )
}
