import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import type { Account, DriverKind, GroupMode, PeerAutoMeshResponse } from '@muse/shared'
import type {
  GroupMemberDraft,
  GroupPeerEdgeStatus,
  GroupPeersMatrix,
  NewGroupSeed,
  PhaseIGroup,
} from './api'
import {
  autoMeshGroupPeers,
  clearGroupMessages,
  cloneGroup,
  createGroup,
  deleteGroup,
  getGroupPeersMatrix,
  resetGroupSessions,
  updateGroup,
} from './api'
import { client, clock, connection, copyToClipboard, Overlay, UiIcon, useFleet } from './common'
import {
  addMemberDraft,
  applyRolePreset,
  buildCreateGroupPayload,
  buildSettingsPatch,
  candidateAccounts,
  clampHistoryLimit,
  DRIVER_META,
  draftToMembersInput,
  EDGE_STATUS_META,
  emptyGroupForm,
  GROUP_DESCRIPTION_MAX,
  GROUP_HISTORY_DEFAULT,
  GROUP_HISTORY_MAX,
  GROUP_HISTORY_MIN,
  GROUP_MODES,
  GROUP_NAME_MAX,
  GROUP_RULES_MAX,
  groupKeys,
  membersDirty,
  membersToDraft,
  modeLabel,
  moveInList,
  pickDefaultDriver,
  removeMemberDraft,
  ROLE_PRESETS,
  roleOptionsFor,
  seedMemberDrafts,
  setMemberRole,
  settingsDirty,
  settingsFromGroup,
  sortedMembers,
  validateGroupForm,
  validateMemberDrafts,
  edgeKey,
  matrixPairs,
  type GroupAdminTab,
  type GroupFormValues,
} from './groupModel'
import { AutoMeshResult } from './peers'

/* ---------------------------------------------------------------------------- *
 * ConfirmDialog — shared confirmation modal (delete / archive / clear / reset)
 * ---------------------------------------------------------------------------- */

export function ConfirmDialog({
  title,
  message,
  children,
  confirmLabel = '确认',
  cancelLabel = '取消',
  danger = false,
  busy = false,
  onConfirm,
  onCancel,
}: {
  title: string
  message?: ReactNode
  children?: ReactNode
  confirmLabel?: string
  cancelLabel?: string
  danger?: boolean
  busy?: boolean
  onConfirm: () => void
  onCancel: () => void
}) {
  useEffect(() => {
    const esc = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) onCancel()
    }
    window.addEventListener('keydown', esc)
    return () => window.removeEventListener('keydown', esc)
  }, [busy, onCancel])
  return (
    <div
      className="overlay confirm-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onCancel()
      }}
    >
      <section role="alertdialog" aria-modal="true" aria-label={title} className="confirm-dialog">
        <div className="confirm-body">
          <span className={'confirm-icon' + (danger ? ' danger' : '')} aria-hidden="true">
            <UiIcon icon={danger ? 'lucide:alert-triangle' : 'lucide:circle-help'} size={18} />
          </span>
          <div className="confirm-copy">
            <h2>{title}</h2>
            {message && <div className="confirm-msg">{message}</div>}
            {children}
          </div>
        </div>
        <div className="confirm-actions">
          <button type="button" className="tiny-btn" disabled={busy} onClick={onCancel}>
            {cancelLabel}
          </button>
          <button
            type="button"
            className={danger ? 'tiny-btn danger-mini' : 'primary'}
            disabled={busy}
            onClick={onConfirm}
          >
            {busy ? '处理中…' : confirmLabel}
          </button>
        </div>
      </section>
    </div>
  )
}

/* ---------------------------------------------------------------------------- *
 * GroupFormFields — reused by NewGroupModal (create) & admin settings tab
 * ---------------------------------------------------------------------------- */

export function GroupFormFields({
  idPrefix,
  values,
  onChange,
  variant = 'create',
  autoFocus = false,
  disabled = false,
}: {
  idPrefix: string
  values: GroupFormValues
  onChange: (patch: Partial<GroupFormValues>) => void
  variant?: 'create' | 'edit'
  autoFocus?: boolean
  disabled?: boolean
}) {
  const modeMeta = GROUP_MODES.find((mode) => mode.key === values.mode) ?? GROUP_MODES[0]
  return (
    <div className="grp-form-fields">
      <div className="grp-form-grid">
        <label htmlFor={`${idPrefix}-name`}>
          群聊名称
          <input
            id={`${idPrefix}-name`}
            aria-label="群聊名称"
            value={values.name}
            onChange={(event) => onChange({ name: event.target.value })}
            placeholder="例如：新品发布攻坚组"
            maxLength={GROUP_NAME_MAX}
            autoFocus={autoFocus}
            disabled={disabled}
          />
        </label>
        <label htmlFor={`${idPrefix}-desc`}>
          群目标 / 简介（可选）
          <input
            id={`${idPrefix}-desc`}
            aria-label="群目标 / 简介"
            value={values.description}
            onChange={(event) => onChange({ description: event.target.value })}
            placeholder="一句话说明这个群要协同交付什么"
            maxLength={GROUP_DESCRIPTION_MAX}
            disabled={disabled}
          />
        </label>
      </div>

      <label htmlFor={`${idPrefix}-rules`} className="grp-rules-field">
        <span className="grp-rules-head">
          <span>群规（可选）</span>
          <small className={values.rules.length > GROUP_RULES_MAX ? 'over' : ''}>
            {values.rules.length}/{GROUP_RULES_MAX}
          </small>
        </span>
        <textarea
          id={`${idPrefix}-rules`}
          aria-label="群规"
          rows={variant === 'edit' ? 4 : 2}
          value={values.rules}
          onChange={(event) => onChange({ rules: event.target.value.slice(0, GROUP_RULES_MAX) })}
          maxLength={GROUP_RULES_MAX}
          placeholder="约定输出格式、评审标准、禁止事项等；每次协作会作为系统规则注入上下文…"
          disabled={disabled}
        />
      </label>

      <div className="grp-form-inline">
        <div className="grp-field">
          <span className="net-kicker">默认协同模式</span>
          <div className="grp-seg" role="group" aria-label="默认协同模式">
            {GROUP_MODES.map((mode) => (
              <button
                type="button"
                key={mode.key}
                className={values.mode === mode.key ? 'active' : ''}
                aria-pressed={values.mode === mode.key}
                disabled={disabled}
                onClick={() => onChange({ mode: mode.key })}
              >
                {mode.label}
              </button>
            ))}
          </div>
        </div>
        {values.mode === 'relay' && (
          <div className="grp-field">
            <span className="net-kicker">默认接力轮次</span>
            <div className="grp-seg" role="group" aria-label="默认接力轮次">
              {[1, 2, 3].map((round) => (
                <button
                  type="button"
                  key={round}
                  className={values.maxRounds === round ? 'active' : ''}
                  aria-pressed={values.maxRounds === round}
                  disabled={disabled}
                  onClick={() => onChange({ maxRounds: round })}
                >
                  {round} 轮
                </button>
              ))}
            </div>
          </div>
        )}
        <label htmlFor={`${idPrefix}-history`} className="grp-history-field">
          上下文历史窗口
          <input
            id={`${idPrefix}-history`}
            aria-label="上下文历史窗口"
            type="number"
            min={GROUP_HISTORY_MIN}
            max={GROUP_HISTORY_MAX}
            step={1}
            value={values.historyLimit}
            onChange={(event) => onChange({ historyLimit: clampHistoryLimit(event.target.value) })}
            disabled={disabled}
          />
        </label>
      </div>
      <small className="grp-field-hint">
        {modeMeta.hint} 上下文历史窗口为每次回复携带的最近历史消息条数（
        {GROUP_HISTORY_MIN}–{GROUP_HISTORY_MAX}，默认 {GROUP_HISTORY_DEFAULT}）。
      </small>
    </div>
  )
}

