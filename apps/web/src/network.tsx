import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import type {
  Account,
  DriverKind,
  GroupMessage,
  GroupMode,
  MuseGroup,
  PeerAccountOverview,
  PeerAutoMeshPairResult,
  PeerAutoMeshResponse,
  PeerInvite,
} from '@muse/shared'
import {
  abortGroupRun,
  autoMeshPeers,
  createGroup,
  deleteGroup,
  groupExportUrl,
  listGroupMessages,
  listGroups,
  protocolAcceptPeerInbox,
  protocolAcceptPeerInvite,
  protocolConfirmPeerRequest,
  protocolCreatePeerInvite,
  protocolDeclinePeerInbox,
  protocolDisconnectPeer,
  protocolPeersOverview,
  sendGroupMessage,
} from './api'
import {
  AttachmentStrip,
  client,
  clock,
  connection,
  formatBytes,
  Overlay,
  UiIcon,
  useAttachments,
  useFleet,
} from './common'
import { MarkdownView } from './markdown'

const DRIVER_META: Record<DriverKind, { label: string; short: string }> = {
  mock: { label: '模拟 Mock', short: 'MOCK' },
  protocol: { label: '直连 Protocol', short: 'PROTO' },
  connector: { label: '连接器 Connector', short: 'CONN' },
}

const ROLE_PRESETS: Array<{ name: string; icon: string; roles: string[] }> = [
  { name: '调研攻坚组', icon: 'lucide:search', roles: ['调研专家', '数据分析', '红队评审'] },
  {
    name: '产品交付组',
    icon: 'lucide:layers',
    roles: ['产品经理', '设计师', '全栈开发', '质量审查'],
  },
  { name: '内容创作组', icon: 'lucide:file-text', roles: ['调研编辑', '主笔文案', '红队评审'] },
  {
    name: '工程评审组',
    icon: 'lucide:code-2',
    roles: ['架构师', '后端开发', '前端开发', '测试红队'],
  },
]

const ROLE_OPTIONS = [
  '调研专家',
  '数据分析',
  '产品经理',
  '设计师',
  '主笔文案',
  '编辑评审',
  '全栈开发',
  '架构师',
  '后端开发',
  '前端开发',
  '测试红队',
  '红队评审',
  '质量审查',
  '协作者',
]

const PAIR_STATUS_META: Record<
  PeerAutoMeshPairResult['status'],
  { label: string; tone: 'ok' | 'warn' | 'danger' }
> = {
  already_connected: { label: '已互联', tone: 'ok' },
  connected: { label: '已连通', tone: 'ok' },
  pending_confirmation: { label: '待确认', tone: 'warn' },
  pending_accept: { label: '待接受', tone: 'warn' },
  failed: { label: '失败', tone: 'danger' },
}

async function copyToClipboard(text: string, notify: (message: string) => void, success: string) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      notify(success)
      return
    }
  } catch {
    // Fall through to legacy copy path.
  }
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    const ok = document.execCommand('copy')
    area.remove()
    notify(ok ? success : '复制失败，请手动复制')
  } catch {
    notify('复制失败，请手动复制')
  }
}

export function Network() {
  const [view, setView] = useState<'groups' | 'peers'>('groups')
  return (
    <div className="net-page">
      <div className="tools net-tools">
        <div>
          <h1>
            群聊互联 <small>PHASE H // SQUAD &amp; NETWORK</small>
          </h1>
          <small>多 Muse 拉群协作室 · 原生 Muse Network 互联与舰队一键 Auto-Mesh</small>
        </div>
        <div className="net-tabs" role="tablist" aria-label="群聊互联视图">
          <button
            type="button"
            role="tab"
            aria-selected={view === 'groups'}
            className={view === 'groups' ? 'active' : ''}
            onClick={() => setView('groups')}
          >
            <UiIcon icon="lucide:users" size={13} /> 拉群干活
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === 'peers'}
            className={view === 'peers' ? 'active' : ''}
            onClick={() => setView('peers')}
          >
            <UiIcon icon="lucide:network" size={13} /> Muse Network 原生互联
          </button>
        </div>
      </div>
      {view === 'groups' ? <GroupWorkspace /> : <PeerNetwork />}
    </div>
  )
}

/* ---------------------------------------------------------------------------- *
 * 拉群干活 — Multi-Muse squad rooms
 * ---------------------------------------------------------------------------- */