/* ---------------------------------------------------------------------------- *
 * NewGroupModal — create (optionally seeded from Fleet Wall) or clone a group
 * ---------------------------------------------------------------------------- */

export function NewGroupModal({
  accounts,
  notify,
  close,
  onCreated,
  seed,
  cloneFrom,
}: {
  accounts: Account[]
  notify: (message: string) => void
  close: () => void
  onCreated: (group: PhaseIGroup, kind: 'created' | 'cloned') => void
  seed?: NewGroupSeed
  cloneFrom?: PhaseIGroup
}) {
  if (cloneFrom) {
    return (
      <CloneGroupModal
        accounts={accounts}
        notify={notify}
        close={close}
        onCreated={onCreated}
        cloneFrom={cloneFrom}
      />
    )
  }
  return (
    <CreateGroupModal
      accounts={accounts}
      notify={notify}
      close={close}
      onCreated={onCreated}
      seed={seed}
    />
  )
}

function CreateGroupModal({
  accounts,
  notify,
  close,
  onCreated,
  seed,
}: {
  accounts: Account[]
  notify: (message: string) => void
  close: () => void
  onCreated: (group: PhaseIGroup, kind: 'created') => void
  seed?: NewGroupSeed
}) {
  const drivers = useMemo(() => [...new Set(accounts.map((account) => account.driver))], [accounts])
  const [driver, setDriver] = useState<DriverKind>(() => pickDefaultDriver(accounts, seed?.driver))
  const activeDriver = drivers.includes(driver) ? driver : (drivers[0] ?? 'mock')
  const [values, setValues] = useState<GroupFormValues>(() => ({
    ...emptyGroupForm(),
    ...(seed?.name ? { name: seed.name } : {}),
  }))
  const [selected, setSelected] = useState<GroupMemberDraft[]>(() =>
    seedMemberDrafts(accounts, activeDriver, seed?.members),
  )
  const [error, setError] = useState('')

  const candidateList = useMemo(
    () => accounts.filter((account) => account.driver === activeDriver),
    [accounts, activeDriver],
  )
  const accountById = useMemo(
    () => new Map(accounts.map((account) => [account.accountId, account])),
    [accounts],
  )

  const createMutation = useMutation({
    mutationFn: (payload: Parameters<typeof createGroup>[0]) => createGroup(payload),
    onSuccess: async (group) => {
      await client.invalidateQueries({ queryKey: groupKeys.all })
      notify(`群聊「${group.name}」已创建`)
      onCreated(group, 'created')
    },
    onError: (err) => setError(err instanceof Error ? err.message : '创建群聊失败'),
  })

  const pickDriver = (next: DriverKind) => {
    if (next === activeDriver) return
    setDriver(next)
    setSelected([])
    setError('')
  }

  const toggleMember = (account: Account) => {
    setError('')
    setSelected((prev) => {
      if (prev.some((member) => member.accountId === account.accountId)) {
        return removeMemberDraft(prev, account.accountId)
      }
      if (prev.length >= 12) {
        notify('群聊最多支持 12 名成员')
        return prev
      }
      return addMemberDraft(prev, account)
    })
  }

  const submit = (event?: FormEvent) => {
    event?.preventDefault()
    const built = buildCreateGroupPayload(values, selected)
    if (built.error || !built.payload) {
      setError(built.error || '请检查表单内容')
      return
    }
    setError('')
    createMutation.mutate(built.payload)
  }

  return (
    <Overlay
      title="新建群聊"
      subtitle="同驱动隔离 · 2–12 位 Muse · 群规、角色模板与接力顺序"
      close={close}
      wide
    >
      <form className="grp-new-form" onSubmit={submit}>
        <GroupFormFields
          idPrefix="new-group"
          values={values}
          onChange={(patch) => {
            setValues((prev) => ({ ...prev, ...patch }))
            setError('')
          }}
          variant="create"
          autoFocus
        />

        <div className="grp-field">
          <span className="net-kicker">01 · 选择接入驱动（同驱动隔离）</span>
          <div className="grp-driver-tabs">
            {(['mock', 'protocol', 'connector'] as DriverKind[])
              .filter((kind) => drivers.includes(kind))
              .map((kind) => (
                <button
                  type="button"
                  key={kind}
                  className={activeDriver === kind ? 'active' : ''}
                  aria-pressed={activeDriver === kind}
                  onClick={() => pickDriver(kind)}
                >
                  {DRIVER_META[kind].label}{' '}
                  <em>{accounts.filter((account) => account.driver === kind).length}</em>
                </button>
              ))}
            {drivers.length === 0 && <small>暂无可用 Muse 账号，请先到「舰队墙」创建。</small>}
          </div>
          <small>同一群聊只能包含同一种驱动的账号，避免 mock / protocol / connector 混拉。</small>
        </div>

        <div className="grp-new-cols">
          <div className="grp-field">
            <span className="net-kicker">02 · 选择成员（{selected.length}/12）</span>
            <div className="grp-pick-grid">
              {candidateList.map((account) => {
                const isSelected = selected.some((member) => member.accountId === account.accountId)
                return (
                  <button
                    type="button"
                    key={account.accountId}
                    className={'grp-pick' + (isSelected ? ' selected' : '')}
                    aria-pressed={isSelected}
                    onClick={() => toggleMember(account)}
                  >
                    <span className="grp-pick-check">
                      {isSelected && <UiIcon icon="lucide:check" size={11} />}
                    </span>
                    <span className="grp-pick-name">{account.name}</span>
                    <small>
                      {account.tags[0] ?? '未分组'} ·{' '}
                      {account.connection === 'online' ? '在线' : connection[account.connection]}
                    </small>
                  </button>
                )
              })}
              {candidateList.length === 0 && (
                <div className="grp-side-empty">该驱动下暂无可用账号。</div>
              )}
            </div>
          </div>

          <div className="grp-field">
            <span className="net-kicker">03 · 角色模板预设与接力顺序</span>
            <div className="grp-preset-row">
              {ROLE_PRESETS.map((preset) => (
                <button
                  type="button"
                  key={preset.name}
                  className="tiny-btn"
                  disabled={!selected.length}
                  title={preset.roles.join(' → ')}
                  onClick={() => setSelected((prev) => applyRolePreset(prev, preset.roles))}
                >
                  <UiIcon icon={preset.icon} size={12} /> {preset.name}
                </button>
              ))}
            </div>
            <div className="grp-roster">
              {selected.length === 0 ? (
                <div className="grp-side-empty">先从左侧选择至少 2 位 Muse，再分配角色与顺序。</div>
              ) : (
                selected.map((member, index) => {
                  const account = accountById.get(member.accountId)
                  return (
                    <div className="grp-roster-row" key={member.accountId}>
                      <span className="grp-order">{String(index + 1).padStart(2, '0')}</span>
                      <div className="grp-roster-name">
                        <strong>{account?.name ?? member.accountName}</strong>
                        <small>{DRIVER_META[account?.driver ?? activeDriver]?.short}</small>
                      </div>
                      <select
                        aria-label={`${account?.name ?? member.accountName} 的角色`}
                        value={member.role}
                        onChange={(event) =>
                          setSelected((prev) =>
                            setMemberRole(prev, member.accountId, event.target.value),
                          )
                        }
                      >
                        {roleOptionsFor(member.role).map((role) => (
                          <option key={role} value={role}>
                            {role}
                          </option>
                        ))}
                      </select>
                      <div className="grp-roster-btns">
                        <button
                          type="button"
                          className="tiny-btn"
                          aria-label={`上移 ${account?.name ?? member.accountName}`}
                          disabled={index === 0}
                          onClick={() => setSelected((prev) => moveInList(prev, index, -1))}
                        >
                          <UiIcon icon="lucide:chevron-up" size={12} />
                        </button>
                        <button
                          type="button"
                          className="tiny-btn"
                          aria-label={`下移 ${account?.name ?? member.accountName}`}
                          disabled={index === selected.length - 1}
                          onClick={() => setSelected((prev) => moveInList(prev, index, 1))}
                        >
                          <UiIcon icon="lucide:chevron-down" size={12} />
                        </button>
                        <button
                          type="button"
                          className="tiny-btn"
                          aria-label={`移除 ${account?.name ?? member.accountName}`}
                          onClick={() =>
                            setSelected((prev) => removeMemberDraft(prev, member.accountId))
                          }
                        >
                          <UiIcon icon="lucide:x" size={12} />
                        </button>
                      </div>
                    </div>
                  )
                })
              )}
            </div>
          </div>
        </div>

        {error && (
          <div className="grp-form-error" role="alert">
            <UiIcon icon="lucide:alert-triangle" size={13} /> {error}
          </div>
        )}
        <div className="grp-form-actions">
          <button type="button" className="tiny-btn" onClick={close}>
            取消
          </button>
          <button
            type="submit"
            className="primary"
            disabled={createMutation.isPending || !values.name.trim() || selected.length < 2}
          >
            <UiIcon icon="lucide:users" size={13} />{' '}
            {createMutation.isPending ? '正在拉群…' : `创建群聊 (${selected.length})`}
          </button>
        </div>
      </form>
    </Overlay>
  )
}

function CloneGroupModal({
  accounts,
  notify,
  close,
  onCreated,
  cloneFrom,
}: {
  accounts: Account[]
  notify: (message: string) => void
  close: () => void
  onCreated: (group: PhaseIGroup, kind: 'cloned') => void
  cloneFrom: PhaseIGroup
}) {
  const defaultName = `${cloneFrom.name} 副本`.slice(0, GROUP_NAME_MAX)
  const [name, setName] = useState(defaultName)
  const [error, setError] = useState('')
  const members = sortedMembers(cloneFrom)

  const cloneMutation = useMutation({
    mutationFn: () => cloneGroup(cloneFrom.id, { name: name.trim() }),
    onSuccess: async (group) => {
      await client.invalidateQueries({ queryKey: groupKeys.all })
      notify(`已克隆群聊「${group.name}」`)
      onCreated(group, 'cloned')
    },
    onError: (err) => setError(err instanceof Error ? err.message : '克隆群聊失败'),
  })

  const submit = (event?: FormEvent) => {
    event?.preventDefault()
    if (!name.trim()) {
      setError('请填写新群聊名称')
      return
    }
    setError('')
    cloneMutation.mutate()
  }

  return (
    <Overlay
      title="克隆群聊"
      subtitle={`复制「${cloneFrom.name}」的成员、角色、群规与设置`}
      close={close}
      wide
    >
      <form className="grp-new-form" onSubmit={submit}>
        <label htmlFor="clone-group-name">
          新群聊名称
          <input
            id="clone-group-name"
            aria-label="新群聊名称"
            value={name}
            onChange={(event) => {
              setName(event.target.value)
              setError('')
            }}
            maxLength={GROUP_NAME_MAX}
            placeholder="输入克隆后的群聊名称"
            autoFocus
          />
        </label>

        <div className="grp-clone-preview">
          <div className="grp-clone-row">
            <span className="net-kicker">来源群聊</span>
            <div className="grp-clone-chips">
              <span className="net-chip">{cloneFrom.name}</span>
              <span className="net-chip">{DRIVER_META[cloneFrom.driver]?.label}</span>
              <span className="net-chip">{modeLabel(cloneFrom.mode, cloneFrom.maxRounds)}</span>
              <span className="net-chip">
                历史窗口 {cloneFrom.historyLimit ?? GROUP_HISTORY_DEFAULT}
              </span>
            </div>
          </div>
          {cloneFrom.description && (
            <div className="grp-clone-row">
              <span className="net-kicker">群简介</span>
              <p>{cloneFrom.description}</p>
            </div>
          )}
          {cloneFrom.rules && (
            <div className="grp-clone-row">
              <span className="net-kicker">群规</span>
              <p className="whitespace-pre-wrap">{cloneFrom.rules}</p>
            </div>
          )}
          <div className="grp-clone-row">
            <span className="net-kicker">成员与角色（{members.length} 位）</span>
            <div className="grp-clone-roster">
              {members.map((member, index) => (
                <span className="net-chip" key={member.accountId}>
                  {String(index + 1).padStart(2, '0')} · {member.accountName}
                  {accountExists(accounts, member.accountId) ? '' : '（账号已不存在）'} · {member.role}
                </span>
              ))}
            </div>
          </div>
          <small>克隆将完整保留成员顺序、角色分配、群规与协同设置；消息记录不会复制。</small>
        </div>

        {error && (
          <div className="grp-form-error" role="alert">
            <UiIcon icon="lucide:alert-triangle" size={13} /> {error}
          </div>
        )}
        <div className="grp-form-actions">
          <button type="button" className="tiny-btn" onClick={close}>
            取消
          </button>
          <button type="submit" className="primary" disabled={cloneMutation.isPending || !name.trim()}>
            <UiIcon icon="lucide:copy" size={13} /> {cloneMutation.isPending ? '正在克隆…' : '确认克隆'}
          </button>
        </div>
      </form>
    </Overlay>
  )
}