function GroupWorkspace() {
  const { accounts, settings, notify } = useFleet()
  const [selectedId, setSelectedId] = useState('')
  const [showNew, setShowNew] = useState(false)
  const { data: groups = [], isLoading } = useQuery<MuseGroup[]>({
    queryKey: ['groups'],
    queryFn: listGroups,
    refetchInterval: (query) =>
      query.state.data?.some((group) => group.activeRunId) ? 2000 : false,
  })
  const activeGroup = groups.find((group) => group.id === selectedId) ?? groups[0]

  return (
    <div className="grp-layout">
      <aside className="grp-side">
        <div className="grp-side-head">
          <div>
            <span className="net-kicker">SQUAD ROOMS</span>
            <strong>拉群干活 · {groups.length}</strong>
          </div>
          <button type="button" className="tiny-btn primary-mini" onClick={() => setShowNew(true)}>
            <UiIcon icon="lucide:plus" size={12} /> 新建群聊
          </button>
        </div>
        {isLoading ? (
          <div className="grp-side-empty">正在读取群聊…</div>
        ) : groups.length === 0 ? (
          <div className="grp-side-empty">
            还没有群聊。点击「新建群聊」把 2–12 位同驱动 Muse 拉进协作室。
          </div>
        ) : (
          <div className="grp-list" role="listbox" aria-label="群聊列表">
            {groups.map((group) => {
              const active = activeGroup?.id === group.id
              const thinking = group.members.filter((member) => member.status === 'thinking').length
              return (
                <button
                  key={group.id}
                  type="button"
                  role="option"
                  aria-selected={active}
                  className={
                    'grp-item' + (active ? ' selected' : '') + (group.activeRunId ? ' running' : '')
                  }
                  onClick={() => setSelectedId(group.id)}
                >
                  <div className="grp-item-top">
                    <strong>{group.name}</strong>
                    <span className="net-chip">{DRIVER_META[group.driver]?.short ?? group.driver}</span>
                  </div>
                  <div className="grp-item-meta">
                    <span>{group.members.length} 位成员</span>
                    <span>{group.mode === 'relay' ? `接力 · ${group.maxRounds} 轮` : '并发广播'}</span>
                    <span>{group.messageCount} 条消息</span>
                  </div>
                  {group.activeRunId ? (
                    <div className="grp-item-run">
                      <UiIcon icon="lucide:loader-2" size={11} className="spin" /> 协作中
                      {thinking ? ` · ${thinking} 人思考` : ''}
                    </div>
                  ) : group.lastMessageAt ? (
                    <small className="grp-item-time">
                      {clock(group.lastMessageAt, settings?.timezone)}
                    </small>
                  ) : null}
                </button>
              )
            })}
          </div>
        )}
      </aside>

      {activeGroup ? (
        <GroupRoom
          key={activeGroup.id}
          group={activeGroup}
          notify={notify}
          onDeleted={() => setSelectedId('')}
        />
      ) : (
        <section className="net-card grp-room grp-room-empty">
          <div className="grp-empty-hero">
            <UiIcon icon="lucide:users" size={30} />
            <h2>多 Muse 协作室</h2>
            <p>
              把同一驱动下的多个 Muse 拉进同一个群聊：并发广播同时开工，或按角色顺序接力圆桌多轮打磨；支持
              @单人、@所有人、附件与 Markdown 导出。
            </p>
            <button type="button" className="primary" onClick={() => setShowNew(true)}>
              <UiIcon icon="lucide:plus" size={14} /> 新建群聊
            </button>
          </div>
        </section>
      )}

      {showNew && (
        <NewGroupModal
          accounts={accounts}
          notify={notify}
          close={() => setShowNew(false)}
          onCreated={(group) => {
            setSelectedId(group.id)
            setShowNew(false)
          }}
        />
      )}
    </div>
  )
}