function accountExists(accounts: Account[], accountId: string): boolean {
  return accounts.some((account) => account.accountId === accountId)
}

/* ---------------------------------------------------------------------------- *
 * GroupAdminPanel — collapsible right-hand admin sheet (members / settings / network)
 * ---------------------------------------------------------------------------- */

export function GroupAdminPanel({
  group,
  accounts,
  tab,
  onTabChange,
  onClose,
  onDeleted,
  onBeginDelete,
  notify,
}: {
  group: PhaseIGroup
  accounts: Account[]
  tab: GroupAdminTab
  onTabChange: (tab: GroupAdminTab) => void
  onClose: () => void
  onDeleted: () => void
  onBeginDelete: (id: string) => void
  notify: (message: string) => void
}) {
  const tabs = useMemo(() => {
    const base: Array<{ id: GroupAdminTab; label: string; icon: string }> = [
      { id: 'members', label: '成员', icon: 'lucide:users' },
      { id: 'settings', label: '设置', icon: 'lucide:sliders-horizontal' },
    ]
    if (group.driver === 'protocol') {
      base.push({ id: 'network', label: '网络', icon: 'lucide:network' })
    }
    return base
  }, [group.driver])
  const effectiveTab: GroupAdminTab = tab === 'network' && group.driver !== 'protocol' ? 'settings' : tab
  const [membersDirty, setMembersDirty] = useState(false)
  const [settingsDirty, setSettingsDirty] = useState(false)
  const [pending, setPending] = useState<(() => void) | null>(null)
  const dirtyNow =
    effectiveTab === 'members' ? membersDirty : effectiveTab === 'settings' ? settingsDirty : false

  const guard = (action: () => void) => {
    if (dirtyNow) {
      setPending(() => action)
      return
    }
    action()
  }

  const switchTab = (next: GroupAdminTab) => {
    if (next === effectiveTab) return
    guard(() => onTabChange(next))
  }

  return (
    <aside className="ga-panel" id="group-admin-panel" aria-label="群管理面板">
      <div className="ga-head">
        <div className="ga-head-title">
          <span className="net-kicker">GROUP ADMIN</span>
          <strong>{group.name}</strong>
        </div>
        <button
          type="button"
          className="icon"
          aria-label="收起群管理面板"
          title="收起群管理面板"
          onClick={() => guard(onClose)}
        >
          <UiIcon icon="lucide:x" size={15} />
        </button>
      </div>

      <div className="ga-tabs" role="tablist" aria-label="群管理面板标签">
        {tabs.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={effectiveTab === item.id}
            className={'ga-tab' + (effectiveTab === item.id ? ' active' : '')}
            onClick={() => switchTab(item.id)}
          >
            <UiIcon icon={item.icon} size={12} /> {item.label}
            {effectiveTab === item.id && dirtyNow && (
              <i className="ga-dirty-dot" title="有未保存的更改" aria-label="有未保存的更改" />
            )}
          </button>
        ))}
      </div>

      <div
        className="ga-body"
        role="tabpanel"
        aria-label={tabs.find((item) => item.id === effectiveTab)?.label ?? '成员'}
      >
        {effectiveTab === 'members' && (
          <MembersTab
            key={group.id}
            group={group}
            accounts={accounts}
            notify={notify}
            onDirtyChange={setMembersDirty}
          />
        )}
        {effectiveTab === 'settings' && (
          <SettingsTab
            key={group.id}
            group={group}
            notify={notify}
            onDirtyChange={setSettingsDirty}
            onDeleted={onDeleted}
            onBeginDelete={onBeginDelete}
          />
        )}
        {effectiveTab === 'network' && <NetworkTab key={group.id} group={group} notify={notify} />}
      </div>

      {pending && (
        <ConfirmDialog
          title="有未保存的更改"
          message="当前标签页存在尚未保存的修改，继续操作将丢失这些更改。确定放弃吗？"
          confirmLabel="放弃更改"
          danger
          onConfirm={() => {
            const run = pending
            setPending(null)
            setMembersDirty(false)
            setSettingsDirty(false)
            run()
          }}
          onCancel={() => setPending(null)}
        />
      )}
    </aside>
  )
}

/* ---------------------------------------------------------------------------- *
 * Tab 1 — Members (独立保存域：仅在成员实际变化时发送 members)
 * ---------------------------------------------------------------------------- */

function MembersTab({
  group,
  accounts,
  notify,
  onDirtyChange,
}: {
  group: PhaseIGroup
  accounts: Account[]
  notify: (message: string) => void
  onDirtyChange: (dirty: boolean) => void
}) {
  const [drafts, setDrafts] = useState<GroupMemberDraft[]>(() => membersToDraft(group))
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [error, setError] = useState('')
  const [confirmSave, setConfirmSave] = useState(false)
  const [confirmReset, setConfirmReset] = useState<{
    scope: 'all' | 'member'
    accountId?: string
    name?: string
  } | null>(null)
  const [resetting, setResetting] = useState(false)
  const dirty = membersDirty(group, drafts)

  useEffect(() => {
    onDirtyChange(dirty)
  }, [dirty, onDirtyChange])

  const candidates = useMemo(
    () => candidateAccounts(accounts, group.driver, drafts),
    [accounts, group.driver, drafts],
  )

  const saveMutation = useMutation({
    mutationFn: (members: Array<{ accountId: string; role: string }>) =>
      updateGroup(group.id, { members }),
    onSuccess: async (updated) => {
      client.setQueryData(groupKeys.one(group.id), updated)
      setDrafts(membersToDraft(updated))
      setConfirmSave(false)
      setError('')
      await client.invalidateQueries({ queryKey: groupKeys.all })
      notify('成员配置已保存')
    },
    onError: (err) => {
      setConfirmSave(false)
      setError(err instanceof Error ? err.message : '保存成员失败')
    },
  })

  const requestSave = () => {
    const message = validateMemberDrafts(drafts)
    if (message) {
      setError(message)
      return
    }
    if (!dirty) return
    setError('')
    if (group.activeRunId) {
      setConfirmSave(true)
      return
    }
    saveMutation.mutate(draftToMembersInput(drafts))
  }

  const addAccount = (account: Account) => {
    if (drafts.length >= 12) {
      notify('群聊最多支持 12 名成员')
      return
    }
    setError('')
    setDrafts((prev) => addMemberDraft(prev, account))
  }

  const resetSessions = async () => {
    if (!confirmReset || resetting) return
    setResetting(true)
    try {
      await resetGroupSessions(group.id, {
        scope: confirmReset.scope,
        ...(confirmReset.scope === 'member' && confirmReset.accountId
          ? { accountId: confirmReset.accountId }
          : {}),
      })
      setDrafts((prev) =>
        prev.map((member) =>
          confirmReset.scope === 'all' || member.accountId === confirmReset.accountId
            ? { ...member, remoteSessionId: null }
            : member,
        ),
      )
      notify(
        confirmReset.scope === 'all'
          ? '已重置全群 Protocol 会话'
          : `已重置 ${confirmReset.name ?? '成员'} 的会话`,
      )
      await Promise.all([
        client.invalidateQueries({ queryKey: groupKeys.one(group.id) }),
        client.invalidateQueries({ queryKey: groupKeys.all }),
      ])
    } catch (err) {
      notify(err instanceof Error ? err.message : '重置会话失败')
    } finally {
      setResetting(false)
      setConfirmReset(null)
    }
  }

  return (
    <div className="ga-tab-body ga-members">
      <section className="ga-section">
        <div className="ga-section-head">
          <span className="net-kicker">ROLE PRESETS · 套用角色模板</span>
        </div>
        <div className="grp-preset-row">
          {ROLE_PRESETS.map((preset) => (
            <button
              type="button"
              key={preset.name}
              className="tiny-btn"
              title={preset.roles.join(' → ')}
              onClick={() => {
                setError('')
                setDrafts((prev) => applyRolePreset(prev, preset.roles))
              }}
            >
              <UiIcon icon={preset.icon} size={12} /> {preset.name}
            </button>
          ))}
        </div>
      </section>

      <section className="ga-section">
        <div className="ga-section-head">
          <span className="net-kicker">MEMBERS · 成员与接力顺序（{drafts.length}/12）</span>
        </div>
        <div className="ga-member-list">
          {drafts.map((member, index) => {
            const isProtocol = member.driver === 'protocol' || group.driver === 'protocol'
            const openSession = Boolean(expanded[member.accountId])
            return (
              <div className="ga-member" key={member.accountId}>
                <div className="ga-member-main">
                  <span className="grp-order">{String(index + 1).padStart(2, '0')}</span>
                  <div className="grp-roster-name">
                    <strong>{member.accountName}</strong>
                    <small>
                      {DRIVER_META[member.driver]?.short} · {member.accountId.slice(0, 10)}
                    </small>
                  </div>
                  <select
                    aria-label={`${member.accountName} 的角色`}
                    value={member.role}
                    onChange={(event) => {
                      setError('')
                      setDrafts((prev) => setMemberRole(prev, member.accountId, event.target.value))
                    }}
                  >
                    {roleOptionsFor(member.role).map((role) => (
                      <option key={role} value={role}>
                        {role}
                      </option>
                    ))}
                  </select>
                  <div className="grp-roster-btns">
                    <button
                      type="button"
                      className="tiny-btn"
                      aria-label={`上移 ${member.accountName}`}
                      disabled={index === 0}
                      onClick={() => setDrafts((prev) => moveInList(prev, index, -1))}
                    >
                      <UiIcon icon="lucide:chevron-up" size={12} />
                    </button>
                    <button
                      type="button"
                      className="tiny-btn"
                      aria-label={`下移 ${member.accountName}`}
                      disabled={index === drafts.length - 1}
                      onClick={() => setDrafts((prev) => moveInList(prev, index, 1))}
                    >
                      <UiIcon icon="lucide:chevron-down" size={12} />
                    </button>
                    <button
                      type="button"
                      className="tiny-btn"
                      aria-label={`移除 ${member.accountName}`}
                      disabled={drafts.length <= 2}
                      title={drafts.length <= 2 ? '群聊至少保留 2 名成员' : undefined}
                      onClick={() => {
                        setError('')
                        setDrafts((prev) => removeMemberDraft(prev, member.accountId))
                      }}
                    >
                      <UiIcon icon="lucide:x" size={12} />
                    </button>
                  </div>
                </div>
                {isProtocol && (
                  <div className="ga-session-row">
                    <button
                      type="button"
                      className="tiny-btn ga-session-toggle"
                      aria-expanded={openSession}
                      onClick={() =>
                        setExpanded((prev) => ({
                          ...prev,
                          [member.accountId]: !prev[member.accountId],
                        }))
                      }
                    >
                      <UiIcon
                        icon={openSession ? 'lucide:chevron-down' : 'lucide:chevron-right'}
                        size={11}
                      />{' '}
                      Protocol 会话
                    </button>
                    {member.museId && (
                      <span className="net-chip mono" title={member.museId}>
                        muse {member.museId.slice(0, 14)}
                      </span>
                    )}
                    {member.remoteSessionId ? (
                      <span className="net-chip">会话已绑定</span>
                    ) : (
                      <span className="net-chip">尚未绑定会话</span>
                    )}
                  </div>
                )}
                {isProtocol && openSession && (
                  <div className="ga-session-box">
                    <div className="ga-kv">
                      <span className="net-kicker">remoteSessionId</span>
                      <code>{member.remoteSessionId || '未建立'}</code>
                      {member.remoteSessionId && (
                        <button
                          type="button"
                          className="tiny-btn"
                          onClick={() =>
                            void copyToClipboard(
                              member.remoteSessionId ?? '',
                              notify,
                              '已复制 remoteSessionId',
                            )
                          }
                        >
                          <UiIcon icon="lucide:copy" size={11} /> 复制
                        </button>
                      )}
                    </div>
                    <div className="ga-kv">
                      <span className="net-kicker">museId</span>
                      <code>{member.museId || '未返回'}</code>
                      {member.museId && (
                        <button
                          type="button"
                          className="tiny-btn"
                          onClick={() =>
                            void copyToClipboard(member.museId ?? '', notify, '已复制 museId')
                          }
                        >
                          <UiIcon icon="lucide:copy" size={11} /> 复制
                        </button>
                      )}
                    </div>
                    <div className="ga-session-actions">
                      <button
                        type="button"
                        className="tiny-btn"
                        onClick={() =>
                          setConfirmReset({
                            scope: 'member',
                            accountId: member.accountId,
                            name: member.accountName,
                          })
                        }
                      >
                        <UiIcon icon="lucide:rotate-ccw" size={11} /> 重置会话
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </section>

      <section className="ga-section">
        <div className="ga-section-head">
          <span className="net-kicker">ADD MEMBERS · 添加同驱动成员（{drafts.length}/12）</span>
        </div>
        {candidates.length === 0 ? (
          <small className="ga-muted">该驱动下已无更多可添加账号。</small>
        ) : (
          <div className="ga-add-grid">
            {candidates.map((account) => (
              <button
                type="button"
                key={account.accountId}
                className="grp-pick ga-add-item"
                disabled={drafts.length >= 12}
                title={drafts.length >= 12 ? '已达到 12 名成员上限' : `添加 ${account.name} 到群聊`}
                onClick={() => addAccount(account)}
              >
                <UiIcon icon="lucide:plus" size={11} />
                <span className="grp-pick-name">{account.name}</span>
                <small>
                  {account.tags[0] ?? '未分组'} ·{' '}
                  {account.connection === 'online' ? '在线' : connection[account.connection]}
                </small>
              </button>
            ))}
          </div>
        )}
      </section>

      {error && (
        <div className="grp-form-error" role="alert">
          <UiIcon icon="lucide:alert-triangle" size={13} /> {error}
        </div>
      )}

      <div className="ga-foot">
        {group.activeRunId && (
          <small className="ga-warn">
            <UiIcon icon="lucide:loader-2" size={11} className="spin" />{' '}
            协作运行中：保存成员变更会先中止当前运行。
          </small>
        )}
        <div className="ga-foot-row">
          <button
            type="button"
            className="tiny-btn"
            disabled={!dirty || saveMutation.isPending}
            onClick={() => {
              setError('')
              setDrafts(membersToDraft(group))
            }}
          >
            <UiIcon icon="lucide:undo-2" size={12} /> 撤销更改
          </button>
          <button
            type="button"
            className="tiny-btn primary-mini"
            disabled={!dirty || saveMutation.isPending || drafts.length < 2}
            onClick={requestSave}
          >
            <UiIcon icon="lucide:save" size={12} /> {saveMutation.isPending ? '保存中…' : '保存成员变更'}
          </button>
        </div>
        {group.driver === 'protocol' && (
          <div className="ga-foot-reset">
            <span className="net-kicker">PROTOCOL SESSIONS</span>
            <button
              type="button"
              className="tiny-btn danger-mini"
              onClick={() => setConfirmReset({ scope: 'all' })}
            >
              <UiIcon icon="lucide:rotate-ccw" size={12} /> 重置全群会话
            </button>
          </div>
        )}
      </div>

      {confirmSave && (
        <ConfirmDialog
          title="保存成员变更并中止运行？"
          message="当前有协作正在运行中。保存成员变更会先中止本次运行，再应用新的成员配置。"
          confirmLabel="中止并保存"
          danger
          busy={saveMutation.isPending}
          onConfirm={() => saveMutation.mutate(draftToMembersInput(drafts))}
          onCancel={() => setConfirmSave(false)}
        />
      )}
      {confirmReset && (
        <ConfirmDialog
          title={confirmReset.scope === 'all' ? '重置全群会话' : '重置成员会话'}
          message={
            confirmReset.scope === 'all'
              ? '将清空本群所有 Protocol 成员的会话绑定，下次发言会重新建立会话。'
              : `将清空 ${confirmReset.name ?? '该成员'} 在本群中的 Protocol 会话绑定，下次发言会重新建立会话。`
          }
          confirmLabel="重置会话"
          danger
          busy={resetting}
          onConfirm={() => void resetSessions()}
          onCancel={() => setConfirmReset(null)}
        />
      )}
    </div>
  )
}

/* ---------------------------------------------------------------------------- *
 * Tab 2 — Settings (独立保存域：绝不附带 members，运行中也可安全保存)
 * ---------------------------------------------------------------------------- */

function SettingsTab({
  group,
  notify,
  onDirtyChange,
  onDeleted,
  onBeginDelete,
}: {
  group: PhaseIGroup
  notify: (message: string) => void
  onDirtyChange: (dirty: boolean) => void
  onDeleted: () => void
  onBeginDelete: (id: string) => void
}) {
  const [values, setValues] = useState<GroupFormValues>(() => settingsFromGroup(group))
  const [error, setError] = useState('')
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [confirmClear, setConfirmClear] = useState(false)
  const [resetSessions, setResetSessions] = useState(false)
  const [confirmArchive, setConfirmArchive] = useState(false)
  const [clearing, setClearing] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const dirty = settingsDirty(group, values)
  const archived = Boolean(group.archivedAt)
  const running = Boolean(group.activeRunId)

  useEffect(() => {
    onDirtyChange(dirty)
  }, [dirty, onDirtyChange])

  const saveMutation = useMutation({
    mutationFn: (patch: Parameters<typeof updateGroup>[1]) => updateGroup(group.id, patch),
    onSuccess: async (updated) => {
      client.setQueryData(groupKeys.one(group.id), updated)
      setValues(settingsFromGroup(updated))
      setError('')
      await client.invalidateQueries({ queryKey: groupKeys.all })
      notify('群设置已保存')
    },
    onError: (err) => setError(err instanceof Error ? err.message : '保存设置失败'),
  })

  const save = () => {
    const message = validateGroupForm(values)
    if (message) {
      setError(message)
      return
    }
    const patch = buildSettingsPatch(group, values)
    if (!Object.keys(patch).length) return
    setError('')
    saveMutation.mutate(patch)
  }

  const archiveMutation = useMutation({
    mutationFn: (archivedNext: boolean) => updateGroup(group.id, { archived: archivedNext }),
    onSuccess: async (updated) => {
      client.setQueryData(groupKeys.one(group.id), updated)
      setConfirmArchive(false)
      await client.invalidateQueries({ queryKey: groupKeys.all })
      notify(updated.archivedAt ? '群聊已归档（只读）' : '群聊已恢复')
    },
    onError: () => setConfirmArchive(false),
  })

  const clearMessages = async () => {
    if (clearing) return
    setClearing(true)
    try {
      await clearGroupMessages(group.id, group.driver === 'protocol' && resetSessions)
      setConfirmClear(false)
      setResetSessions(false)
      await Promise.all([
        client.invalidateQueries({ queryKey: groupKeys.messages(group.id) }),
        client.invalidateQueries({ queryKey: groupKeys.one(group.id) }),
        client.invalidateQueries({ queryKey: groupKeys.all }),
      ])
      notify('已清空群聊消息记录')
    } catch (err) {
      notify(err instanceof Error ? err.message : '清空消息失败')
    } finally {
      setClearing(false)
    }
  }

  const removeGroup = async () => {
    if (deleting) return
    setDeleting(true)
    onBeginDelete(group.id)
    try {
      await deleteGroup(group.id)
      void client.cancelQueries({ queryKey: groupKeys.one(group.id) })
      void client.cancelQueries({ queryKey: groupKeys.messages(group.id) })
      void client.cancelQueries({ queryKey: groupKeys.peers(group.id) })
      client.setQueryData<PhaseIGroup[]>(groupKeys.all, (prev) =>
        Array.isArray(prev) ? prev.filter((item) => item.id !== group.id) : prev,
      )
      setConfirmDelete(false)
      onDeleted()
      queueMicrotask(() => {
        client.removeQueries({ queryKey: groupKeys.one(group.id), type: 'inactive' })
        client.removeQueries({ queryKey: groupKeys.messages(group.id), type: 'inactive' })
        client.removeQueries({ queryKey: groupKeys.peers(group.id), type: 'inactive' })
      })
      void client.invalidateQueries({ queryKey: groupKeys.all })
      notify('群聊已删除')
    } catch (err) {
      notify(err instanceof Error ? err.message : '删除群聊失败')
      setDeleting(false)
      onBeginDelete('')
    }
  }

  return (
    <div className="ga-tab-body ga-settings">
      <section className="ga-section">
        <div className="ga-section-head">
          <span className="net-kicker">GROUP PROFILE · 基础设置与群规</span>
          {running && (
            <span className="net-chip">
              <i className="grp-dot" /> 运行中可安全保存
            </span>
          )}
        </div>
        <GroupFormFields
          idPrefix={`edit-group-${group.id}`}
          values={values}
          onChange={(patch) => {
            setValues((prev) => ({ ...prev, ...patch }))
            setError('')
          }}
          variant="edit"
        />
        {error && (
          <div className="grp-form-error" role="alert">
            <UiIcon icon="lucide:alert-triangle" size={13} /> {error}
          </div>
        )}
        <div className="ga-foot-row">
          <button
            type="button"
            className="tiny-btn"
            disabled={!dirty || saveMutation.isPending}
            onClick={() => {
              setError('')
              setValues(settingsFromGroup(group))
            }}
          >
            <UiIcon icon="lucide:undo-2" size={12} /> 撤销更改
          </button>
          <button
            type="button"
            className="tiny-btn primary-mini"
            disabled={!dirty || saveMutation.isPending}
            onClick={save}
          >
            <UiIcon icon="lucide:save" size={12} /> {saveMutation.isPending ? '保存中…' : '保存设置'}
          </button>
        </div>
        <small className="ga-muted">
          设置保存仅更新群资料、群规与协同参数，绝不会改动成员列表
          {archived ? '；当前群聊已归档。' : '。'}
        </small>
      </section>

      <section className="ga-section ga-danger">
        <div className="ga-section-head">
          <span className="net-kicker">DANGER ZONE · 危险区</span>
        </div>
        <div className="ga-danger-row">
          <div className="min-w-0">
            <strong>{archived ? '恢复群聊' : '归档群聊'}</strong>
            <small>
              {archived
                ? '恢复后群聊回到活跃列表，可继续发送消息与协作。'
                : '归档后群聊变为只读，数据保留但不计入活跃统计。'}
            </small>
          </div>
          <button
            type="button"
            className="tiny-btn"
            disabled={running || archiveMutation.isPending}
            title={running ? '协作运行中不可归档或恢复' : undefined}
            onClick={() => setConfirmArchive(true)}
          >
            <UiIcon icon={archived ? 'lucide:archive-restore' : 'lucide:archive'} size={12} />{' '}
            {archived ? '恢复' : '归档'}
          </button>
        </div>
        <div className="ga-danger-row">
          <div className="min-w-0">
            <strong>清空消息记录</strong>
            <small>删除本群全部 {group.messageCount} 条消息（不可恢复），群成员与设置保留。</small>
          </div>
          <button
            type="button"
            className="tiny-btn danger-mini"
            disabled={running || group.messageCount === 0}
            title={running ? '协作运行中不可清空消息' : undefined}
            onClick={() => setConfirmClear(true)}
          >
            <UiIcon icon="lucide:eraser" size={12} /> 清空
          </button>
        </div>
        <div className="ga-danger-row">
          <div className="min-w-0">
            <strong>删除群聊</strong>
            <small>永久删除群聊及其全部消息记录，不可恢复。</small>
          </div>
          <button
            type="button"
            className="tiny-btn danger-mini"
            disabled={running}
            title={running ? '协作运行中不可删除群聊' : undefined}
            onClick={() => setConfirmDelete(true)}
          >
            <UiIcon icon="lucide:trash-2" size={12} /> 删除
          </button>
        </div>
      </section>

      {confirmArchive && (
        <ConfirmDialog
          title={archived ? '恢复群聊？' : '归档群聊？'}
          message={
            archived
              ? `将恢复「${group.name}」，恢复后可继续发送消息与协作。`
              : `将归档「${group.name}」，归档后变为只读并移出活跃统计。`
          }
          confirmLabel={archived ? '恢复群聊' : '归档群聊'}
          busy={archiveMutation.isPending}
          onConfirm={() => archiveMutation.mutate(!archived)}
          onCancel={() => setConfirmArchive(false)}
        />
      )}
      {confirmClear && (
        <ConfirmDialog
          title="清空消息记录"
          message={`将删除「${group.name}」的全部 ${group.messageCount} 条消息记录，此操作不可恢复。`}
          confirmLabel="确认清空"
          danger
          busy={clearing}
          onConfirm={() => void clearMessages()}
          onCancel={() => {
            setConfirmClear(false)
            setResetSessions(false)
          }}
        >
          {group.driver === 'protocol' && (
            <label className="confirm-check">
              <input
                type="checkbox"
                checked={resetSessions}
                onChange={(event) => setResetSessions(event.target.checked)}
              />
              <span>同时重置 Protocol 会话</span>
            </label>
          )}
        </ConfirmDialog>
      )}
      {confirmDelete && (
        <ConfirmDialog
          title="删除群聊"
          message={
            <>
              将永久删除群聊「<strong>{group.name}</strong>」及其全部{' '}
              <strong>{group.messageCount}</strong> 条消息记录（{group.members.length}{' '}
              位成员），此操作不可恢复。
            </>
          }
          confirmLabel="确认删除"
          danger
          busy={deleting}
          onConfirm={() => void removeGroup()}
          onCancel={() => setConfirmDelete(false)}
        />
      )}
    </div>
  )
}

/* ---------------------------------------------------------------------------- *
 * Tab 3 — Network (Protocol only, lazily loaded when the tab opens)
 * ---------------------------------------------------------------------------- */

function NetworkTab({ group, notify }: { group: PhaseIGroup; notify: (message: string) => void }) {
  const { openNetwork, settings } = useFleet()
  const [meshResult, setMeshResult] = useState<PeerAutoMeshResponse | null>(null)
  const matrixQuery = useQuery<GroupPeersMatrix>({
    queryKey: groupKeys.peers(group.id),
    queryFn: () => getGroupPeersMatrix(group.id),
    staleTime: 4000,
    retry: false,
  })
  const meshMutation = useMutation({
    mutationFn: () => autoMeshGroupPeers(group.id),
    onSuccess: async (result) => {
      setMeshResult(result)
      await Promise.all([
        client.invalidateQueries({ queryKey: groupKeys.peers(group.id) }),
        client.invalidateQueries({ queryKey: ['peers-overview'] }),
      ])
      notify(
        result.failed
          ? `群内 Auto-Mesh 完成：${result.connected} 对已连通，${result.pending} 对待确认，${result.failed} 对失败`
          : `群内 Auto-Mesh 完成：${result.connected}/${result.totalPairs} 对已连通`,
      )
    },
    onError: (err) => notify(err instanceof Error ? err.message : '群内 Auto-Mesh 失败'),
  })
  const matrix = matrixQuery.data
  const memberIds = sortedMembers(group).map((member) => member.accountId)
  const onlineCount = matrix
    ? matrix.members.filter((member) => member.connection === 'online').length
    : group.members.length
  const canAutoMesh = group.members.length >= 2 && onlineCount >= 2

  return (
    <div className="ga-tab-body ga-network">
      <div className="ga-note">
        <UiIcon icon="lucide:info" size={14} />
        <div className="min-w-0">
          <strong>原生互联非群聊前置条件</strong>
          <small>
            群聊协作不依赖 Muse Network
            互联，未互联也可以正常拉群协作。互联仅用于成员之间直接互发消息，便于可选地建立成员间原生连接。
          </small>
        </div>
      </div>

      <div className="ga-note-actions">
        <button
          type="button"
          className="tiny-btn primary-mini"
          disabled={meshMutation.isPending || !canAutoMesh}
          title={!canAutoMesh ? '群内在线 Protocol 账号不足 2 个，无法一键互联' : undefined}
          onClick={() => meshMutation.mutate()}
        >
          <UiIcon icon="lucide:zap" size={12} />{' '}
          {meshMutation.isPending
            ? '正在编排互联…'
            : `一键群内 Auto-Mesh (${matrix ? `${onlineCount}/${group.members.length} 在线` : group.members.length})`}
        </button>
        <button
          type="button"
          className="tiny-btn"
          onClick={() => openNetwork({ meshAccountIds: memberIds })}
        >
          <UiIcon icon="lucide:external-link" size={12} /> 在互联页打开
        </button>
      </div>

      {meshMutation.isPending && (
        <div className="net-busy">
          <UiIcon icon="lucide:loader-2" size={13} className="spin" />
          正在读取群内成员的 Muse Network 状态并逐对建立互联，请稍候…
        </div>
      )}

      {matrixQuery.isLoading ? (
        <div className="net-empty">
          <UiIcon icon="lucide:loader-2" size={14} className="spin" /> 正在读取群内互联矩阵…
        </div>
      ) : matrixQuery.isError ? (
        <div className="net-error" role="alert">
          <UiIcon icon="lucide:alert-triangle" size={14} />
          <div className="min-w-0">
            <strong>读取群内互联矩阵失败</strong>
            <p>{matrixQuery.error instanceof Error ? matrixQuery.error.message : '无法连接本机服务'}</p>
          </div>
          <button type="button" className="tiny-btn" onClick={() => void matrixQuery.refetch()}>
            <UiIcon icon="lucide:refresh-cw" size={12} /> 重试
          </button>
        </div>
      ) : matrix ? (
        <>
          <div className="ga-matrix-summary">
            <span className="net-badge ok">
              {matrix.connectedPairs} / {matrix.totalPairs} 对已互联
            </span>
            <span className="net-chip">
              <UiIcon icon="lucide:refresh-cw" size={10} /> 同步{' '}
              {clock(matrix.syncedAt, settings?.timezone)}
            </span>
            <button
              type="button"
              className="tiny-btn"
              disabled={matrixQuery.isFetching}
              onClick={() => void matrixQuery.refetch()}
            >
              <UiIcon icon="lucide:refresh-cw" size={11} /> 刷新
            </button>
          </div>

          <section className="ga-section">
            <div className="ga-section-head">
              <span className="net-kicker">MEMBERS · 成员 museId 与在线态</span>
            </div>
            <div className="ga-ms-list">
              {matrix.members.map((member) => (
                <div className="ga-ms-row" key={member.accountId}>
                  <span
                    className={
                      'net-status-dot ' + (member.connection === 'online' ? 'online' : 'offline')
                    }
                  />
                  <div className="ga-ms-main">
                    <strong>{member.accountName}</strong>
                    <code className="net-link">{member.museId ?? 'muse_id 未知'}</code>
                  </div>
                  <div className="ga-ms-meta">
                    <span className="net-chip">
                      {member.connection === 'online' ? '在线' : connection[member.connection]}
                    </span>
                    <span className="net-chip">
                      {member.supported ? member.availability : 'unsupported'}
                    </span>
                    <span className="net-chip">peers {member.peerCount}</span>
                    {member.pendingCount > 0 && (
                      <span className="net-chip">待确认 {member.pendingCount}</span>
                    )}
                    {member.error && <span className="net-chip danger">{member.error}</span>}
                  </div>
                </div>
              ))}
            </div>
          </section>

          <section className="ga-section">
            <div className="ga-section-head">
              <span className="net-kicker">PEER MATRIX · 两两连接矩阵</span>
            </div>
            {matrix.edges.length === 0 ? (
              <div className="ga-edge-grid">
                {matrixPairs(matrix).map((cell) => (
                  <div className={'ga-edge-cell ' + EDGE_STATUS_META[cell.status].tone} key={cell.key}>
                    <span>
                      {cell.accountAName} ↔ {cell.accountBName}
                    </span>
                    <em>{EDGE_STATUS_META[cell.status].label}</em>
                  </div>
                ))}
                {matrix.members.length < 2 && <small className="ga-muted">群内成员不足 2 人。</small>}
              </div>
            ) : (
              <div className="ga-edge-list">
                {matrix.edges.map((edge) => {
                  const meta = edgeStatusMeta(edge.status)
                  return (
                    <div className={'ga-edge ' + meta.tone} key={edgeKey(edge)}>
                      <div className="ga-edge-top">
                        <strong>
                          {edge.accountAName} <span className="ga-edge-arrow">↔</span>{' '}
                          {edge.accountBName}
                        </strong>
                        <span className={'net-badge ' + meta.tone}>{meta.label}</span>
                      </div>
                      <div className="ga-edge-ids">
                        <code>{edge.museAId ?? 'muse_id 未知'}</code>
                        <span>↔</span>
                        <code>{edge.museBId ?? 'muse_id 未知'}</code>
                      </div>
                      {edge.detail && <small className="ga-edge-detail">{edge.detail}</small>}
                    </div>
                  )
                })}
              </div>
            )}
          </section>
        </>
      ) : null}

      {meshResult && <AutoMeshResult result={meshResult} notify={notify} />}
    </div>
  )
}

function edgeStatusMeta(status: GroupPeerEdgeStatus) {
  return EDGE_STATUS_META[status] ?? EDGE_STATUS_META.error
}