function GroupRoom({
  group,
  notify,
  onDeleted,
}: {
  group: MuseGroup
  notify: (message: string) => void
  onDeleted: () => void
}) {
  const { settings } = useFleet()
  const [text, setText] = useState('')
  const [mentions, setMentions] = useState<string[]>([])
  const [mode, setMode] = useState<GroupMode>(group.mode)
  const [rounds, setRounds] = useState(Math.min(3, Math.max(1, group.maxRounds)))
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [sending, setSending] = useState(false)
  const [action, setAction] = useState<'' | 'abort' | 'delete'>('')
  const { attachments, uploading, addFiles, removeAttachment, clearAttachments } =
    useAttachments(notify)
  const fileRef = useRef<HTMLInputElement>(null)
  const streamRef = useRef<HTMLDivElement>(null)

  const { data: messages = [], isLoading } = useQuery<GroupMessage[]>({
    queryKey: ['group-messages', group.id],
    queryFn: () => listGroupMessages(group.id),
    refetchInterval: group.activeRunId ? 2500 : false,
    staleTime: 1500,
  })

  useEffect(() => {
    const el = streamRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [messages.length, group.activeRunId])

  const toggleMention = (accountId: string) => {
    setMentions((prev) =>
      prev.includes(accountId) ? prev.filter((item) => item !== accountId) : [...prev, accountId],
    )
  }

  const send = async () => {
    const content = text.trim()
    if (!content && !attachments.length) {
      notify('请输入群聊消息或添加附件')
      return
    }
    if (sending || uploading) return
    setSending(true)
    try {
      await sendGroupMessage(group.id, {
        content,
        ...(mentions.length ? { mentions } : {}),
        mode,
        ...(mode === 'relay' ? { rounds } : {}),
        ...(attachments.length ? { attachmentIds: attachments.map((item) => item.id) } : {}),
      })
      setText('')
      setMentions([])
      clearAttachments()
      await Promise.all([
        client.invalidateQueries({ queryKey: ['groups'] }),
        client.invalidateQueries({ queryKey: ['group-messages', group.id] }),
      ])
    } catch (error) {
      notify(error instanceof Error ? error.message : '发送失败')
    } finally {
      setSending(false)
    }
  }

  const abort = async () => {
    setAction('abort')
    try {
      const result = await abortGroupRun(group.id)
      notify(result.aborted ? '已停止本次协作' : '当前没有运行中的协作')
      await Promise.all([
        client.invalidateQueries({ queryKey: ['groups'] }),
        client.invalidateQueries({ queryKey: ['group-messages', group.id] }),
      ])
    } catch (error) {
      notify(error instanceof Error ? error.message : '停止协作失败')
    } finally {
      setAction('')
    }
  }

  const removeGroup = async () => {
    if (!confirmDelete) {
      setConfirmDelete(true)
      return
    }
    setAction('delete')
    try {
      await deleteGroup(group.id)
      notify('群聊已删除')
      await client.invalidateQueries({ queryKey: ['groups'] })
      onDeleted()
    } catch (error) {
      notify(error instanceof Error ? error.message : '删除群聊失败')
    } finally {
      setAction('')
    }
  }

  const exportMarkdown = async () => {
    try {
      const res = await fetch(groupExportUrl(group.id))
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as { error?: string } | null
        throw new Error(data?.error ?? '导出失败')
      }
      const blob = await res.blob()
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      const safeName = group.name.replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 40) || group.id.slice(0, 8)
      link.download = `Muse-Group-${safeName}.md`
      document.body.appendChild(link)
      link.click()
      link.remove()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      notify('已导出群聊 Markdown')
    } catch (error) {
      notify(error instanceof Error ? error.message : '导出失败')
    }
  }

  return (
    <section className="net-card grp-room">
      <div className="grp-room-head">
        <div className="grp-room-title">
          <div>
            <h2>{group.name}</h2>
            <span className="net-chip">{DRIVER_META[group.driver]?.label ?? group.driver}</span>
            <span className="net-chip">
              {group.mode === 'relay' ? `接力圆桌 · ${group.maxRounds} 轮` : '并发广播'}
            </span>
            {group.activeRunId && (
              <span className="net-chip live">
                <i className="grp-dot" /> 协作运行中
              </span>
            )}
          </div>
          {group.description && <small className="grp-desc">{group.description}</small>}
        </div>
        <div className="grp-room-actions">
          {group.activeRunId && (
            <button
              type="button"
              className="tiny-btn danger-mini"
              disabled={action === 'abort'}
              onClick={abort}
            >
              <UiIcon icon="lucide:square" size={11} /> {action === 'abort' ? '停止中…' : '停止协作'}
            </button>
          )}
          <button type="button" className="tiny-btn" onClick={exportMarkdown}>
            <UiIcon icon="lucide:download" size={12} /> 导出 .md
          </button>
          <button
            type="button"
            className={'tiny-btn' + (confirmDelete ? ' danger-mini' : '')}
            disabled={action === 'delete'}
            onClick={removeGroup}
          >
            <UiIcon icon="lucide:trash-2" size={12} />{' '}
            {action === 'delete' ? '删除中…' : confirmDelete ? '确认删除' : '删除群'}
          </button>
        </div>
      </div>

      <div className="grp-member-bar">
        <span className="net-kicker">@提及</span>
        <div className="grp-members">
          {group.members.map((member) => {
            const mentioned = mentions.includes(member.accountId)
            const status = member.status ?? 'idle'
            return (
              <button
                key={member.accountId}
                type="button"
                className={'grp-member status-' + status + (mentioned ? ' mentioned' : '')}
                aria-pressed={mentioned}
                title={`${member.role} · ${status === 'thinking' ? '思考中' : status === 'done' ? '已响应' : status === 'error' ? '异常' : '待命'} · 点击 @提及`}
                onClick={() => toggleMention(member.accountId)}
              >
                <span className="grp-dot" />
                <span>{member.accountName}</span>
                <span className="grp-member-role">{member.role}</span>
                {status === 'thinking' && (
                  <UiIcon icon="lucide:loader-2" size={11} className="spin" />
                )}
              </button>
            )
          })}
          <button
            type="button"
            className={'grp-member grp-all' + (mentions.length === 0 ? ' mentioned' : '')}
            aria-pressed={mentions.length === 0}
            title="不指定单人即 @所有人"
            onClick={() => setMentions([])}
          >
            <UiIcon icon="lucide:users" size={12} /> @所有人
          </button>
        </div>
      </div>

      <div className="grp-stream" ref={streamRef}>
        {isLoading ? (
          <div className="grp-stream-empty">
            <UiIcon icon="lucide:loader-2" size={14} className="spin" /> 正在读取群聊消息…
          </div>
        ) : messages.length === 0 ? (
          <div className="grp-stream-empty">
            <strong>{group.name}</strong>
            <br />
            还没有消息。发出第一条任务，让 {group.members.length} 位 Muse 开始协作。
          </div>
        ) : (
          messages.map((message) => {
            if (message.senderType === 'system') {
              return (
                <div key={message.id} className="grp-sys">
                  <UiIcon icon="lucide:cpu" size={12} />
                  <span>{message.content}</span>
                  <small>{clock(message.createdAt, settings?.timezone)}</small>
                </div>
              )
            }
            const mentionNames = (message.mentions ?? []).map(
              (id) => group.members.find((member) => member.accountId === id)?.accountName ?? id,
            )
            return (
              <div
                key={message.id}
                className={
                  'grp-msg ' +
                  message.senderType +
                  (message.status === 'failed' ? ' failed' : '')
                }
              >
                <div className="grp-msg-avatar" aria-hidden="true">
                  {message.senderName.slice(0, 1)}
                </div>
                <div className="grp-msg-main">
                  <div className="grp-msg-meta">
                    <strong>{message.senderName}</strong>
                    {message.senderRole && <span className="net-chip">{message.senderRole}</span>}
                    {message.round > 0 && <span className="net-chip">第 {message.round} 轮</span>}
                    {message.status === 'failed' && <span className="net-chip danger">失败</span>}
                    <span>{clock(message.createdAt, settings?.timezone)}</span>
                    {message.latencyMs !== null && message.latencyMs !== undefined && (
                      <span>{(message.latencyMs / 1000).toFixed(1)}s</span>
                    )}
                  </div>
                  {message.senderType === 'user' && mentionNames.length > 0 && (
                    <div className="grp-msg-mentions">
                      {mentionNames.map((name, index) => (
                        <span key={name + index} className="net-chip">
                          @{name}
                        </span>
                      ))}
                    </div>
                  )}
                  <div className="grp-msg-body">
                    <MarkdownView content={message.content} />
                  </div>
                  {message.attachments?.length ? (
                    <div className="grp-msg-files">
                      {message.attachments.map((item) => (
                        <a
                          key={item.id}
                          className="grp-file"
                          href={'/api/uploads/' + encodeURIComponent(item.id) + '/content'}
                          target="_blank"
                          rel="noreferrer"
                        >
                          <UiIcon
                            icon={item.kind === 'image' ? 'lucide:image' : 'lucide:file-text'}
                            size={12}
                          />
                          <span>{item.filename}</span>
                          <small>{formatBytes(item.size)}</small>
                        </a>
                      ))}
                    </div>
                  ) : null}
                </div>
              </div>
            )
          })
        )}
      </div>

      <div className="grp-composer">
        {group.activeRunId && (
          <div className="grp-run-banner">
            <UiIcon icon="lucide:loader-2" size={13} className="spin" />
            <span>协作运行中，成员正在并行或接力产出；可等待完成，或点击「停止协作」中止。</span>
          </div>
        )}
        <AttachmentStrip attachments={attachments} onRemove={removeAttachment} />
        <textarea
          rows={3}
          value={text}
          placeholder="向群里的 Muse 发消息，Ctrl/⌘ + Enter 发送…"
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
              event.preventDefault()
              void send()
            }
          }}
        />
        <div className="grp-composer-bar">
          <div className="grp-composer-left">
            <input
              ref={fileRef}
              type="file"
              multiple
              hidden
              onChange={(event) => {
                addFiles(event.target.files)
                event.target.value = ''
              }}
            />
            <button
              type="button"
              className="tiny-btn"
              disabled={uploading}
              onClick={() => fileRef.current?.click()}
            >
              <UiIcon icon="lucide:paperclip" size={12} /> {uploading ? '上传中…' : '附件'}
            </button>
            <div className="grp-seg" role="group" aria-label="协同模式">
              <button
                type="button"
                className={mode === 'broadcast' ? 'active' : ''}
                onClick={() => setMode('broadcast')}
              >
                并发广播
              </button>
              <button
                type="button"
                className={mode === 'relay' ? 'active' : ''}
                onClick={() => setMode('relay')}
              >
                接力圆桌
              </button>
            </div>
            {mode === 'relay' && (
              <div className="grp-seg" role="group" aria-label="接力轮次">
                {[1, 2, 3].map((n) => (
                  <button
                    key={n}
                    type="button"
                    className={rounds === n ? 'active' : ''}
                    onClick={() => setRounds(n)}
                  >
                    {n} 轮
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="grp-composer-right">
            <span className="grp-mention-hint">
              {mentions.length ? `仅 @ ${mentions.length} 位成员` : '@所有人'}
            </span>
            <button
              type="button"
              className="primary"
              disabled={sending || uploading || (!text.trim() && !attachments.length)}
              onClick={send}
            >
              <UiIcon icon="lucide:send" size={13} /> {sending ? '发送中…' : '发送'}
            </button>
          </div>
        </div>
      </div>
    </section>
  )
}

function NewGroupModal({
  accounts,
  notify,
  close,
  onCreated,
}: {
  accounts: Account[]
  notify: (message: string) => void
  close: () => void
  onCreated: (group: MuseGroup) => void
}) {
  const drivers = useMemo(() => [...new Set(accounts.map((account) => account.driver))], [accounts])
  const [driver, setDriver] = useState<DriverKind>(() =>
    accounts.some((account) => account.driver === 'mock')
      ? 'mock'
      : (accounts[0]?.driver ?? 'mock'),
  )
  const activeDriver = drivers.includes(driver) ? driver : (drivers[0] ?? 'mock')
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [selected, setSelected] = useState<Array<{ accountId: string; role: string }>>([])
  const [mode, setMode] = useState<GroupMode>('broadcast')
  const [maxRounds, setMaxRounds] = useState(2)
  const [error, setError] = useState('')

  const candidateAccounts = useMemo(
    () => accounts.filter((account) => account.driver === activeDriver),
    [accounts, activeDriver],
  )
  const accountById = useMemo(
    () => new Map(accounts.map((account) => [account.accountId, account])),
    [accounts],
  )

  const createMutation = useMutation({
    mutationFn: () =>
      createGroup({
        name: name.trim(),
        ...(description.trim() ? { description: description.trim() } : {}),
        mode,
        maxRounds: mode === 'relay' ? maxRounds : 1,
        members: selected.map((member) => ({
          accountId: member.accountId,
          ...(member.role.trim() ? { role: member.role.trim() } : {}),
        })),
      }),
    onSuccess: async (group) => {
      await client.invalidateQueries({ queryKey: ['groups'] })
      notify(`群聊「${group.name}」已创建`)
      onCreated(group)
    },
    onError: (err) => setError(err instanceof Error ? err.message : '创建群聊失败'),
  })

  const pickDriver = (next: DriverKind) => {
    if (next === activeDriver) return
    setDriver(next)
    setSelected([])
    setError('')
  }

  const toggleMember = (accountId: string) => {
    setError('')
    setSelected((prev) => {
      if (prev.some((member) => member.accountId === accountId)) {
        return prev.filter((member) => member.accountId !== accountId)
      }
      if (prev.length >= 12) {
        notify('群聊最多支持 12 名成员')
        return prev
      }
      return [...prev, { accountId, role: '协作者' }]
    })
  }

  const updateRole = (accountId: string, role: string) => {
    setSelected((prev) =>
      prev.map((member) => (member.accountId === accountId ? { ...member, role } : member)),
    )
  }

  const move = (index: number, delta: number) => {
    setSelected((prev) => {
      const target = index + delta
      if (target < 0 || target >= prev.length) return prev
      const next = [...prev]
      const [item] = next.splice(index, 1)
      next.splice(target, 0, item)
      return next
    })
  }

  const removeMember = (accountId: string) => {
    setSelected((prev) => prev.filter((member) => member.accountId !== accountId))
  }

  const applyPreset = (roles: string[]) => {
    setSelected((prev) =>
      prev.map((member, index) => ({ ...member, role: roles[index] ?? '协作者' })),
    )
  }

  const submit = (event?: FormEvent) => {
    event?.preventDefault()
    if (!name.trim()) {
      setError('请填写群聊名称')
      return
    }
    if (selected.length < 2) {
      setError('群聊至少需要 2 名成员')
      return
    }
    if (selected.length > 12) {
      setError('群聊最多支持 12 名成员')
      return
    }
    setError('')
    createMutation.mutate()
  }

  return (
    <Overlay
      title="新建群聊"
      subtitle="同驱动隔离 · 2–12 位 Muse · 角色模板与接力顺序"
      close={close}
      wide
    >
      <form className="grp-new-form" onSubmit={submit}>
        <div className="grp-form-grid">
          <label>
            群聊名称
            <input
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="例如：新品发布攻坚组"
              maxLength={60}
              autoFocus
            />
          </label>
          <label>
            群目标 / 简介（可选）
            <input
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              placeholder="一句话说明这个群要协同交付什么"
              maxLength={240}
            />
          </label>
        </div>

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
              {candidateAccounts.map((account) => {
                const isSelected = selected.some((member) => member.accountId === account.accountId)
                return (
                  <button
                    type="button"
                    key={account.accountId}
                    className={'grp-pick' + (isSelected ? ' selected' : '')}
                    aria-pressed={isSelected}
                    onClick={() => toggleMember(account.accountId)}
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
              {candidateAccounts.length === 0 && (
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
                  onClick={() => applyPreset(preset.roles)}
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
                  const roleOptions = ROLE_OPTIONS.includes(member.role)
                    ? ROLE_OPTIONS
                    : [member.role, ...ROLE_OPTIONS]
                  return (
                    <div className="grp-roster-row" key={member.accountId}>
                      <span className="grp-order">{String(index + 1).padStart(2, '0')}</span>
                      <div className="grp-roster-name">
                        <strong>{account?.name ?? member.accountId}</strong>
                        <small>{DRIVER_META[account?.driver ?? activeDriver]?.short}</small>
                      </div>
                      <select
                        aria-label={`${account?.name ?? member.accountId} 的角色`}
                        value={member.role}
                        onChange={(event) => updateRole(member.accountId, event.target.value)}
                      >
                        {roleOptions.map((role) => (
                          <option key={role} value={role}>
                            {role}
                          </option>
                        ))}
                      </select>
                      <div className="grp-roster-btns">
                        <button
                          type="button"
                          className="tiny-btn"
                          aria-label="上移"
                          disabled={index === 0}
                          onClick={() => move(index, -1)}
                        >
                          <UiIcon icon="lucide:chevron-up" size={12} />
                        </button>
                        <button
                          type="button"
                          className="tiny-btn"
                          aria-label="下移"
                          disabled={index === selected.length - 1}
                          onClick={() => move(index, 1)}
                        >
                          <UiIcon icon="lucide:chevron-down" size={12} />
                        </button>
                        <button
                          type="button"
                          className="tiny-btn"
                          aria-label="移除成员"
                          onClick={() => removeMember(member.accountId)}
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

        <div className="grp-form-bottom">
          <div className="grp-field">
            <span className="net-kicker">04 · 协同模式</span>
            <div className="grp-mode-row">
              <div className="grp-seg" role="group" aria-label="默认协同模式">
                <button
                  type="button"
                  className={mode === 'broadcast' ? 'active' : ''}
                  onClick={() => setMode('broadcast')}
                >
                  并发广播
                </button>
                <button
                  type="button"
                  className={mode === 'relay' ? 'active' : ''}
                  onClick={() => setMode('relay')}
                >
                  接力圆桌
                </button>
              </div>
              {mode === 'relay' && (
                <div className="grp-seg" role="group" aria-label="默认接力轮次">
                  {[1, 2, 3].map((n) => (
                    <button
                      type="button"
                      key={n}
                      className={maxRounds === n ? 'active' : ''}
                      onClick={() => setMaxRounds(n)}
                    >
                      {n} 轮
                    </button>
                  ))}
                </div>
              )}
            </div>
            <small>
              {mode === 'relay'
                ? '按成员顺序依次发言，后一位会读到前序成员的产出并继续推进。'
                : '所有目标成员同时响应，各自从自身角色视角给出结论。'}
            </small>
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
              disabled={createMutation.isPending || !name.trim() || selected.length < 2}
            >
              <UiIcon icon="lucide:users" size={13} />{' '}
              {createMutation.isPending ? '正在拉群…' : `创建群聊 (${selected.length})`}
            </button>
          </div>
        </div>
      </form>
    </Overlay>
  )
}

/* ---------------------------------------------------------------------------- *
 * Muse Network 原生互联
 * ---------------------------------------------------------------------------- */

function PeerNetwork() {
  const { accounts, notify } = useFleet()
  const protocolAccounts = useMemo(
    () => accounts.filter((account) => account.driver === 'protocol'),
    [accounts],
  )
  const [selectedId, setSelectedId] = useState('')
  const [meshSelected, setMeshSelected] = useState<string[]>([])
  const [meshResult, setMeshResult] = useState<PeerAutoMeshResponse | null>(null)
  const activeAccount =
    protocolAccounts.find((account) => account.accountId === selectedId) ?? protocolAccounts[0]
  const validMeshIds = meshSelected.filter((id) =>
    protocolAccounts.some((account) => account.accountId === id),
  )

  const meshMutation = useMutation({
    mutationFn: (ids: string[]) => autoMeshPeers(ids),
    onSuccess: async (result) => {
      setMeshResult(result)
      await client.invalidateQueries({ queryKey: ['peers-overview'] })
      notify(
        result.failed
          ? `一键互联完成：${result.connected} 对已连通，${result.pending} 对待确认，${result.failed} 对失败`
          : `一键互联完成：${result.connected}/${result.totalPairs} 对已连通`,
      )
    },
    onError: (err) => notify(err instanceof Error ? err.message : '一键互联失败'),
  })

  const toggleMesh = (accountId: string) => {
    setMeshSelected((prev) =>
      prev.includes(accountId) ? prev.filter((item) => item !== accountId) : [...prev, accountId],
    )
  }

  const selectOnline = () => {
    setMeshSelected(
      protocolAccounts
        .filter((account) => account.connection === 'online')
        .map((account) => account.accountId),
    )
  }

  return (
    <div className="net-peers">
      <section className="net-card net-mesh">
        <div className="net-card-head">
          <div className="min-w-0">
            <span className="net-kicker">FLEET AUTO-MESH</span>
            <h2>
              舰队一键互联 <small>{protocolAccounts.length} 个 Protocol 账号</small>
            </h2>
            <small>
              多选至少 2 个真实账号，自动检测已互联关系，并为尚未互联的每一对编排：生成邀请 →
              接受邀请 → 收件箱接受 → 关系代际确认。
            </small>
          </div>
          <div className="net-mesh-actions">
            <button
              type="button"
              className="tiny-btn"
              disabled={!protocolAccounts.some((account) => account.connection === 'online')}
              onClick={selectOnline}
            >
              <UiIcon icon="lucide:check" size={12} /> 全选在线
            </button>
            <button
              type="button"
              className="tiny-btn primary-mini"
              disabled={validMeshIds.length < 2 || meshMutation.isPending}
              onClick={() => meshMutation.mutate(validMeshIds)}
            >
              <UiIcon icon="lucide:zap" size={12} />{' '}
              {meshMutation.isPending ? '正在编排互联…' : `一键互联 (${validMeshIds.length})`}
            </button>
          </div>
        </div>

        {protocolAccounts.length === 0 ? (
          <div className="net-empty">
            暂无 Protocol 直连账号。请先在「舰队墙」新增并登录真实的 Protocol Muse
            账号，再到此使用 Muse Network 原生互联。
          </div>
        ) : (
          <div className="net-mesh-grid">
            {protocolAccounts.map((account) => {
              const checked = validMeshIds.includes(account.accountId)
              return (
                <button
                  type="button"
                  key={account.accountId}
                  className={'net-mesh-item' + (checked ? ' selected' : '')}
                  aria-pressed={checked}
                  onClick={() => toggleMesh(account.accountId)}
                >
                  <span className="net-check">
                    {checked && <UiIcon icon="lucide:check" size={11} />}
                  </span>
                  <div className="min-w-0">
                    <strong>{account.name}</strong>
                    <small>
                      {account.connection === 'online'
                        ? '在线 · 可编排互联'
                        : account.connection === 'auth_required'
                          ? '需登录 · 互联会失败'
                          : `${connection[account.connection]} · 互联会失败`}
                    </small>
                  </div>
                  <span
                    className={
                      'net-status-dot ' + (account.connection === 'online' ? 'online' : 'offline')
                    }
                  />
                </button>
              )
            })}
          </div>
        )}

        {meshMutation.isPending && (
          <div className="net-busy">
            <UiIcon icon="lucide:loader-2" size={13} className="spin" />
            正在并发读取 Muse Network 状态并逐对建立互联，请稍候…
          </div>
        )}
        {meshResult && <AutoMeshResult result={meshResult} notify={notify} />}
      </section>

      <section className="net-card net-account-panel">
        <div className="net-card-head">
          <div className="min-w-0">
            <span className="net-kicker">ACCOUNT PEER CONSOLE</span>
            <h2>单账号互联控制台</h2>
            <small>
              查看单个 Muse 的 muse_id、已连 Peer、收件箱与待确认请求，并手动生成 / 接受邀请链接。
            </small>
          </div>
        </div>
        {protocolAccounts.length === 0 ? (
          <div className="net-empty">暂无可用的 Protocol 账号。</div>
        ) : (
          <>
            <div className="net-accounts" role="tablist" aria-label="选择 Protocol 账号">
              {protocolAccounts.map((account) => (
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeAccount?.accountId === account.accountId}
                  key={account.accountId}
                  className={
                    'net-account-pill' +
                    (activeAccount?.accountId === account.accountId ? ' active' : '')
                  }
                  onClick={() => setSelectedId(account.accountId)}
                >
                  <span
                    className={
                      'net-status-dot ' + (account.connection === 'online' ? 'online' : 'offline')
                    }
                  />
                  <span className="truncate">{account.name}</span>
                  <small>
                    {account.connection === 'online' ? '在线' : connection[account.connection]}
                  </small>
                </button>
              ))}
            </div>
            {activeAccount && (
              <PeerAccountConsole
                key={activeAccount.accountId}
                account={activeAccount}
                notify={notify}
              />
            )}
          </>
        )}
      </section>
    </div>
  )
}

function AutoMeshResult({
  result,
  notify,
}: {
  result: PeerAutoMeshResponse
  notify: (message: string) => void
}) {
  return (
    <div className="net-mesh-result">
      <div className="net-summary">
        <div className="net-summary-stat">
          <span>配对总数</span>
          <strong>{result.totalPairs}</strong>
        </div>
        <div className="net-summary-stat ok">
          <span>已连通</span>
          <strong>{result.connected}</strong>
        </div>
        <div className="net-summary-stat warn">
          <span>待确认</span>
          <strong>{result.pending}</strong>
        </div>
        <div className="net-summary-stat danger">
          <span>失败</span>
          <strong>{result.failed}</strong>
        </div>
        <small className="net-summary-time">生成于 {clock(result.generatedAt)}</small>
      </div>
      <div className="net-pair-list">
        {result.pairs.map((pair) => {
          const meta = PAIR_STATUS_META[pair.status] ?? PAIR_STATUS_META.failed
          return (
            <div key={pair.accountAId + ':' + pair.accountBId} className={'net-pair ' + meta.tone}>
              <div className="net-pair-top">
                <strong>
                  {pair.accountAName} ↔ {pair.accountBName}
                </strong>
                <span className={'net-badge ' + meta.tone}>{meta.label}</span>
              </div>
              <div className="net-pair-ids">
                <code>{pair.museAId ?? 'muse_id 未知'}</code>
                <span>↔</span>
                <code>{pair.museBId ?? 'muse_id 未知'}</code>
              </div>
              <p>{pair.message}</p>
              {pair.sasCode && (
                <small>
                  SAS 确认码 · <code>{pair.sasCode}</code>
                </small>
              )}
              {pair.inviteLink && (
                <div className="net-copy-row">
                  <code className="net-link">{pair.inviteLink}</code>
                  <button
                    type="button"
                    className="tiny-btn"
                    onClick={() =>
                      void copyToClipboard(pair.inviteLink ?? '', notify, '已复制配对邀请链接')
                    }
                  >
                    <UiIcon icon="lucide:copy" size={11} /> 复制邀请
                  </button>
                </div>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}

function PeerAccountConsole({
  account,
  notify,
}: {
  account: Account
  notify: (message: string) => void
}) {
  const { settings } = useFleet()
  const accountId = account.accountId
  const overviewQuery = useQuery<PeerAccountOverview>({
    queryKey: ['peers-overview', accountId],
    queryFn: () => protocolPeersOverview(accountId),
    staleTime: 4000,
    retry: false,
  })
  const overview = overviewQuery.data
  const [note, setNote] = useState('')
  const [createdInvite, setCreatedInvite] = useState<PeerInvite | null>(null)
  const [inviteInput, setInviteInput] = useState('')
  const [busy, setBusy] = useState('')

  const refresh = async () => {
    await client.invalidateQueries({ queryKey: ['peers-overview', accountId] })
  }

  const exec = async (key: string, run: () => Promise<string | void>) => {
    if (busy) return
    setBusy(key)
    try {
      const message = await run()
      if (message) notify(message)
      await refresh()
    } catch (error) {
      notify(error instanceof Error ? error.message : '操作失败')
    } finally {
      setBusy('')
    }
  }

  const createInvite = () =>
    exec('invite', async () => {
      const invite = await protocolCreatePeerInvite(
        accountId,
        note.trim() ? { note: note.trim() } : {},
      )
      setCreatedInvite(invite)
      setNote('')
      return invite.link ? '邀请链接已生成，可复制发给对方 Muse' : '邀请已生成（未返回链接，可复制邀请 ID）'
    })

  const acceptInvite = () =>
    exec('accept', async () => {
      const raw = inviteInput.trim()
      if (!raw) throw new Error('请粘贴邀请链接或邀请码')
      const payload = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? { inviteLink: raw } : { inviteId: raw }
      await protocolAcceptPeerInvite(accountId, payload)
      setInviteInput('')
      return '已提交接受邀请，可在收件箱或待确认请求中继续完成握手'
    })

  const acceptInbox = (deliveryId: string) =>
    exec('inbox:' + deliveryId, async () => {
      await protocolAcceptPeerInbox(accountId, deliveryId)
      return '已接受收件箱邀请，等待关系代际确认'
    })

  const declineInbox = (deliveryId: string) =>
    exec('inbox:' + deliveryId, async () => {
      await protocolDeclinePeerInbox(accountId, deliveryId)
      return '已拒绝该收件箱邀请'
    })

  const confirmRequest = (relationshipGenerationId: string) =>
    exec('confirm:' + relationshipGenerationId, async () => {
      const res = await protocolConfirmPeerRequest(accountId, relationshipGenerationId)
      return res.sasCode ? `已完成关系确认（SAS ${res.sasCode}）` : '已完成关系确认'
    })

  const disconnect = (museId: string, connectionId?: string) =>
    exec('disconnect:' + museId, async () => {
      await protocolDisconnectPeer(accountId, {
        museId,
        ...(connectionId ? { connectionId } : {}),
      })
      return `已断开与 ${museId} 的互联`
    })

  if (overviewQuery.isLoading) {
    return (
      <div className="net-empty">
        <UiIcon icon="lucide:loader-2" size={14} className="spin" /> 正在读取 Muse Network 状态…
      </div>
    )
  }
  if (overviewQuery.isError || !overview) {
    return (
      <div className="net-error" role="alert">
        <UiIcon icon="lucide:alert-triangle" size={14} />
        <div className="min-w-0">
          <strong>读取 Muse Network 状态失败</strong>
          <p>
            {overviewQuery.error instanceof Error ? overviewQuery.error.message : '无法连接本机服务'}
          </p>
        </div>
        <button type="button" className="tiny-btn" onClick={() => void overviewQuery.refetch()}>
          <UiIcon icon="lucide:refresh-cw" size={12} /> 重试
        </button>
      </div>
    )
  }

  const { status, peers, invites, inbox, requests, activity } = overview
  const available = status.supported && status.availability !== 'unavailable'

  return (
    <div className="net-console">
      <div className="net-status-card">
        <div className="net-status-main">
          <span className="net-kicker">MUSE_ID</span>
          <div className="net-muse-id">
            <code>{status.museId ?? '未返回 muse_id'}</code>
            {status.museId && (
              <button
                type="button"
                className="tiny-btn"
                onClick={() => void copyToClipboard(status.museId ?? '', notify, '已复制 muse_id')}
              >
                <UiIcon icon="lucide:copy" size={11} /> 复制
              </button>
            )}
          </div>
          <div className="net-status-tags">
            <span className={'net-badge ' + (available ? 'ok' : 'danger')}>
              {status.supported ? status.availability : 'unsupported'}
            </span>
            <span className="net-chip">{account.name}</span>
            <span className="net-chip">
              {account.connection === 'online' ? '在线' : connection[account.connection]}
            </span>
            {status.syncedAt && (
              <span className="net-chip">同步 {clock(status.syncedAt, settings?.timezone)}</span>
            )}
            {status.features.map((feature) => (
              <span key={feature} className="net-chip mono">
                {feature}
              </span>
            ))}
          </div>
        </div>
        <div className="net-status-stats">
          <div>
            <span>PEERS</span>
            <strong>{peers.length}</strong>
          </div>
          <div>
            <span>收件箱</span>
            <strong>{inbox.length}</strong>
          </div>
          <div>
            <span>待确认</span>
            <strong>{requests.length}</strong>
          </div>
          <button
            type="button"
            className="tiny-btn"
            disabled={overviewQuery.isFetching}
            onClick={() => void overviewQuery.refetch()}
          >
            <UiIcon icon="lucide:refresh-cw" size={12} /> 刷新
          </button>
        </div>
      </div>

      <div className="net-action-grid">
        <div className="net-subcard">
          <span className="net-kicker">CREATE INVITE · 生成复制邀请链接</span>
          <div className="net-inline-form">
            <input
              value={note}
              onChange={(event) => setNote(event.target.value)}
              placeholder="邀请备注（可选）"
              maxLength={500}
            />
            <button
              type="button"
              className="tiny-btn primary-mini"
              disabled={busy === 'invite'}
              onClick={createInvite}
            >
              <UiIcon icon="lucide:user-plus" size={12} />{' '}
              {busy === 'invite' ? '生成中…' : '生成邀请链接'}
            </button>
          </div>
          {createdInvite && (
            <div className="net-invite-created">
              <div className="net-copy-row">
                <code className="net-link">
                  {createdInvite.link ?? `invite_id: ${createdInvite.inviteId}`}
                </code>
                <button
                  type="button"
                  className="tiny-btn"
                  onClick={() =>
                    void copyToClipboard(
                      createdInvite.link ?? createdInvite.inviteId,
                      notify,
                      '已复制邀请链接',
                    )
                  }
                >
                  <UiIcon icon="lucide:copy" size={11} /> 复制
                </button>
              </div>
              <small>
                邀请 ID · {createdInvite.inviteId}
                {createdInvite.expiresAt
                  ? ` · 过期 ${clock(createdInvite.expiresAt, settings?.timezone, true)}`
                  : ''}
              </small>
            </div>
          )}
          {invites.length > 0 && (
            <div className="net-mini-list">
              {invites.map((invite) => (
                <div className="net-mini-row" key={invite.inviteId}>
                  <div className="min-w-0">
                    <code className="net-link">{invite.link ?? invite.inviteId}</code>
                    <small>
                      {invite.status ?? 'pending'}
                      {invite.targetName ? ` · ${invite.targetName}` : ''}
                    </small>
                  </div>
                  <button
                    type="button"
                    className="tiny-btn"
                    onClick={() =>
                      void copyToClipboard(invite.link ?? invite.inviteId, notify, '已复制邀请链接')
                    }
                  >
                    <UiIcon icon="lucide:copy" size={11} /> 复制
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="net-subcard">
          <span className="net-kicker">ACCEPT INVITE · 粘贴接受邀请链接</span>
          <div className="net-inline-form">
            <input
              value={inviteInput}
              onChange={(event) => setInviteInput(event.target.value)}
              placeholder="粘贴对方发来的邀请链接或邀请 ID"
            />
            <button
              type="button"
              className="tiny-btn primary-mini"
              disabled={busy === 'accept' || !inviteInput.trim()}
              onClick={acceptInvite}
            >
              <UiIcon icon="lucide:link" size={12} /> {busy === 'accept' ? '接受中…' : '接受邀请'}
            </button>
          </div>
          <small>接受后可在此账号的收件箱或待确认请求中继续完成握手；舰队 Auto-Mesh 会自动串起整套流程。</small>
        </div>
      </div>

      <div className="net-lists">
        <div className="net-subcard">
          <div className="net-sub-head">
            <span className="net-kicker">CONNECTED PEERS · 已连 Peer</span>
            <span className="net-count">{peers.length}</span>
          </div>
          {peers.length === 0 ? (
            <div className="net-list-empty">尚未连接任何 Peer。</div>
          ) : (
            peers.map((peer) => (
              <div className="net-row" key={peer.museId + ':' + (peer.connectionId ?? '')}>
                <div className="min-w-0">
                  <strong>{peer.displayName}</strong>
                  <code className="net-link">{peer.museId}</code>
                  <small>
                    {peer.state ?? 'connected'}
                    {peer.connectionId ? ` · conn ${peer.connectionId}` : ''}
                  </small>
                </div>
                <button
                  type="button"
                  className="tiny-btn danger-mini"
                  disabled={busy === 'disconnect:' + peer.museId}
                  onClick={() => disconnect(peer.museId, peer.connectionId)}
                >
                  <UiIcon icon="lucide:x" size={11} />{' '}
                  {busy === 'disconnect:' + peer.museId ? '断开中…' : '断开'}
                </button>
              </div>
            ))
          )}
        </div>

        <div className="net-subcard">
          <div className="net-sub-head">
            <span className="net-kicker">INBOX · 收件箱</span>
            <span className="net-count">{inbox.length}</span>
          </div>
          {inbox.length === 0 ? (
            <div className="net-list-empty">收件箱为空。</div>
          ) : (
            inbox.map((item) => (
              <div className="net-row" key={item.deliveryId}>
                <div className="min-w-0">
                  <strong>{item.fromName ?? item.fromMuseId ?? '未知邀请方'}</strong>
                  {item.fromMuseId && <code className="net-link">{item.fromMuseId}</code>}
                  <small>
                    {item.message ?? `邀请 ${item.inviteId ?? item.deliveryId}`}
                    {item.createdAt ? ` · ${clock(item.createdAt, settings?.timezone)}` : ''}
                  </small>
                </div>
                <div className="net-row-actions">
                  <button
                    type="button"
                    className="tiny-btn primary-mini"
                    disabled={busy === 'inbox:' + item.deliveryId}
                    onClick={() => acceptInbox(item.deliveryId)}
                  >
                    <UiIcon icon="lucide:check" size={11} /> 接受
                  </button>
                  <button
                    type="button"
                    className="tiny-btn"
                    disabled={busy === 'inbox:' + item.deliveryId}
                    onClick={() => declineInbox(item.deliveryId)}
                  >
                    拒绝
                  </button>
                </div>
              </div>
            ))
          )}
        </div>

        <div className="net-subcard">
          <div className="net-sub-head">
            <span className="net-kicker">PENDING REQUESTS · 待确认请求</span>
            <span className="net-count">{requests.length}</span>
          </div>
          {requests.length === 0 ? (
            <div className="net-list-empty">暂无待确认的关系请求。</div>
          ) : (
            requests.map((request) => (
              <div className="net-row" key={request.relationshipGenerationId}>
                <div className="min-w-0">
                  <strong>{request.peerName ?? request.peerMuseId ?? '待确认 Peer'}</strong>
                  {request.peerMuseId && <code className="net-link">{request.peerMuseId}</code>}
                  <small>
                    关系代际 · <code>{request.relationshipGenerationId}</code>
                    {request.sasCode ? ` · SAS ${request.sasCode}` : ''}
                  </small>
                </div>
                <button
                  type="button"
                  className="tiny-btn primary-mini"
                  disabled={busy === 'confirm:' + request.relationshipGenerationId}
                  onClick={() => confirmRequest(request.relationshipGenerationId)}
                >
                  <UiIcon icon="lucide:shield-check" size={11} />{' '}
                  {busy === 'confirm:' + request.relationshipGenerationId ? '确认中…' : '确认互联'}
                </button>
              </div>
            ))
          )}
        </div>

        <div className="net-subcard">
          <div className="net-sub-head">
            <span className="net-kicker">ACTIVITY · 活动流</span>
            <span className="net-count">{activity.length}</span>
          </div>
          {activity.length === 0 ? (
            <div className="net-list-empty">暂无 Peer 动态。</div>
          ) : (
            activity.map((item) => (
              <div className="net-activity-row" key={item.activityId}>
                <span className="net-activity-dot" />
                <div className="min-w-0">
                  <strong>{item.summary ?? item.kind ?? 'Peer 动态'}</strong>
                  <small>
                    {item.peerName ?? item.peerMuseId ?? ''}
                    {item.createdAt ? ` · ${clock(item.createdAt, settings?.timezone)}` : ''}
                  </small>
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  )
}
