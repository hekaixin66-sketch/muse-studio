import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import type {
  Account,
  AccountProxyMode,
  BrowserChoice,
  ConnectorAccountInfo,
  ConnectorTokenResponse,
  DriverKind,
  DurableEvent,
  ProtocolAccountInfo,
  ProtocolBrowserTask,
  ProtocolConnectorDetail,
  ProtocolConnectorListResponse,
  ProtocolConnectorSummary,
  ProtocolMediaFile,
  ProtocolSendChat,
  PromptTemplate,
  ProxyTestResult,
} from '@muse/shared'
import { MarkdownView, SandboxedHtmlPreview } from './markdown'
import {
  cancelConnectorTask,
  connectorInfo,
  prefetchProtocolChat,
  protocolChatBootstrap,
  protocolChatBootstrapKey,
  protocolChatHistoryPage,
  protocolConnectConnector,
  protocolConnectorDetail,
  protocolConnectors,
  protocolDeleteCustomConnector,
  protocolDisconnectConnector,
  protocolReconnectConnector,
  protocolRegisterCustomConnector,
  revokeConnectorToken,
} from './api'
import type {
  ProtocolChatBootstrapResult,
  ProtocolChatEvent,
  ProtocolTimingMeta,
} from './api'
import {
  api,
  AttachmentStrip,
  client,
  clipboardFiles,
  clock,
  connection,
  elapsed,
  eventLabel,
  execution,
  freshness,
  getMuseMood,
  groupLabel,
  MoodBadge,
  moodMeta,
  MuseAvatar,
  observed,
  Overlay,
  presetMeta,
  primaryGroup,
  UiIcon,
  UNGROUPED,
  useAttachments,
  useData,
  useFleet,
  type FleetPreset,
  type MuseMood,
} from './common'

const MOOD_TABS: { key: MuseMood | ''; label: string }[] = [
  { key: '', label: '全部' },
  { key: 'working', label: '工作中' },
  { key: 'busy', label: '忙碌' },
  { key: 'sleeping', label: '休眠' },
  { key: 'approval', label: '待批' },
  { key: 'error', label: '异常' },
  { key: 'offline', label: '离线' },
]

const DRIVER_FILTERS: { key: 'all' | DriverKind; label: string }[] = [
  { key: 'all', label: '全部驱动' },
  { key: 'protocol', label: '真实协议' },
  { key: 'connector', label: 'Connector' },
  { key: 'mock', label: '模拟' },
]

function driverShort(driver: DriverKind): string {
  return driver === 'protocol' ? '真实' : driver === 'connector' ? 'CONN' : '模拟'
}

function driverFull(driver: DriverKind): string {
  return driver === 'protocol' ? '真实协议' : driver === 'connector' ? 'Connector' : '模拟'
}

/** Aligns with backend dispatch eligibility: online + idle | completed | failed. */
function canDispatch(a: Account): boolean {
  return a.connection === 'online' && ['idle', 'completed', 'failed'].includes(a.execution)
}

const CHAT_PAGE_SIZE = 20
const CHAT_ACTIVE_POLL_MS = 2_500
const CHAT_IDLE_POLL_MS = 10_000
const CHAT_RECENT_SEND_WINDOW_MS = 20_000
const CHAT_ACTIVE_EXECUTIONS: Account['execution'][] = [
  'dispatching',
  'delivery_uncertain',
  'running',
  'waiting_approval',
]

const EMPTY_CHAT_EVENTS: ProtocolChatEvent[] = []

function chatEventKey(event: ProtocolChatEvent): string {
  return `${event.seq}:${event.eventName}:${event.messageId ?? ''}`
}

/** Merges older pages / bridged tail events with the latest bootstrap window, deduped by event identity. */
function mergeChatEvents(
  older: ProtocolChatEvent[],
  current: ProtocolChatEvent[],
): ProtocolChatEvent[] {
  if (!older.length) return current
  const byKey = new Map<string, ProtocolChatEvent>()
  for (const event of older) byKey.set(chatEventKey(event), event)
  for (const event of current) byKey.set(chatEventKey(event), event)
  return [...byKey.values()].sort((a, b) => a.seq - b.seq)
}

function oldestEventSeq(events: ProtocolChatEvent[]): number | null {
  let oldest: number | null = null
  for (const event of events) {
    if (oldest === null || event.seq < oldest) oldest = event.seq
  }
  return oldest
}

function isUserChatEvent(event: ProtocolChatEvent): boolean {
  return event.eventName === 'message.user' || event.role === 'user'
}

function isVisibleChatEvent(e: ProtocolChatEvent): boolean {
  return (
    !e.isProactivePush &&
    (e.text.trim().length > 0 || e.files.length > 0 || Boolean(e.html) || Boolean(e.card)) &&
    (e.eventName === 'message.user' ||
      e.eventName === 'message.assistant' ||
      e.eventName === 'delta.presentation' ||
      e.role === 'user' ||
      e.role === 'assistant')
  )
}

function warmProtocolChat(a: Account): void {
  if (a.driver === 'protocol' && a.connection === 'online') prefetchProtocolChat(a.accountId)
}

/**
 * Sends a direct protocol chat message (optionally with uploaded attachment ids).
 * Prefers the canonical POST /api/accounts/:id/protocol/chat endpoint and falls
 * back to the legacy /protocol/chat/send path when the former is not mounted.
 */
async function protocolSendChat(accountId: string, payload: ProtocolSendChat): Promise<void> {
  const body = JSON.stringify(payload)
  const paths = [
    `accounts/${encodeURIComponent(accountId)}/protocol/chat`,
    `accounts/${encodeURIComponent(accountId)}/protocol/chat/send`,
  ]
  let firstMessage = ''
  for (let i = 0; i < paths.length; i++) {
    const res = await fetch('/api/' + paths[i], {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    })
    if (res.ok) return
    const data = await res.json().catch(() => null)
    const message = typeof data?.error === 'string' && data.error ? data.error : '无法连接本机服务'
    if (i === 0 && res.status === 404) {
      firstMessage = message
      continue
    }
    throw new Error(i === 0 ? message : message || firstMessage || '无法连接本机服务')
  }
  throw new Error(firstMessage || '无法连接本机服务')
}

function DriverBadge({ driver }: { driver: DriverKind }) {
  const style =
    driver === 'protocol'
      ? { color: 'var(--info)', borderColor: 'var(--info-border)', background: 'var(--info-bg)' }
      : driver === 'connector'
        ? { color: 'var(--warn)', borderColor: 'var(--warn-border)', background: 'var(--warn-bg)' }
        : {
            color: 'var(--ink-secondary)',
            borderColor: 'var(--hairline)',
            background: 'var(--surface-raised)',
          }
  return (
    <span
      className="rail-tag shrink-0"
      title={`接入驱动：${driverFull(driver)}`}
      style={{ border: '1px solid', ...style }}
    >
      {driverShort(driver)}
    </span>
  )
}

export function Wall({
  preset,
  initialGroup,
  initialMood,
  reset,
}: {
  preset: FleetPreset
  initialGroup: string
  initialMood: MuseMood | ''
  reset: () => void
}) {
  const { accounts, openAccount, openNewBatch, openNewAccount, openNewGroup, now } = useFleet()
  const [table, setTable] = useState(false)
  const [search, setSearch] = useState('')
  const [group, setGroup] = useState(initialGroup)
  const [mood, setMood] = useState<MuseMood | ''>(initialMood)
  const [state, setState] = useState('')
  const [driverFilter, setDriverFilter] = useState<'all' | DriverKind>('all')
  const [selectMode, setSelectMode] = useState(false)
  const [picked, setPicked] = useState<string[]>([])

  useEffect(() => {
    setGroup(initialGroup)
  }, [initialGroup])

  useEffect(() => {
    setMood(initialMood)
  }, [initialMood])

  const allGroups = [...new Set(accounts.map(primaryGroup))]

  const shown = accounts.filter((a) => {
    if (!presetMeta[preset].filter(a)) return false
    if (driverFilter !== 'all' && a.driver !== driverFilter) return false
    if (group && primaryGroup(a) !== group) return false
    if (mood && getMuseMood(a, now) !== mood) return false
    if (state && ![a.connection, a.execution, a.freshness].some((v) => v === state)) return false
    const q = search.trim().toLowerCase()
    if (
      q &&
      ![
        a.name,
        a.accountId,
        a.step,
        ...a.tags,
        a.driver,
        driverFull(a.driver),
        driverShort(a.driver),
      ]
        .join(' ')
        .toLowerCase()
        .includes(q)
    )
      return false
    return true
  })

  const togglePick = (id: string) =>
    setPicked((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))

  const allShownPicked = shown.length > 0 && shown.every((a) => picked.includes(a.accountId))

  // 拉群协作：2–12 位且必须同驱动（群聊同驱动隔离）
  const pickedAccounts = picked
    .map((id) => accounts.find((account) => account.accountId === id))
    .filter((account): account is Account => Boolean(account))
  const pickedDrivers = [...new Set(pickedAccounts.map((account) => account.driver))]
  const canGroupCollaborate =
    picked.length >= 2 && picked.length <= 12 && pickedDrivers.length === 1
  const groupBlockHint =
    picked.length === 0
      ? ''
      : picked.length < 2
        ? '拉群至少需要选择 2 位成员'
        : picked.length > 12
          ? '群聊最多支持 12 位成员'
          : pickedDrivers.length > 1
            ? '群聊仅支持同驱动账号，请勿混选不同驱动的成员'
            : ''

  return (
    <>
      <div className="tools">
        <div className="flex items-center gap-2.5 flex-wrap">
          <h1>
            舰队名册 <small>{shown.length} / {accounts.length}</small>
          </h1>
          {preset !== 'all' && (
            <button className="tiny-btn" onClick={reset}>
              {presetMeta[preset].name}
              <UiIcon icon="lucide:x" size={12} />
            </button>
          )}
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <div className="search">
            <UiIcon icon="lucide:search" size={14} />
            <input
              aria-label="搜索"
              placeholder="搜索账号、分组、步骤…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <select aria-label="分组" value={group} onChange={(e) => setGroup(e.target.value)}>
            <option value="">全部分组</option>
            {allGroups.map((g) => (
              <option key={g} value={g}>
                {groupLabel(g)}
              </option>
            ))}
          </select>
          <select
            aria-label="接入驱动"
            value={driverFilter}
            onChange={(e) => setDriverFilter(e.target.value as 'all' | DriverKind)}
          >
            {DRIVER_FILTERS.map((d) => (
              <option key={d.key} value={d.key}>
                {d.label}
              </option>
            ))}
          </select>
          <select aria-label="状态" value={state} onChange={(e) => setState(e.target.value)}>
            <option value="">全部三态</option>
            {[connection, execution, freshness].map((grp, i) => (
              <optgroup key={i} label={['连接态', '执行态', '新鲜度'][i]}>
                {Object.entries(grp).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
          <button
            className={selectMode ? 'selected' : ''}
            onClick={() => {
              setSelectMode((v) => !v)
              if (selectMode) setPicked([])
            }}
          >
            <UiIcon icon="lucide:check-square" size={14} />
            {selectMode ? '退出多选' : '多选派单'}
          </button>
          <button onClick={openNewAccount}>
            <UiIcon icon="lucide:user-plus" size={14} />
            新增
          </button>
          <div className="switch">
            <button
              aria-label="卡片"
              className={!table ? 'selected' : ''}
              onClick={() => setTable(false)}
            >
              <UiIcon icon="lucide:layout-grid" size={15} />
            </button>
            <button
              aria-label="表格"
              className={table ? 'selected' : ''}
              onClick={() => setTable(true)}
            >
              <UiIcon icon="lucide:list" size={15} />
            </button>
          </div>
        </div>
      </div>

      {/* Mood filter & bulk bar */}
      <div className="sub-toolbar">
        <div className="flex items-center gap-1.5 flex-wrap">
          {MOOD_TABS.map((t) => (
            <button
              key={t.key || 'all'}
              className={'filter-pill ' + (mood === t.key ? 'active' : '')}
              onClick={() => setMood(t.key)}
            >
              {t.key && <span className="pill-dot" style={{ background: moodMeta[t.key].color }} />}
              {t.label}
            </button>
          ))}
        </div>

        {selectMode && (
          <div className="flex items-center gap-2 ml-auto">
            <button
              className="tiny-btn"
              onClick={() => setPicked(shown.filter(canDispatch).map((a) => a.accountId))}
            >
              全选空闲 ({shown.filter(canDispatch).length})
            </button>
            <span className="text-xs font-medium text-[var(--ink)]">已选 {picked.length}</span>
            {groupBlockHint && (
              <small className="text-[11px] text-[var(--ink-muted)]" title={groupBlockHint}>
                {groupBlockHint}
              </small>
            )}
            <button
              className="tiny-btn"
              disabled={!canGroupCollaborate}
              title={canGroupCollaborate ? '用所选成员拉群协作' : groupBlockHint || '至少选择 2 位同驱动成员'}
              onClick={() => {
                if (!canGroupCollaborate) return
                openNewGroup({ driver: pickedDrivers[0], members: picked })
              }}
            >
              <UiIcon icon="lucide:users" size={12} />
              拉群协作
            </button>
            <button
              className="tiny-btn primary-mini"
              disabled={!picked.length}
              onClick={() => {
                openNewBatch({ accountIds: picked })
                setPicked([])
                setSelectMode(false)
              }}
            >
              <UiIcon icon="lucide:send" size={12} />
              批量派发
            </button>
          </div>
        )}
      </div>

      {!shown.length ? (
        <div className="empty">
          <UiIcon icon="lucide:inbox" size={22} className="mx-auto mb-2 text-[var(--ink-muted)]" />
          没有符合条件的账号
        </div>
      ) : table ? (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                {selectMode && (
                  <th className="w-9">
                    <input
                      type="checkbox"
                      aria-label="全选"
                      checked={allShownPicked}
                      onChange={(e) =>
                        setPicked(e.target.checked ? shown.map((a) => a.accountId) : [])
                      }
                    />
                  </th>
                )}
                {['账号', '分组', '状态', '连接', '当前步骤', '耗时', '观测', '操作'].map((t) => (
                  <th key={t}>{t}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shown.map((a) => (
                <tr
                  key={a.accountId}
                  onClick={() => openAccount(a.accountId)}
                  onMouseEnter={() => warmProtocolChat(a)}
                >
                  {selectMode && (
                    <td onClick={(e) => e.stopPropagation()}>
                      <input
                        type="checkbox"
                        aria-label={`选择 ${a.name}`}
                        checked={picked.includes(a.accountId)}
                        onChange={() => togglePick(a.accountId)}
                      />
                    </td>
                  )}
                  <td>
                    <div className="flex items-center gap-2">
                      <MuseAvatar account={a} now={now} size={28} />
                      <button className="link font-medium text-[var(--ink)]">{a.name}</button>
                      <DriverBadge driver={a.driver} />
                    </div>
                  </td>
                  <td>{a.tags.join(' · ') || '未分组'}</td>
                  <td>
                    <MoodBadge account={a} now={now} />
                  </td>
                  <td>
                    <span className={'conn ' + a.connection}>{connection[a.connection]}</span>
                  </td>
                  <td className="max-w-[260px] truncate">{a.step}</td>
                  <td className="font-mono text-xs">{elapsed(a, now)}</td>
                  <td className="text-xs text-[var(--ink-muted)]">{observed(a, now)}</td>
                  <td onClick={(e) => e.stopPropagation()}>
                    <button
                      className="tiny-btn"
                      onClick={() => openNewBatch({ accountIds: [a.accountId] })}
                    >
                      派单
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="fleet">
          {shown.map((a) => {
            const isPicked = picked.includes(a.accountId)
            const mood = getMuseMood(a, now)
            const needsFocus = mood === 'approval' || mood === 'error'
            return (
              <div
                key={a.accountId}
                className={
                  'muse ' +
                  (isPicked ? 'picked ' : '') +
                  (needsFocus ? 'attention ' : '')
                }
                style={{ ['--mood-color' as string]: moodMeta[mood].color }}
                role="button"
                tabIndex={0}
                onMouseEnter={() => warmProtocolChat(a)}
                onFocus={() => warmProtocolChat(a)}
                onClick={() => (selectMode ? togglePick(a.accountId) : openAccount(a.accountId))}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    if (selectMode) togglePick(a.accountId)
                    else openAccount(a.accountId)
                  }
                }}
              >
                <div className="flex items-center gap-3">
                  <MuseAvatar account={a} now={now} size={48} />
                  <div className="grow min-w-0">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <strong className="truncate">{a.name}</strong>
                        <DriverBadge driver={a.driver} />
                      </div>
                      {selectMode ? (
                        <input
                          type="checkbox"
                          aria-label={`选择 ${a.name}`}
                          checked={isPicked}
                          onClick={(e) => e.stopPropagation()}
                          onChange={() => togglePick(a.accountId)}
                        />
                      ) : (
                        <MoodBadge account={a} now={now} />
                      )}
                    </div>
                    <small className="block truncate mt-0.5">
                      {a.tags.length ? a.tags.join(' · ') : groupLabel(UNGROUPED)}
                    </small>
                  </div>
                </div>
                <div className="roster-step truncate" title={a.step}>
                  {a.step}
                </div>
                <div className="meta">
                  <span className={'conn ' + a.connection}>{connection[a.connection]}</span>
                  <span>·</span>
                  <span>{observed(a, now)}</span>
                  <span className="ml-auto font-mono">{elapsed(a, now)}</span>
                  {!selectMode && (
                    <button
                      className="card-quick-btn"
                      onClick={(e) => {
                        e.stopPropagation()
                        openNewBatch({ accountIds: [a.accountId] })
                      }}
                    >
                      派单
                    </button>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </>
  )
}

function mediaEndpoint(accountId: string, file: ProtocolMediaFile, download = false) {
  const params = new URLSearchParams({ path: file.path })
  if (file.mime) params.set('mime', file.mime)
  if (download) params.set('download', '1')
  return `/api/accounts/${encodeURIComponent(accountId)}/protocol/media?${params.toString()}`
}

function ProtocolMediaCard({
  accountId,
  file,
}: {
  accountId: string
  file: ProtocolMediaFile
}) {
  const [lightbox, setLightbox] = useState(false)
  const [textPreview, setTextPreview] = useState<{ kind: 'html' | 'markdown'; content: string } | null>(null)
  const [loadingPreview, setLoadingPreview] = useState(false)
  const [previewErr, setPreviewErr] = useState('')
  const src = mediaEndpoint(accountId, file)
  const dl = mediaEndpoint(accountId, file, true)

  const openTextFile = async (kind: 'html' | 'markdown') => {
    setLoadingPreview(true)
    setPreviewErr('')
    try {
      const res = await fetch(src)
      if (!res.ok) throw new Error('拉取文件内容失败')
      const content = await res.text()
      setTextPreview({ kind, content })
    } catch (e) {
      setPreviewErr(e instanceof Error ? e.message : '预览失败')
    } finally {
      setLoadingPreview(false)
    }
  }

  if (file.kind === 'image') {
    return (
      <div className="mt-1.5 space-y-1">
        <button
          type="button"
          className="block p-0 border border-[var(--hairline)] rounded-lg overflow-hidden bg-[var(--surface-sunken)] hover:opacity-95"
          onClick={() => setLightbox(true)}
          title={`点击查看大图：${file.name}`}
        >
          <img
            src={src}
            alt={file.name}
            loading="lazy"
            decoding="async"
            className="block max-w-full max-h-64 object-contain"
          />
        </button>
        <div className="flex items-center gap-2 text-[10px] text-[var(--ink-muted)]">
          <span className="truncate">{file.name}</span>
          <a href={dl} className="underline shrink-0">
            下载
          </a>
        </div>
        {lightbox && (
          <Overlay title={file.name} close={() => setLightbox(false)} wide>
            <div className="flex flex-col items-center gap-3">
              <img
                src={src}
                alt={file.name}
                decoding="async"
                className="max-w-full max-h-[75vh] object-contain rounded"
              />
              <a href={dl} className="tiny-btn primary-mini">
                <UiIcon icon="lucide:download" size={12} />
                下载原图
              </a>
            </div>
          </Overlay>
        )}
      </div>
    )
  }

  if (file.kind === 'video') {
    return (
      <div className="mt-1.5 space-y-1">
        <video
          controls
          playsInline
          preload="none"
          src={src}
          className="block w-full max-h-72 rounded-lg border border-[var(--hairline)] bg-black"
        />
        <div className="flex items-center gap-2 text-[10px] text-[var(--ink-muted)]">
          <span className="truncate">{file.name}</span>
          <a href={dl} className="underline shrink-0">
            下载视频
          </a>
        </div>
      </div>
    )
  }

  if (file.kind === 'audio') {
    return (
      <div className="mt-1.5 space-y-1">
        <audio controls preload="none" src={src} className="w-full" />
        <div className="flex items-center gap-2 text-[10px] text-[var(--ink-muted)]">
          <span className="truncate">{file.name}</span>
          <a href={dl} className="underline shrink-0">
            下载音频
          </a>
        </div>
      </div>
    )
  }

  return (
    <div className="mt-1.5 space-y-1.5">
      <div className="flex items-center gap-1.5 flex-wrap px-2 py-1.5 rounded-md bg-[var(--surface-sunken)] border border-[var(--hairline)] text-[11px]">
        <UiIcon
          icon={
            file.kind === 'html'
              ? 'lucide:code-2'
              : file.kind === 'markdown'
                ? 'lucide:file-text'
                : 'lucide:paperclip'
          }
          size={12}
          className="shrink-0"
        />
        <span className="truncate flex-1 min-w-0 font-medium text-[var(--ink)]">{file.name}</span>
        {file.kind === 'html' && (
          <button
            type="button"
            className="tiny-btn primary-mini"
            disabled={loadingPreview}
            onClick={() => void openTextFile('html')}
          >
            {loadingPreview ? '加载中…' : '渲染 HTML'}
          </button>
        )}
        {file.kind === 'markdown' && (
          <button
            type="button"
            className="tiny-btn primary-mini"
            disabled={loadingPreview}
            onClick={() => void openTextFile('markdown')}
          >
            {loadingPreview ? '加载中…' : '预览 MD'}
          </button>
        )}
        <a href={dl} className="tiny-btn">
          下载
        </a>
      </div>
      {previewErr && <small className="block text-[var(--danger)]">{previewErr}</small>}
      {textPreview?.kind === 'html' && (
        <SandboxedHtmlPreview html={textPreview.content} title={file.name} />
      )}
      {textPreview?.kind === 'markdown' && (
        <Overlay title={file.name} subtitle="Markdown 文档预览" close={() => setTextPreview(null)} wide>
          <div className="well text-xs">
            <MarkdownView content={textPreview.content} />
          </div>
        </Overlay>
      )}
    </div>
  )
}

function ProtocolVmBrowser({
  account,
  onGoInfo,
}: {
  account: Account
  onGoInfo: () => void
}) {
  const online = account.connection === 'online'
  const { data, isLoading, isFetching, error, refetch } = useQuery<{
    tasks: ProtocolBrowserTask[]
  }>({
    queryKey: ['accounts/' + account.accountId + '/protocol/browser'],
    queryFn: () => api('accounts/' + account.accountId + '/protocol/browser'),
    enabled: online,
    refetchInterval: online ? 2500 : false,
  })

  if (!online) {
    return (
      <div className="well mt-4 space-y-2.5 text-xs">
        <strong className="block text-[var(--ink)]">账号当前未在线</strong>
        <p className="text-[var(--ink-secondary)]">上线后可在此实时查看 Muse 云端 VM 的内置浏览器画面。</p>
        <button type="button" className="tiny-btn primary-mini" onClick={onGoInfo}>
          前往「账号信息」登录 / 恢复在线
        </button>
      </div>
    )
  }

  const tasks = data?.tasks ?? []

  return (
    <div className="space-y-3 mt-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold text-[var(--ink)]">
          云端 VM 内置浏览器实时画面 ({tasks.length})
        </span>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            className="tiny-btn"
            disabled={isFetching}
            onClick={() => void refetch()}
          >
            <UiIcon icon="lucide:refresh-cw" size={11} className={isFetching ? 'animate-spin' : ''} />
            刷新画面
          </button>
          <a
            href="https://muse.ai/"
            target="_blank"
            rel="noreferrer"
            className="tiny-btn primary-mini"
            title="如遇验证码或需交互接管，请在官方页面操作"
          >
            <UiIcon icon="lucide:external-link" size={11} />
            原生接管
          </a>
        </div>
      </div>

      {isLoading ? (
        <div className="well text-xs text-center py-8 text-[var(--ink-muted)]">
          正在查询 VM 内置浏览器状态…
        </div>
      ) : error ? (
        <div className="well text-xs text-[var(--danger)]">
          读取 VM 浏览器失败：{(error as Error).message}
        </div>
      ) : tasks.length === 0 ? (
        <div className="well text-xs space-y-1.5 py-6 text-center">
          <UiIcon icon="lucide:monitor" size={20} className="mx-auto text-[var(--ink-muted)]" />
          <div className="font-medium text-[var(--ink)]">当前没有正在运行的 VM 浏览器任务</div>
          <small className="block">
            当该 Muse 执行网页搜索、打开站点或浏览操作时，这里会自动同步显示当前网址、步数与实时浏览器帧截图（每 2.5 秒自动刷新）。
          </small>
        </div>
      ) : (
        <div className="space-y-3">
          {tasks.map((t) => {
            const previewUrl = t.previewSha256
              ? `/api/accounts/${encodeURIComponent(account.accountId)}/protocol/browser/preview?taskId=${encodeURIComponent(t.browserTaskId)}&sha=${encodeURIComponent(t.previewSha256)}`
              : ''
            return (
              <div
                key={t.browserTaskId}
                className="rounded-lg border border-[var(--hairline)] overflow-hidden bg-[var(--surface-raised)]"
              >
                <div className="px-3 py-2 bg-[var(--surface-sunken)] border-b border-[var(--hairline)] space-y-0.5">
                  <div className="flex items-center justify-between gap-2">
                    <strong className="text-xs text-[var(--ink)] truncate">
                      {t.pageTitle || t.domain || '浏览器会话'}
                    </strong>
                    <span className="rail-tag shrink-0">
                      {t.stepCount > 0 ? `第 ${t.stepCount} 步` : t.displayStatus}
                    </span>
                  </div>
                  <div className="text-[11px] font-mono text-[var(--ink-muted)] truncate">
                    {t.url || t.domain || t.browserTaskId}
                  </div>
                </div>
                {previewUrl ? (
                  <img
                    src={previewUrl}
                    alt={t.pageTitle || t.domain || 'VM 浏览器画面'}
                    className="block w-full bg-black object-contain max-h-[420px]"
                  />
                ) : (
                  <div className="py-8 text-center text-xs text-[var(--ink-muted)]">
                    浏览器已启动，等待首帧截图返回…
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

interface OptimisticChatMessage {
  id: string
  sessionKey: string
  text: string
  attachmentNames: string[]
  baselineSeq: number
}

interface OlderChatState {
  key: string
  events: ProtocolChatEvent[]
  hasMore: boolean | null
  oldestSeq: number | null
}

function ProtocolLiveChat({
  account,
  onGoInfo,
  onOpenBrowser,
}: {
  account: Account
  onGoInfo: () => void
  onOpenBrowser: () => void
}) {
  const { openTask, notify, now } = useFleet()
  const [sessionId, setSessionId] = useState('')
  const [draft, setDraft] = useState('')
  const [dragActive, setDragActive] = useState(false)
  const [injectOpen, setInjectOpen] = useState(false)
  const [injectSelected, setInjectSelected] = useState<PromptTemplate | null>(null)
  const [injectVars, setInjectVars] = useState<Record<string, string>>({})
  const { attachments, uploading, addFiles, removeAttachment, clearAttachments } =
    useAttachments(notify)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  const sessionKey = `${account.accountId}::${sessionId}`
  const sessionKeyRef = useRef(sessionKey)
  sessionKeyRef.current = sessionKey

  const [tabVisible, setTabVisible] = useState(
    () => (typeof document === 'undefined' ? true : !document.hidden),
  )
  const [lastSentAt, setLastSentAt] = useState(0)
  const [optimistic, setOptimistic] = useState<OptimisticChatMessage[]>([])
  const optimisticSeqRef = useRef(0)
  const [older, setOlder] = useState<OlderChatState>(() => ({
    key: sessionKey,
    events: [],
    hasMore: null,
    oldestSeq: null,
  }))
  const [olderLoading, setOlderLoading] = useState(false)
  const [olderError, setOlderError] = useState('')
  const [olderRev, setOlderRev] = useState(0)
  const pendingScrollRef = useRef<{ key: string; height: number; top: number } | null>(null)
  const prevBaseRef = useRef<{
    key: string
    sid: string
    events: ProtocolChatEvent[]
  } | null>(null)

  const { data: promptTemplates = [] } = useQuery<PromptTemplate[]>({
    queryKey: ['prompts'],
    queryFn: () => api<PromptTemplate[]>('prompts'),
    enabled: injectOpen,
    staleTime: 15_000,
  })

  const online = account.connection === 'online'
  // Hot while the Muse is actively executing, or for 20s after a manual send.
  const hot =
    CHAT_ACTIVE_EXECUTIONS.includes(account.execution) ||
    (lastSentAt > 0 && now - lastSentAt < CHAT_RECENT_SEND_WINDOW_MS)
  // Pause polling while the tab is hidden; idle chats back off to 10s.
  const pollingMs = online && tabVisible ? (hot ? CHAT_ACTIVE_POLL_MS : CHAT_IDLE_POLL_MS) : false

  const {
    data: chatData,
    isLoading,
    isFetching,
    isPlaceholderData,
    error: chatError,
    refetch: refetchChat,
  } = useQuery<ProtocolChatBootstrapResult>({
    queryKey: protocolChatBootstrapKey(account.accountId, sessionId),
    queryFn: () =>
      protocolChatBootstrap(account.accountId, {
        sessionId: sessionId || undefined,
        limit: CHAT_PAGE_SIZE,
      }),
    enabled: online,
    staleTime: 8_000,
    placeholderData: (prev) => prev,
    refetchInterval: pollingMs,
  })

  const baseEvents = chatData?.events ?? EMPTY_CHAT_EVENTS
  const sessions = chatData?.sessions ?? []
  const resolvedSessionId = chatData?.sessionId ?? ''
  const activeTaskSessionId = chatData?.activeSessionId ?? null
  const activeSid = sessionId || resolvedSessionId || ''
  const primarySessionId = sessions.find((s) => s.isPrimary)?.sessionId ?? null
  const secondarySessions = sessions.filter((s) => !s.isPrimary)
  // Smoothly reflect the backend-resolved session without changing the query key
  // (avoids the old double-fetch: default chat -> activeSessionId refetch).
  const selectValue = sessionId
    ? sessionId
    : resolvedSessionId && resolvedSessionId !== primarySessionId
      ? resolvedSessionId
      : ''
  const extraSelectedSession =
    selectValue && !sessions.some((s) => s.sessionId === selectValue) ? selectValue : ''

  const olderState = older.key === sessionKey ? older : null
  const olderEvents = olderState ? olderState.events : EMPTY_CHAT_EVENTS
  const mergedEvents = useMemo(
    () => mergeChatEvents(olderEvents, baseEvents),
    [olderEvents, baseEvents],
  )
  const visibleMessages = useMemo(() => mergedEvents.filter(isVisibleChatEvent), [mergedEvents])
  const maxSeq = chatData?.maxSeq ?? 0

  const serverOldestSeq =
    typeof chatData?.oldestSeq === 'number' ? chatData.oldestSeq : oldestEventSeq(baseEvents)
  const oldestCursor = olderState?.oldestSeq ?? oldestEventSeq(mergedEvents) ?? serverOldestSeq
  const serverHasMore =
    typeof chatData?.hasMore === 'boolean' ? chatData.hasMore : baseEvents.length >= CHAT_PAGE_SIZE
  const hasMoreOlder = olderState && olderState.hasMore !== null ? olderState.hasMore : serverHasMore
  const canLoadOlder =
    online && !isPlaceholderData && hasMoreOlder && oldestCursor !== null

  const injectPrompt = useMutation({
    mutationFn: (vars: { templateId: string; variables?: Record<string, string> }) =>
      api<{ ok: boolean; templateName?: string }>('accounts/' + account.accountId + '/protocol/inject', {
        templateId: vars.templateId,
        ...(vars.variables ? { variables: vars.variables } : {}),
        ...(activeSid ? { sessionId: activeSid } : {}),
      }),
    onSuccess: (res) => {
      notify(`已向 ${account.name} 一键注入：${res.templateName ?? '提示词'}`)
      setInjectOpen(false)
      setInjectSelected(null)
      setInjectVars({})
      void refetchChat()
    },
  })

  const sendMsg = useMutation({
    mutationFn: (payload: ProtocolSendChat) => protocolSendChat(account.accountId, payload),
  })

  const cancelGen = useMutation({
    mutationFn: () =>
      api('accounts/' + account.accountId + '/protocol/chat/cancel', {
        ...(activeSid ? { sessionId: activeSid } : {}),
      }),
    onSuccess: () => {
      notify('已向 Muse 发送停止生成指令')
      void refetchChat()
    },
  })

  // Pause polling when hidden; refresh once immediately when returning to foreground.
  useEffect(() => {
    if (typeof document === 'undefined') return
    const onVisibility = () => {
      const nextVisible = !document.hidden
      setTabVisible(nextVisible)
      if (nextVisible && online) void refetchChat()
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [refetchChat, online])

  // Switching sessions (or accounts) clears paginated history, drafts-in-flight and scroll memory.
  useEffect(() => {
    setOlder((prev) =>
      prev.key === sessionKey &&
      prev.events.length === 0 &&
      prev.hasMore === null &&
      prev.oldestSeq === null
        ? prev
        : { key: sessionKey, events: [], hasMore: null, oldestSeq: null },
    )
    setOlderError('')
    setOlderLoading(false)
    setOptimistic([])
    pendingScrollRef.current = null
    prevBaseRef.current = null
  }, [sessionKey])

  // Keep messages that slid out of the rolling tail window so paginated history never shows gaps.
  useEffect(() => {
    if (!chatData || isPlaceholderData) return
    const previous = prevBaseRef.current
    const currentSid = chatData.sessionId ?? ''
    prevBaseRef.current = { key: sessionKey, sid: currentSid, events: baseEvents }
    if (!previous || previous.key !== sessionKey || previous.sid !== currentSid) return
    if (!previous.events.length) return
    const baseKeys = new Set(baseEvents.map(chatEventKey))
    const newOldest = oldestEventSeq(baseEvents)
    const bridged = previous.events.filter((event) => {
      if (baseKeys.has(chatEventKey(event))) return false
      if (newOldest === null) return true
      return event.seq < newOldest
    })
    if (!bridged.length) return
    setOlder((cur) => {
      const existing = cur.key === sessionKey ? cur.events : EMPTY_CHAT_EVENTS
      const nextEvents = mergeChatEvents(existing, bridged)
      if (nextEvents.length === existing.length) return cur
      return {
        key: sessionKey,
        events: nextEvents,
        hasMore: cur.key === sessionKey ? cur.hasMore : null,
        oldestSeq: oldestEventSeq(nextEvents),
      }
    })
  }, [chatData, baseEvents, isPlaceholderData, sessionKey])

  const pendingOptimistic = useMemo(
    () =>
      optimistic.filter(
        (opt) =>
          opt.sessionKey === sessionKey &&
          !mergedEvents.some(
            (event) =>
              isUserChatEvent(event) &&
              event.seq > opt.baselineSeq &&
              event.text.trim() === opt.text.trim(),
          ),
      ),
    [optimistic, sessionKey, mergedEvents],
  )

  // Drop optimistic bubbles as soon as the real `message.user` echo lands.
  useEffect(() => {
    if (pendingOptimistic.length === optimistic.length) return
    setOptimistic(pendingOptimistic)
  }, [pendingOptimistic, optimistic.length])

  const lastVisible = visibleMessages.length
    ? visibleMessages[visibleMessages.length - 1]
    : null
  const lastSig = lastVisible
    ? `${lastVisible.seq}:${lastVisible.text.length}:${lastVisible.files.length}:${lastVisible.html ? 1 : 0}`
    : ''

  useEffect(() => {
    if (listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight
    }
  }, [lastSig, sessionId, pendingOptimistic.length])

  // Preserve the visual position after prepending older messages.
  useLayoutEffect(() => {
    const pending = pendingScrollRef.current
    if (!pending) return
    pendingScrollRef.current = null
    const el = listRef.current
    if (!el || pending.key !== sessionKey) return
    const delta = el.scrollHeight - pending.height
    if (delta > 0) el.scrollTop = pending.top + delta
  }, [olderRev, sessionKey])

  const timing: ProtocolTimingMeta | undefined = chatData?.timing
  const syncMs = timing ? Math.max(1, Math.round(timing.totalMs)) : 0
  const syncState: 'loading' | 'syncing' | 'cache' | 'live' | 'error' = !chatData
    ? chatError
      ? 'error'
      : 'loading'
    : chatData.cached && (chatData.stale || isFetching)
      ? 'syncing'
      : timing?.source === 'cache' || chatData.cached
        ? 'cache'
        : 'live'
  const syncLabel =
    syncState === 'error'
      ? '同步失败'
      : syncState === 'loading'
        ? '同步中…'
        : syncState === 'syncing'
          ? '缓存快照 · 同步中…'
          : syncState === 'cache'
            ? `缓存秒开 · ${syncMs}ms`
            : `已同步 · ${syncMs}ms`

  if (!online) {
    return (
      <div className="well mt-4 space-y-2.5 text-xs">
        <strong className="block text-[var(--ink)]">账号当前未在线</strong>
        <p className="text-[var(--ink-secondary)]">
          完成登录并上线后，可在此实时查看该 Muse 的对话流并直接发送消息。
        </p>
        <button type="button" className="tiny-btn primary-mini" onClick={onGoInfo}>
          前往「账号信息」登录 / 恢复在线
        </button>
      </div>
    )
  }

  const loadOlder = async () => {
    if (!online || olderLoading || oldestCursor === null) return
    const requestKey = sessionKey
    const cursor = oldestCursor
    setOlderLoading(true)
    setOlderError('')
    try {
      const page = await protocolChatHistoryPage(account.accountId, {
        sessionId: activeSid || undefined,
        limit: CHAT_PAGE_SIZE,
        beforeSeq: cursor,
        mode: 'live',
      })
      if (sessionKeyRef.current !== requestKey) return
      const pageEvents = page.events ?? []
      const strictlyOlder = pageEvents.filter((event) => event.seq < cursor)
      if (strictlyOlder.length) {
        const el = listRef.current
        pendingScrollRef.current = {
          key: requestKey,
          height: el?.scrollHeight ?? 0,
          top: el?.scrollTop ?? 0,
        }
        setOlder((prev) => {
          const existing = prev.key === requestKey ? prev.events : EMPTY_CHAT_EVENTS
          const nextEvents = mergeChatEvents(existing, strictlyOlder)
          const pageHasMore =
            typeof page.hasMore === 'boolean' ? page.hasMore : pageEvents.length >= CHAT_PAGE_SIZE
          return {
            key: requestKey,
            events: nextEvents,
            oldestSeq: oldestEventSeq(nextEvents) ?? cursor,
            hasMore: pageHasMore,
          }
        })
        setOlderRev((rev) => rev + 1)
      } else {
        // Legacy servers ignore `beforeSeq` and hand back the same tail window: stop paging.
        pendingScrollRef.current = null
        setOlder((prev) => ({
          key: requestKey,
          events: prev.key === requestKey ? prev.events : EMPTY_CHAT_EVENTS,
          oldestSeq: prev.key === requestKey ? prev.oldestSeq : null,
          hasMore: false,
        }))
      }
    } catch (err) {
      if (sessionKeyRef.current === requestKey) {
        pendingScrollRef.current = null
        setOlderError((err as Error)?.message || '加载更早消息失败')
      }
    } finally {
      if (sessionKeyRef.current === requestKey) setOlderLoading(false)
    }
  }

  const handleSend = () => {
    const text = draft.trim()
    if ((!text && attachments.length === 0) || uploading || sendMsg.isPending) return
    const sentAttachments = attachments.map((a) => ({ id: a.id, filename: a.filename }))
    const optId = `optimistic-${Date.now()}-${++optimisticSeqRef.current}`
    const requestKey = sessionKey
    const payload: ProtocolSendChat = {
      text,
      sessionId: activeSid || undefined,
      attachmentIds: sentAttachments.length ? sentAttachments.map((a) => a.id) : undefined,
    }
    setOptimistic((prev) => [
      ...prev,
      {
        id: optId,
        sessionKey,
        text,
        attachmentNames: sentAttachments.map((a) => a.filename),
        baselineSeq: maxSeq,
      },
    ])
    setDraft('')
    clearAttachments()
    setLastSentAt(Date.now())
    sendMsg.mutate(payload, {
      onSuccess: () => {
        if (sessionKeyRef.current !== requestKey) return
        setLastSentAt(Date.now())
        void refetchChat()
      },
      onError: (error) => {
        // Only roll back into the session that originated this send.
        if (sessionKeyRef.current === requestKey) {
          setOptimistic((prev) => prev.filter((item) => item.id !== optId))
          setDraft((cur) => (cur.trim() ? cur : text))
        }
        notify((error as Error)?.message || '发送失败，请稍后重试')
      },
    })
  }

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files = clipboardFiles(e.clipboardData)
    if (files.length > 0) {
      e.preventDefault()
      void addFiles(files)
    }
  }

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    const files = Array.from(e.dataTransfer?.files ?? [])
    if (!files.length) return
    e.preventDefault()
    setDragActive(false)
    void addFiles(files)
  }

  return (
    <div className="flex flex-col gap-2.5 mt-3" style={{ height: 'calc(100vh - 300px)', minHeight: 360 }}>
      {/* Session selector + sync timing capsule + actions */}
      <div className="flex items-center gap-2 flex-wrap">
        <select
          aria-label="选择会话"
          className="flex-1 text-xs py-1 px-2 min-w-[110px]"
          value={selectValue}
          onChange={(e) => setSessionId(e.target.value)}
        >
          <option value="">主会话（默认）</option>
          {extraSelectedSession && (
            <option value={extraSelectedSession}>会话 {extraSelectedSession.slice(0, 8)}</option>
          )}
          {secondarySessions.map((s) => (
            <option key={s.sessionId} value={s.sessionId}>
              {s.title || `旁聊 ${s.sessionId.slice(0, 8)}`}
              {activeTaskSessionId === s.sessionId ? ' · 当前任务' : ''}
            </option>
          ))}
        </select>
        <span
          role="status"
          aria-live="polite"
          className={'chat-sync-pill shrink-0 is-' + syncState}
          title={
            timing
              ? `${timing.source === 'cache' ? '服务端缓存快照' : '实时 RPC 拉取'} · 耗时 ${timing.totalMs}ms${chatData?.stale ? ' · 后台刷新中' : ''}`
              : '正在同步最新对话'
          }
        >
          {syncState === 'loading' || syncState === 'syncing' ? (
            <UiIcon icon="lucide:refresh-cw" size={10} className="animate-spin" />
          ) : (
            <i className="sync-dot" aria-hidden="true" />
          )}
          <span className="whitespace-nowrap">{syncLabel}</span>
        </span>
        <button
          type="button"
          className={'tiny-btn shrink-0 ' + (injectOpen ? 'primary-mini' : '')}
          title="一键向当前 Muse 注入预设提示词"
          onClick={() => {
            setInjectOpen((v) => !v)
            setInjectSelected(null)
          }}
        >
          <UiIcon icon="lucide:sparkles" size={11} />
          一键注入
        </button>
        <button
          type="button"
          className="tiny-btn shrink-0"
          disabled={isFetching}
          onClick={() => void refetchChat()}
        >
          <UiIcon icon="lucide:refresh-cw" size={11} className={isFetching ? 'animate-spin' : ''} />
          刷新
        </button>
      </div>

      {injectOpen && (
        <div className="rounded-lg border border-[var(--hairline)] bg-[var(--surface-raised)] p-2.5 space-y-2 text-xs">
          <div className="flex items-center justify-between">
            <strong className="text-[var(--ink)]">选择要一键注入给 {account.name} 的提示词</strong>
            <button
              type="button"
              className="tiny-btn"
              onClick={() => {
                setInjectOpen(false)
                setInjectSelected(null)
              }}
            >
              关闭
            </button>
          </div>
          {injectSelected ? (
            <div className="space-y-2">
              <div className="text-[11px] text-[var(--ink-secondary)]">
                模板：<strong>{injectSelected.name}</strong>
              </div>
              {injectSelected.variables.map((v) => (
                <input
                  key={v}
                  className="w-full text-xs"
                  placeholder={`填写 {{${v}}}`}
                  value={injectVars[v] ?? ''}
                  onChange={(e) => setInjectVars((p) => ({ ...p, [v]: e.target.value }))}
                />
              ))}
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  className="tiny-btn primary-mini"
                  disabled={injectPrompt.isPending}
                  onClick={() =>
                    injectPrompt.mutate({ templateId: injectSelected.id, variables: injectVars })
                  }
                >
                  {injectPrompt.isPending ? '注入中…' : '立即注入'}
                </button>
                <button
                  type="button"
                  className="tiny-btn"
                  onClick={() => setInjectSelected(null)}
                >
                  返回列表
                </button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {promptTemplates.map((tpl) => (
                <button
                  key={tpl.id}
                  type="button"
                  className="tiny-btn"
                  disabled={injectPrompt.isPending}
                  onClick={() => {
                    if (tpl.variables.length > 0) {
                      setInjectSelected(tpl)
                      setInjectVars(Object.fromEntries(tpl.variables.map((v) => [v, ''])))
                    } else {
                      injectPrompt.mutate({ templateId: tpl.id })
                    }
                  }}
                >
                  {tpl.pinned && '★ '}
                  {tpl.name}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Live conversation viewport */}
      <div
        ref={listRef}
        className="flex-1 overflow-y-auto rounded-lg border border-[var(--hairline)] bg-[var(--surface-sunken)] p-3 space-y-2.5"
      >
        {canLoadOlder && (
          <div className="flex flex-col items-center gap-1">
            <button
              type="button"
              className="tiny-btn"
              disabled={olderLoading}
              onClick={() => void loadOlder()}
            >
              <UiIcon
                icon={olderLoading ? 'lucide:loader-2' : 'lucide:chevron-up'}
                size={11}
                className={olderLoading ? 'animate-spin' : ''}
              />
              {olderLoading ? '加载更早消息…' : '加载更早消息'}
            </button>
            {olderError && (
              <small className="text-[11px] text-[var(--danger)]">{olderError}</small>
            )}
          </div>
        )}
        {isLoading && !chatData ? (
          <div className="text-xs text-[var(--ink-muted)] text-center py-8">
            正在从 Meta Muse 网关拉取实时对话…
          </div>
        ) : chatError && !chatData ? (
          <div className="text-xs text-[var(--danger)] text-center py-6">
            拉取对话失败：{(chatError as Error).message}
          </div>
        ) : visibleMessages.length === 0 && pendingOptimistic.length === 0 ? (
          <div className="text-xs text-[var(--ink-muted)] text-center py-8">
            该会话暂无消息，你可以在下方直接给 Muse 发一条消息。
          </div>
        ) : (
          <>
            {visibleMessages.map((m) => {
              const isUser = m.eventName === 'message.user' || m.role === 'user'
              if (m.isCommentary) {
                return (
                  <div
                    key={`${m.seq}-${m.messageId ?? 'c'}`}
                    className="flex items-start gap-1.5 text-[11px] text-[var(--ink-muted)] px-2 py-1 rounded bg-[var(--surface-raised)] border border-[var(--hairline)]"
                  >
                    <UiIcon icon="lucide:sparkles" size={12} className="shrink-0 mt-0.5" />
                    <span className="whitespace-pre-wrap break-words">{m.text}</span>
                  </div>
                )
              }
              return (
                <div
                  key={`${m.seq}-${m.messageId ?? 'm'}`}
                  className={'flex flex-col ' + (isUser ? 'items-end' : 'items-start')}
                >
                  <div
                    className="max-w-[92%] rounded-xl px-3 py-2 text-xs leading-relaxed break-words"
                    style={
                      isUser
                        ? { background: 'var(--brand)', color: 'var(--brand-ink)', whiteSpace: 'pre-wrap' }
                        : {
                            background: 'var(--surface-raised)',
                            color: 'var(--ink)',
                            border: '1px solid var(--hairline)',
                          }
                    }
                  >
                    {m.text && (isUser ? m.text : <MarkdownView content={m.text} />)}
                    {!isUser && !m.isFinalReply && m.eventName === 'message.assistant' && (
                      <span className="inline-block mt-1 text-[10px] text-[var(--ink-muted)]">
                        · 生成中…
                      </span>
                    )}
                    {m.html && <SandboxedHtmlPreview html={m.html} title="Muse HTML 产物" />}
                    {m.card && (
                      <div className="mt-1.5 rounded-lg border border-[var(--hairline)] bg-[var(--surface-sunken)] px-2.5 py-2 space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <strong className="text-xs text-[var(--ink)] truncate">{m.card.title}</strong>
                          {m.card.status && <span className="rail-tag shrink-0">{m.card.status}</span>}
                        </div>
                        {m.card.subtitle && (
                          <small className="block text-[var(--ink-secondary)]">{m.card.subtitle}</small>
                        )}
                        <div className="flex items-center gap-2 pt-0.5">
                          {m.card.kind === 'browser_task' && (
                            <button type="button" className="tiny-btn primary-mini" onClick={onOpenBrowser}>
                              <UiIcon icon="lucide:monitor" size={11} />
                              查看 VM 浏览器画面
                            </button>
                          )}
                          {m.card.url && /^https?:\/\//i.test(m.card.url) && (
                            <a
                              href={m.card.url}
                              target="_blank"
                              rel="noreferrer"
                              className="tiny-btn"
                            >
                              <UiIcon icon="lucide:external-link" size={11} />
                              打开链接
                            </a>
                          )}
                        </div>
                      </div>
                    )}
                    {m.files.length > 0 && (
                      <div className="space-y-1.5">
                        {m.files.map((f, idx) => (
                          <ProtocolMediaCard
                            key={`${f.path}-${idx}`}
                            accountId={account.accountId}
                            file={f}
                          />
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )
            })}
            {pendingOptimistic.map((opt) => (
              <div key={opt.id} className="flex flex-col items-end">
                <div
                  className="max-w-[92%] rounded-xl px-3 py-2 text-xs leading-relaxed break-words opacity-85"
                  style={{
                    background: 'var(--brand)',
                    color: 'var(--brand-ink)',
                    whiteSpace: 'pre-wrap',
                  }}
                >
                  {opt.text}
                  {opt.attachmentNames.length > 0 && (
                    <div className="mt-1 flex flex-wrap gap-1">
                      {opt.attachmentNames.map((name, idx) => (
                        <span
                          key={`${name}-${idx}`}
                          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px]"
                          style={{ background: 'rgba(128,128,128,0.24)', color: 'inherit' }}
                        >
                          <UiIcon icon="lucide:paperclip" size={10} />
                          <span className="max-w-[140px] truncate">{name}</span>
                        </span>
                      ))}
                    </div>
                  )}
                  <span className="mt-1 flex items-center justify-end gap-1 text-[10px] opacity-70">
                    <UiIcon icon="lucide:loader-2" size={10} className="animate-spin" />
                    发送中…
                  </span>
                </div>
              </div>
            ))}
          </>
        )}
      </div>

      {/* Direct chat composer (supports click, paste, and drag & drop attachments) */}
      <div
        className="space-y-1.5 rounded-lg"
        style={{
          outline: dragActive ? '1.5px dashed var(--brand-border)' : '1.5px dashed transparent',
          outlineOffset: 3,
          background: dragActive ? 'var(--brand-soft)' : 'transparent',
          transition: 'background-color 0.12s, outline-color 0.12s',
        }}
        onDragEnter={(e) => {
          if (Array.from(e.dataTransfer?.types ?? []).includes('Files')) setDragActive(true)
        }}
        onDragOver={(e) => {
          if (Array.from(e.dataTransfer?.types ?? []).includes('Files')) {
            e.preventDefault()
            if (!dragActive) setDragActive(true)
          }
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragActive(false)
        }}
        onDrop={handleDrop}
      >
        {(attachments.length > 0 || uploading || dragActive) && (
          <div className="flex flex-wrap items-center gap-2">
            {attachments.length > 0 && (
              <AttachmentStrip
                attachments={attachments}
                onRemove={removeAttachment}
                label="待发送附件"
              />
            )}
            {uploading && (
              <span
                role="status"
                className="inline-flex items-center gap-1 text-[11px] text-[var(--ink-secondary)]"
              >
                <UiIcon icon="lucide:loader-2" size={11} className="animate-spin" />
                上传中…
              </span>
            )}
            {dragActive && (
              <span className="text-[11px] text-[var(--ink-secondary)]">
                松开鼠标即可添加图片、文件或视频
              </span>
            )}
          </div>
        )}
        <input
          ref={fileInputRef}
          type="file"
          multiple
          hidden
          aria-hidden="true"
          tabIndex={-1}
          accept="image/*,video/*,audio/*,.pdf,.zip,.txt,.md,.csv,.json,.doc,.docx,.xls,.xlsx,.ppt,.pptx,*"
          style={{ display: 'none' }}
          onChange={(e) => {
            const files = Array.from(e.target.files ?? [])
            e.target.value = ''
            if (files.length) void addFiles(files)
          }}
        />
        <div className="flex gap-1.5 items-end">
          <button
            type="button"
            className="tiny-btn shrink-0"
            aria-label="添加图片、文件或视频"
            title="发送图片、文件或视频（单文件最大 50 MB，最多 6 个）"
            disabled={uploading || sendMsg.isPending}
            onClick={() => fileInputRef.current?.click()}
            style={{ padding: '0 9px', height: 32, minHeight: 32 }}
          >
            <UiIcon icon="lucide:paperclip" size={14} />
          </button>
          <textarea
            className="flex-1 text-xs"
            rows={2}
            placeholder="直接给这个 Muse 发消息（Enter 发送，Shift+Enter 换行，可粘贴或拖入图片/文件）…"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onPaste={handlePaste}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                handleSend()
              }
            }}
          />
          <div className="flex flex-col gap-1 shrink-0">
            <button
              type="button"
              className="tiny-btn primary-mini"
              disabled={(!draft.trim() && attachments.length === 0) || uploading || sendMsg.isPending}
              onClick={handleSend}
            >
              <UiIcon icon="lucide:send" size={11} />
              {sendMsg.isPending ? '发送中' : '发送'}
            </button>
            <button
              type="button"
              className="tiny-btn"
              disabled={cancelGen.isPending}
              onClick={() => cancelGen.mutate()}
              title="停止当前生成"
            >
              <UiIcon icon="lucide:square" size={10} />
              停止
            </button>
          </div>
        </div>
        <div className="flex items-center justify-between text-[11px] text-[var(--ink-muted)]">
          <span>
            {!tabVisible
              ? '标签页在后台 · 已暂停轮询'
              : hot
                ? '活跃会话 · 每 2.5 秒自动同步最新回复'
                : '空闲会话 · 每 10 秒轻量同步，实时推送即时刷新'}
            {' · '}支持粘贴或拖入附件
          </span>
          {account.taskId && (
            <button type="button" className="link text-[11px]" onClick={() => openTask(account.taskId!)}>
              查看批次任务证据 →
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

function ProtocolConnectorDetailBox({
  accountId,
  connector,
  onOAuthUrl,
  onChanged,
  notify,
}: {
  accountId: string
  connector: ProtocolConnectorSummary
  onOAuthUrl: (label: string, url: string) => void
  onChanged: () => void
  notify: (msg: string) => void
}) {
  const { data, isLoading, error, refetch } = useQuery<ProtocolConnectorDetail>({
    queryKey: ['protocol/connector-detail', accountId, connector.id],
    queryFn: () => protocolConnectorDetail(accountId, connector.id),
    staleTime: 10_000,
  })

  const linkAnother = useMutation({
    mutationFn: () => protocolConnectConnector(accountId, connector.id, { multiAccount: true }),
    onSuccess: (res) => {
      if (res.url) {
        onOAuthUrl(`${connector.name} · 新增绑定账号`, res.url)
      } else {
        notify(`${connector.name} 绑定请求已提交`)
      }
      onChanged()
      void refetch()
    },
    onError: (e) => notify(e instanceof Error ? e.message : '发起绑定失败'),
  })

  const reconnectSub = useMutation({
    mutationFn: (connectorAccountId: string) =>
      protocolReconnectConnector(accountId, connector.id, { connectorAccountId }),
    onSuccess: (res) => {
      if (res.url) {
        onOAuthUrl(`${connector.name} · 重新授权`, res.url)
      } else {
        notify(`${connector.name} 重新授权已提交`)
      }
      onChanged()
      void refetch()
    },
    onError: (e) => notify(e instanceof Error ? e.message : '重新授权失败'),
  })

  const unlinkSub = useMutation({
    mutationFn: (connectorAccountId: string) =>
      protocolDisconnectConnector(accountId, connector.id, { connectorAccountId }),
    onSuccess: () => {
      notify(`已解绑 ${connector.name} 子账号`)
      onChanged()
      void refetch()
    },
    onError: (e) => notify(e instanceof Error ? e.message : '解绑子账号失败'),
  })

  if (isLoading) {
    return <small className="block pt-1.5 text-[var(--ink-muted)]">正在读取连接器详情…</small>
  }
  if (error) {
    return (
      <small className="block pt-1.5" style={{ color: 'var(--danger)' }}>
        读取详情失败：{error instanceof Error ? error.message : '未知错误'}
      </small>
    )
  }
  if (!data) return null

  return (
    <div className="mt-2 pt-2 border-t border-[var(--hairline)] space-y-2 text-[11px]">
      {data.managementKind && (
        <div className="flex justify-between gap-2 text-[var(--ink-secondary)]">
          <span>管理方式</span>
          <span className="font-mono">{data.managementKind}</span>
        </div>
      )}

      {data.supportsMultipleAccounts && (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-[var(--ink)]">
              已绑定子账号（{data.accounts.length}）
            </span>
            <button
              type="button"
              className="tiny-btn primary-mini"
              disabled={linkAnother.isPending}
              onClick={() => linkAnother.mutate()}
            >
              {linkAnother.isPending ? '生成中…' : '+ 绑定新账号'}
            </button>
          </div>
          {data.accounts.length === 0 ? (
            <small className="block text-[var(--ink-muted)]">暂无已绑定子账号</small>
          ) : (
            <div className="space-y-1">
              {data.accounts.map((sub) => (
                <div
                  key={sub.accountId}
                  className="flex items-center justify-between gap-2 px-2 py-1 rounded bg-[var(--surface-sunken)] border border-[var(--hairline)]"
                >
                  <div className="min-w-0">
                    <div className="font-medium text-[var(--ink)] truncate">{sub.label}</div>
                    <small className="font-mono text-[10px] text-[var(--ink-muted)] truncate block">
                      {sub.email || sub.accountId}
                      {sub.needsReauth ? ' · 需重新授权' : ''}
                    </small>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      className="tiny-btn"
                      disabled={reconnectSub.isPending}
                      onClick={() => reconnectSub.mutate(sub.accountId)}
                    >
                      重连
                    </button>
                    <button
                      type="button"
                      className="tiny-btn"
                      style={{ color: 'var(--danger)' }}
                      disabled={unlinkSub.isPending}
                      onClick={() => unlinkSub.mutate(sub.accountId)}
                    >
                      解绑
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {data.webhooks.length > 0 && (
        <div className="space-y-1">
          <span className="font-medium text-[var(--ink)] block">
            Webhook 触发源（{data.webhooks.length}）
          </span>
          {data.webhooks.map((wh) => (
            <div
              key={wh.id}
              className="flex items-center justify-between gap-2 px-2 py-1 rounded bg-[var(--surface-sunken)] border border-[var(--hairline)]"
            >
              <span className="truncate font-mono">{wh.name || wh.sourceId || wh.id}</span>
              <span className="rail-tag shrink-0">{wh.status || 'active'}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function ProtocolConnectorsPanel({
  account,
  onGoInfo,
}: {
  account: Account
  onGoInfo: () => void
}) {
  const { notify } = useFleet()
  const online = account.connection === 'online'
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState<'all' | 'connected' | 'reauth' | 'disconnected' | 'custom'>('all')
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [apiKeyTarget, setApiKeyTarget] = useState<string | null>(null)
  const [apiKeyValue, setApiKeyValue] = useState('')
  const [oauthBanner, setOauthBanner] = useState<{ label: string; url: string } | null>(null)
  const [showCustomForm, setShowCustomForm] = useState(false)
  const [customName, setCustomName] = useState('')
  const [customUrl, setCustomUrl] = useState('')
  const [customDesc, setCustomDesc] = useState('')
  const [customAuthType, setCustomAuthType] = useState<'oauth' | 'api_key' | 'none'>('oauth')
  const [customApiKey, setCustomApiKey] = useState('')
  const [customClientId, setCustomClientId] = useState('')
  const [customClientSecret, setCustomClientSecret] = useState('')
  const [customAuthUrl, setCustomAuthUrl] = useState('')
  const [customTokenUrl, setCustomTokenUrl] = useState('')

  const { data, isLoading, isFetching, error, refetch } = useQuery<ProtocolConnectorListResponse>({
    queryKey: ['protocol/connectors', account.accountId],
    queryFn: () => protocolConnectors(account.accountId, 'swr'),
    enabled: online,
    staleTime: 10_000,
  })

  const refreshLive = useMutation({
    mutationFn: () => protocolConnectors(account.accountId, 'live'),
    onSuccess: (res) => {
      client.setQueryData(['protocol/connectors', account.accountId], res)
      notify(`已同步 ${res.connectors.length} 个 Muse 原生连接器`)
    },
    onError: (e) => notify(e instanceof Error ? e.message : '同步连接器列表失败'),
  })

  const openOAuth = (label: string, url: string) => {
    setOauthBanner({ label, url })
    try {
      window.open(url, '_blank', 'noopener,noreferrer')
    } catch {
      // Popup blocked; banner still provides direct link + copy button.
    }
    notify(`${label}：已生成授权链接，请在新页面完成授权后点击刷新`)
  }

  const connectMut = useMutation({
    mutationFn: (vars: { connector: ProtocolConnectorSummary; apiKey?: string }) =>
      protocolConnectConnector(account.accountId, vars.connector.id, {
        ...(vars.apiKey ? { apiKey: vars.apiKey } : {}),
        ...(vars.connector.supportsMultipleAccounts ? { multiAccount: true } : {}),
      }),
    onSuccess: (res, vars) => {
      setApiKeyTarget(null)
      setApiKeyValue('')
      if (res.url) {
        openOAuth(vars.connector.name, res.url)
      } else {
        notify(`已连接 ${vars.connector.name}`)
      }
      refreshLive.mutate()
    },
    onError: (e) => notify(e instanceof Error ? e.message : '连接失败'),
  })

  const reconnectMut = useMutation({
    mutationFn: (connector: ProtocolConnectorSummary) =>
      protocolReconnectConnector(account.accountId, connector.id, {}),
    onSuccess: (res, connector) => {
      if (res.url) {
        openOAuth(`${connector.name} · 重新授权`, res.url)
      } else {
        notify(`${connector.name} 重新授权已提交`)
      }
      refreshLive.mutate()
    },
    onError: (e) => notify(e instanceof Error ? e.message : '重新授权失败'),
  })

  const disconnectMut = useMutation({
    mutationFn: (connector: ProtocolConnectorSummary) =>
      protocolDisconnectConnector(account.accountId, connector.id, {}),
    onSuccess: (_res, connector) => {
      notify(`已断开 ${connector.name}`)
      if (expandedId === connector.id) setExpandedId(null)
      refreshLive.mutate()
    },
    onError: (e) => notify(e instanceof Error ? e.message : '断开连接失败'),
  })

  const registerCustomMut = useMutation({
    mutationFn: () =>
      protocolRegisterCustomConnector(account.accountId, {
        name: customName.trim(),
        ...(customUrl.trim() ? { url: customUrl.trim() } : {}),
        ...(customDesc.trim() ? { description: customDesc.trim() } : {}),
        authType: customAuthType,
        ...(customAuthType === 'api_key' && customApiKey.trim() ? { apiKey: customApiKey.trim() } : {}),
        ...(customAuthType === 'oauth' && customClientId.trim()
          ? { oauthClientId: customClientId.trim() }
          : {}),
        ...(customAuthType === 'oauth' && customClientSecret.trim()
          ? { oauthClientSecret: customClientSecret.trim() }
          : {}),
        ...(customAuthType === 'oauth' && customAuthUrl.trim()
          ? { authorizationUrl: customAuthUrl.trim() }
          : {}),
        ...(customAuthType === 'oauth' && customTokenUrl.trim()
          ? { tokenUrl: customTokenUrl.trim() }
          : {}),
      }),
    onSuccess: (res) => {
      setShowCustomForm(false)
      setCustomName('')
      setCustomUrl('')
      setCustomDesc('')
      setCustomApiKey('')
      setCustomClientId('')
      setCustomClientSecret('')
      setCustomAuthUrl('')
      setCustomTokenUrl('')
      if (res.url) {
        openOAuth(`自定义连接器 · ${res.connectorId}`, res.url)
      } else {
        notify(`已注册自定义连接器：${res.connectorId}`)
      }
      refreshLive.mutate()
    },
    onError: (e) => notify(e instanceof Error ? e.message : '注册自定义连接器失败'),
  })

  const deleteCustomMut = useMutation({
    mutationFn: (connector: ProtocolConnectorSummary) =>
      protocolDeleteCustomConnector(account.accountId, connector.id),
    onSuccess: (_res, connector) => {
      notify(`已删除自定义连接器：${connector.name}`)
      if (expandedId === connector.id) setExpandedId(null)
      refreshLive.mutate()
    },
    onError: (e) => notify(e instanceof Error ? e.message : '删除自定义连接器失败'),
  })

  if (!online) {
    return (
      <div className="well mt-4 space-y-2.5 text-xs">
        <strong className="block text-[var(--ink)]">账号当前未在线</strong>
        <p className="text-[var(--ink-secondary)]">
          完成 Muse 登录并上线后，可在此直接管理该账号绑定的 Gmail、Calendar、GitHub、Slack、Notion 及自定义连接器。
        </p>
        <button type="button" className="tiny-btn primary-mini" onClick={onGoInfo}>
          前往「账号信息」登录 / 恢复在线
        </button>
      </div>
    )
  }

  const all = data?.connectors ?? []
  const connectedCount = all.filter((c) => c.state === 'connected').length
  const reauthCount = all.filter((c) => c.needsReauth).length
  const customCount = all.filter((c) => c.isCustom).length
  const q = search.trim().toLowerCase()
  const filtered = all.filter((c) => {
    if (filter === 'connected' && c.state !== 'connected') return false
    if (filter === 'reauth' && !c.needsReauth) return false
    if (filter === 'disconnected' && c.state === 'connected') return false
    if (filter === 'custom' && !c.isCustom) return false
    if (q) {
      return (
        c.id.toLowerCase().includes(q) ||
        c.name.toLowerCase().includes(q) ||
        c.description.toLowerCase().includes(q)
      )
    }
    return true
  })

  return (
    <div className="space-y-3 mt-4 min-w-0">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-1.5 flex-wrap">
          <span className="text-xs font-semibold text-[var(--ink)]">Muse 原生连接器</span>
          <span className="rail-tag">已连 {connectedCount}/{all.length}</span>
          {reauthCount > 0 && (
            <span className="rail-tag warn">需重连 {reauthCount}</span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            className="tiny-btn"
            disabled={refreshLive.isPending || isFetching}
            onClick={() => refreshLive.mutate()}
          >
            <UiIcon icon="lucide:refresh-cw" size={11} />
            {refreshLive.isPending ? '同步中…' : '刷新'}
          </button>
          <button
            type="button"
            className="tiny-btn primary-mini"
            onClick={() => setShowCustomForm((v) => !v)}
          >
            <UiIcon icon="lucide:plus" size={11} />
            自定义连接器
          </button>
        </div>
      </div>

      {oauthBanner && (
        <div
          className="rounded border p-2.5 space-y-2 text-xs min-w-0"
          style={{ borderColor: 'var(--warn-border)', background: 'var(--warn-bg)' }}
        >
          <div className="flex items-center justify-between gap-2">
            <strong className="text-[var(--ink)] truncate">{oauthBanner.label} · 待完成授权</strong>
            <button type="button" className="tiny-btn" onClick={() => setOauthBanner(null)}>
              关闭
            </button>
          </div>
          <div className="font-mono text-[10px] break-all text-[var(--ink-secondary)]">
            {oauthBanner.url}
          </div>
          <div className="flex items-center gap-1.5 flex-wrap">
            <a
              href={oauthBanner.url}
              target="_blank"
              rel="noreferrer"
              className="tiny-btn primary-mini"
            >
              <UiIcon icon="lucide:external-link" size={11} />
              打开授权页
            </a>
            <button
              type="button"
              className="tiny-btn"
              onClick={() => {
                void navigator.clipboard
                  ?.writeText(oauthBanner.url)
                  .then(() => notify('已复制 OAuth 授权链接'))
              }}
            >
              复制链接
            </button>
            <button
              type="button"
              className="tiny-btn"
              onClick={() => {
                setOauthBanner(null)
                refreshLive.mutate()
              }}
            >
              我已完成授权，刷新状态
            </button>
          </div>
        </div>
      )}

      {showCustomForm && (
        <div className="well space-y-2 text-xs min-w-0">
          <div className="flex items-center justify-between gap-2">
            <strong>注册自定义连接器（Custom Connector）</strong>
            <button type="button" className="tiny-btn" onClick={() => setShowCustomForm(false)}>
              取消
            </button>
          </div>
          <input
            type="text"
            placeholder="名称（必填，如 My MCP Server / Internal CRM）"
            value={customName}
            onChange={(e) => setCustomName(e.target.value)}
            className="w-full text-xs"
          />
          <input
            type="text"
            placeholder="服务地址 URL（如 https://mcp.example.com/sse）"
            value={customUrl}
            onChange={(e) => setCustomUrl(e.target.value)}
            className="w-full text-xs font-mono"
          />
          <input
            type="text"
            placeholder="简要说明（可选）"
            value={customDesc}
            onChange={(e) => setCustomDesc(e.target.value)}
            className="w-full text-xs"
          />
          <div className="flex items-center gap-2">
            <span className="text-[11px] text-[var(--ink-secondary)] shrink-0">鉴权方式</span>
            <select
              className="flex-1 text-xs py-1 px-2"
              value={customAuthType}
              onChange={(e) => setCustomAuthType(e.target.value as 'oauth' | 'api_key' | 'none')}
            >
              <option value="oauth">OAuth 2.0</option>
              <option value="api_key">API Key</option>
              <option value="none">无鉴权（None）</option>
            </select>
          </div>
          {customAuthType === 'api_key' && (
            <input
              type="password"
              placeholder="API Key"
              value={customApiKey}
              onChange={(e) => setCustomApiKey(e.target.value)}
              className="w-full text-xs font-mono"
            />
          )}
          {customAuthType === 'oauth' && (
            <div className="grid grid-cols-1 gap-1.5">
              <input
                type="text"
                placeholder="OAuth Client ID（可选）"
                value={customClientId}
                onChange={(e) => setCustomClientId(e.target.value)}
                className="w-full text-xs font-mono"
              />
              <input
                type="password"
                placeholder="OAuth Client Secret（可选）"
                value={customClientSecret}
                onChange={(e) => setCustomClientSecret(e.target.value)}
                className="w-full text-xs font-mono"
              />
              <input
                type="text"
                placeholder="Authorization URL（可选）"
                value={customAuthUrl}
                onChange={(e) => setCustomAuthUrl(e.target.value)}
                className="w-full text-xs font-mono"
              />
              <input
                type="text"
                placeholder="Token URL（可选）"
                value={customTokenUrl}
                onChange={(e) => setCustomTokenUrl(e.target.value)}
                className="w-full text-xs font-mono"
              />
            </div>
          )}
          <div className="flex justify-end">
            <button
              type="button"
              className="tiny-btn primary-mini"
              disabled={!customName.trim() || registerCustomMut.isPending}
              onClick={() => registerCustomMut.mutate()}
            >
              {registerCustomMut.isPending ? '注册中…' : '提交注册'}
            </button>
          </div>
        </div>
      )}

      <div className="space-y-2">
        <input
          type="search"
          aria-label="搜索 Muse 连接器"
          placeholder="搜索连接器名称、ID 或描述（如 gmail / github / notion）…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="w-full text-xs"
        />
        <div className="flex items-center gap-1.5 flex-wrap">
          {(
            [
              ['all', `全部 (${all.length})`],
              ['connected', `已连接 (${connectedCount})`],
              ['reauth', `需重连 (${reauthCount})`],
              ['disconnected', `未连接 (${Math.max(0, all.length - connectedCount)})`],
              ['custom', `自定义 (${customCount})`],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={'tiny-btn ' + (filter === key ? 'primary-mini' : '')}
              onClick={() => setFilter(key)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {isLoading && !data ? (
        <div className="well text-center py-6 text-xs text-[var(--ink-muted)]">
          正在从 Muse VM 拉取原生连接器列表…
        </div>
      ) : error ? (
        <div className="well space-y-2 text-xs">
          <div style={{ color: 'var(--danger)' }}>
            拉取连接器失败：{error instanceof Error ? error.message : '未知错误'}
          </div>
          <button type="button" className="tiny-btn" onClick={() => void refetch()}>
            重试
          </button>
        </div>
      ) : filtered.length === 0 ? (
        <div className="well text-center py-6 text-xs text-[var(--ink-muted)]">
          {all.length === 0
            ? '当前 Muse 账号暂无可用连接器'
            : '没有匹配当前筛选条件的连接器'}
        </div>
      ) : (
        <div className="space-y-2">
          {filtered.map((c) => {
            const isConnected = c.state === 'connected'
            const isExpanded = expandedId === c.id
            const showKeyBox = apiKeyTarget === c.id
            return (
              <div
                key={c.id}
                className="rounded-lg border border-[var(--hairline)] bg-[var(--surface-raised)] p-2.5 space-y-1.5 min-w-0"
              >
                <div className="flex items-start justify-between gap-2 min-w-0">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <strong className="text-xs text-[var(--ink)]">{c.name}</strong>
                      <span className="font-mono text-[10px] text-[var(--ink-muted)]">{c.id}</span>
                      {c.isCustom && <span className="rail-tag">自定义</span>}
                      {c.supportsMultipleAccounts && <span className="rail-tag">多账号</span>}
                    </div>
                    {c.description && (
                      <p className="text-[11px] text-[var(--ink-secondary)] mt-0.5 break-words">
                        {c.description}
                      </p>
                    )}
                  </div>
                  <span
                    className={'rail-tag shrink-0 ' + (c.needsReauth ? 'warn' : '')}
                    style={
                      c.needsReauth
                        ? undefined
                        : isConnected
                          ? {
                              color: 'var(--ok)',
                              borderColor: 'var(--ok-border, var(--hairline))',
                              background: 'var(--ok-bg, var(--surface-sunken))',
                            }
                          : undefined
                    }
                  >
                    {c.needsReauth ? '需重新授权' : isConnected ? '已连接' : '未连接'}
                  </span>
                </div>

                <div className="flex items-center gap-1.5 flex-wrap pt-0.5">
                  {!isConnected && (
                    <>
                      <button
                        type="button"
                        className="tiny-btn primary-mini"
                        disabled={connectMut.isPending}
                        onClick={() => connectMut.mutate({ connector: c })}
                      >
                        连接
                      </button>
                      <button
                        type="button"
                        className="tiny-btn"
                        onClick={() => {
                          setApiKeyTarget(showKeyBox ? null : c.id)
                          setApiKeyValue('')
                        }}
                      >
                        API Key 连接
                      </button>
                    </>
                  )}
                  {c.needsReauth && !c.supportsMultipleAccounts && (
                    <button
                      type="button"
                      className="tiny-btn primary-mini"
                      disabled={reconnectMut.isPending}
                      onClick={() => reconnectMut.mutate(c)}
                    >
                      重新授权
                    </button>
                  )}
                  {(isConnected || c.supportsMultipleAccounts || c.needsReauth) && (
                    <button
                      type="button"
                      className="tiny-btn"
                      onClick={() => setExpandedId(isExpanded ? null : c.id)}
                    >
                      {isExpanded ? '收起详情' : c.supportsMultipleAccounts ? '多账号 / 详情' : '详情 / Webhook'}
                    </button>
                  )}
                  {isConnected && !c.supportsMultipleAccounts && (
                    <button
                      type="button"
                      className="tiny-btn"
                      style={{ color: 'var(--danger)' }}
                      disabled={disconnectMut.isPending}
                      onClick={() => disconnectMut.mutate(c)}
                    >
                      断开
                    </button>
                  )}
                  {c.isCustom && (
                    <button
                      type="button"
                      className="tiny-btn"
                      style={{ color: 'var(--danger)' }}
                      disabled={deleteCustomMut.isPending}
                      onClick={() => deleteCustomMut.mutate(c)}
                    >
                      删除
                    </button>
                  )}
                </div>

                {showKeyBox && (
                  <div className="flex items-center gap-1.5 pt-1">
                    <input
                      type="password"
                      placeholder="粘贴 API Key…"
                      value={apiKeyValue}
                      onChange={(e) => setApiKeyValue(e.target.value)}
                      className="flex-1 text-xs font-mono min-w-0"
                    />
                    <button
                      type="button"
                      className="tiny-btn primary-mini shrink-0"
                      disabled={!apiKeyValue.trim() || connectMut.isPending}
                      onClick={() =>
                        connectMut.mutate({ connector: c, apiKey: apiKeyValue.trim() })
                      }
                    >
                      提交
                    </button>
                  </div>
                )}

                {isExpanded && (
                  <ProtocolConnectorDetailBox
                    accountId={account.accountId}
                    connector={c}
                    onOAuthUrl={openOAuth}
                    onChanged={() => refreshLive.mutate()}
                    notify={notify}
                  />
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

export function AccountDrawer({
  a,
  initialDate,
  close,
}: {
  a: Account
  initialDate?: string
  close: () => void
}) {
  const { streams, settings, now, openTask, openNewBatch, notify } = useFleet()
  const zone = settings?.timezone ?? 'Asia/Shanghai'
  const todayStr = new Date(now).toLocaleDateString('sv-SE', { timeZone: zone })
  const [date, setDate] = useState(initialDate || todayStr)
  const [tab, setTab] = useState<'task' | 'connectors' | 'browser' | 'timeline' | 'info'>(
    initialDate ? 'timeline' : a.driver === 'protocol' && a.connection !== 'online' ? 'info' : 'task',
  )
  const [darkLog, setDarkLog] = useState(false)
  const [newTag, setNewTag] = useState('')
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [connectorCred, setConnectorCred] = useState<ConnectorTokenResponse | null>(null)
  const [browserChoice, setBrowserChoice] = useState<BrowserChoice>('auto')
  const [cookieInput, setCookieInput] = useState('')
  const [showCookieBox, setShowCookieBox] = useState(false)
  const [acctProxyMode, setAcctProxyMode] = useState<AccountProxyMode>('inherit')
  const [acctProxyUrl, setAcctProxyUrl] = useState('')
  const [acctProxyUser, setAcctProxyUser] = useState('')
  const [acctProxyPass, setAcctProxyPass] = useState('')
  const [acctProxyTest, setAcctProxyTest] = useState<ProxyTestResult | null>(null)

  const { data: protoInfo, refetch: refetchProto } = useQuery<ProtocolAccountInfo>({
    queryKey: ['accounts/' + a.accountId + '/protocol'],
    queryFn: () => api<ProtocolAccountInfo>('accounts/' + a.accountId + '/protocol'),
    enabled: a.driver === 'protocol',
    refetchInterval: (q) => {
      const st = q.state.data?.loginStatus
      return st && ['launching', 'waiting_login', 'verifying'].includes(st) ? 2000 : false
    },
  })

  const { data: connectorState, refetch: refetchConnector } = useQuery<ConnectorAccountInfo>({
    queryKey: ['accounts/' + a.accountId + '/connector/info'],
    queryFn: () => connectorInfo(a.accountId),
    enabled: a.driver === 'connector',
    refetchInterval: a.driver === 'connector' ? 5000 : false,
  })

  useEffect(() => {
    if (protoInfo) {
      setAcctProxyMode(protoInfo.proxyMode)
      if (protoInfo.browserLoginAvailable === false && !protoInfo.hasCookie) {
        setShowCookieBox(true)
      }
    }
  }, [protoInfo?.proxyMode, protoInfo?.browserLoginAvailable, protoInfo?.hasCookie])

  useEffect(() => {
    if (initialDate) {
      setDate(initialDate)
      setTab('timeline')
    }
  }, [initialDate])

  const { data, isLoading } = useData<DurableEvent[]>(`accounts/${a.accountId}/events?date=${date}`)
  const stream = streams[a.accountId]

  const saveTags = useMutation({
    mutationFn: (tags: string[]) => api('accounts/' + a.accountId, { tags }, 'PATCH'),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['accounts'] })
      setNewTag('')
      notify('分组标签已更新')
    },
  })

  const markReauth = useMutation({
    mutationFn: () => api('accounts/' + a.accountId + '/reauth', {}),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['accounts'] })
      notify('已标记为需要重新登录')
    },
  })

  const restoreAuth = useMutation({
    mutationFn: () => api('accounts/' + a.accountId + '/restore-auth', {}),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['accounts'] })
      notify(
        a.driver === 'connector'
          ? '已解除重新登录标记，等待客户端握手上线'
          : '账号已恢复在线',
      )
    },
  })

  const reconcileNow = useMutation({
    mutationFn: () => api('accounts/' + a.accountId + '/reconcile', {}),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['accounts'] })
      notify('已触发历史对账')
    },
  })

  const issueToken = useMutation({
    mutationFn: () => api<ConnectorTokenResponse>('accounts/' + a.accountId + '/connector-token', {}),
    onSuccess: (res) => {
      setConnectorCred(res)
      void refetchConnector()
      void client.invalidateQueries({ queryKey: ['accounts'] })
      notify('令牌已生成，请配置客户端并发起首次 pull-task 握手后上线')
    },
  })

  const revokeToken = useMutation({
    mutationFn: () => revokeConnectorToken(a.accountId),
    onSuccess: () => {
      setConnectorCred(null)
      void refetchConnector()
      void client.invalidateQueries({ queryKey: ['accounts'] })
      notify('Connector 令牌已撤销')
    },
  })

  const cancelTask = useMutation({
    mutationFn: (taskId: string) => cancelConnectorTask(a.accountId, taskId),
    onSuccess: () => {
      void refetchConnector()
      void client.invalidateQueries({ queryKey: ['accounts'] })
      notify('已发送取消信号，等待 Worker 心跳确认')
    },
  })

  const startLogin = useMutation({
    mutationFn: () =>
      api<{ status?: string; message?: string }>('accounts/' + a.accountId + '/protocol/login/start', {
        browser: browserChoice,
      }),
    onSuccess: (res) => {
      void refetchProto()
      if (res?.status === 'failed') {
        notify(res.message || '当前环境无法启动浏览器登录，请使用手动粘贴 Cookie')
      } else {
        notify('已启动隔离浏览器，请在新窗口中手动登录 muse.ai')
      }
    },
  })

  const cancelLogin = useMutation({
    mutationFn: () => api('accounts/' + a.accountId + '/protocol/login/cancel', {}),
    onSuccess: () => {
      void refetchProto()
      notify('已取消浏览器登录')
    },
  })

  const importCookie = useMutation({
    mutationFn: () =>
      api('accounts/' + a.accountId + '/protocol/cookie', {
        cookie: cookieInput,
      }),
    onSuccess: () => {
      setCookieInput('')
      setShowCookieBox(false)
      void client.invalidateQueries({ queryKey: ['accounts'] })
      void refetchProto()
      notify('Muse Cookie 验证通过并已安全加密保存，账号已上线')
    },
  })

  const refreshAuth = useMutation({
    mutationFn: () => api('accounts/' + a.accountId + '/protocol/refresh', {}),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['accounts'] })
      void refetchProto()
      notify('静默续期成功，账号已恢复在线')
    },
  })

  const saveAccountProxy = useMutation({
    mutationFn: () =>
      api<ProtocolAccountInfo>(
        'accounts/' + a.accountId + '/protocol/proxy',
        {
          mode: acctProxyMode,
          ...(acctProxyUrl.trim() ? { proxyUrl: acctProxyUrl.trim() } : {}),
          ...(acctProxyUser.trim() ? { username: acctProxyUser.trim() } : {}),
          ...(acctProxyPass ? { password: acctProxyPass } : {}),
        },
        'PUT',
      ),
    onSuccess: () => {
      setAcctProxyUrl('')
      setAcctProxyUser('')
      setAcctProxyPass('')
      void refetchProto()
      notify('该账号独立代理配置已更新')
    },
  })

  const testAccountProxy = useMutation({
    mutationFn: () => api<ProxyTestResult>('settings/proxy/test', { accountId: a.accountId }),
    onSuccess: (res) => {
      setAcctProxyTest(res)
      notify(res.ok ? `出口测试成功 (${res.latencyMs}ms)` : res.error || '出口测试失败')
    },
  })

  const deleteAccount = useMutation({
    mutationFn: async () => {
      const res = await fetch('/api/accounts/' + a.accountId, { method: 'DELETE' })
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? '删除失败')
      return res.json()
    },
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['accounts'] })
      notify('已删除账号 ' + a.name)
      close()
    },
  })

  const addTag = () => {
    const t = newTag.trim()
    if (!t || a.tags.includes(t)) return
    saveTags.mutate([...a.tags, t])
  }

  const connectorWorker = connectorState?.worker
  const connectorWorkerOnline = Boolean(connectorWorker?.online)
  const connectorOrigin =
    typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:4317'
  const connectorWorkerCommand = connectorCred
    ? `node scripts/connector-worker.mjs --url ${connectorOrigin} --account ${a.accountId} --token ${connectorCred.token} --wait 20 --heartbeat 10 --echo`
    : ''
  const connectorCurlCommand = connectorCred
    ? `curl -sS -X POST "${connectorOrigin}${connectorCred.pullUrl}?waitSec=0" -H "Authorization: Bearer ${connectorCred.token}"`
    : ''
  const copyConnectorText = (text: string, message: string) => {
    void navigator.clipboard
      ?.writeText(text)
      .then(() => notify(message))
      .catch(() => notify('无法自动复制，请手动选择文本'))
  }
  const connectorQueue: Array<[string, number]> = [
    ['待拉取', connectorState?.queue.available ?? 0],
    [
      '执行中',
      (connectorState?.queue.leased ?? 0) + (connectorState?.queue.acknowledged ?? 0),
    ],
    ['已完成', connectorState?.queue.completed ?? 0],
    ['失败', connectorState?.queue.failed ?? 0],
  ]
  const activeLease = connectorState?.activeLease
  const leaseRemainingMs = activeLease ? Date.parse(activeLease.leaseExpiresAt) - now : 0

  return (
    <Overlay
      title={a.name}
      subtitle={`${a.accountId} · ${a.tags.join(' / ') || '未分组'}`}
      close={close}
      drawer
    >
      {/* Hero identity summary */}
      <div className="drawer-hero">
        <span className="drawer-watermark" aria-hidden="true">
          {a.name.replace(/^Muse\s*/i, 'M')}
        </span>
        <MuseAvatar account={a} now={now} size={72} />
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex items-center gap-2 flex-wrap">
            <MoodBadge account={a} now={now} />
            <span className={'conn text-xs ' + a.connection}>{connection[a.connection]}</span>
            <small>{observed(a, now)}</small>
          </div>
          <div className="text-xs text-[var(--ink-secondary)] truncate">{a.step}</div>
          <div className="flex items-center gap-1.5 flex-wrap pt-1">
            <button
              className="tiny-btn primary-mini"
              onClick={() => {
                close()
                openNewBatch({ accountIds: [a.accountId] })
              }}
            >
              <UiIcon icon="lucide:send" size={11} />
              派发任务
            </button>
            {a.taskId && (
              <button className="tiny-btn" onClick={() => openTask(a.taskId!)}>
                <UiIcon icon="lucide:file-text" size={11} />
                查看任务
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Tab Switcher: Current Task or Live Chat / VM Browser / Today's Timeline / Account Info */}
      <div className="drawer-tabs">
        <button className={tab === 'task' ? 'active' : ''} onClick={() => setTab('task')}>
          {a.driver === 'protocol' ? '实时对话' : '当前任务'}
        </button>
        {a.driver === 'protocol' && (
          <>
            <button
              className={tab === 'connectors' ? 'active' : ''}
              onClick={() => setTab('connectors')}
            >
              连接器
            </button>
            <button className={tab === 'browser' ? 'active' : ''} onClick={() => setTab('browser')}>
              VM 浏览器
            </button>
          </>
        )}
        <button className={tab === 'timeline' ? 'active' : ''} onClick={() => setTab('timeline')}>
          今日足迹
        </button>
        <button className={tab === 'info' ? 'active' : ''} onClick={() => setTab('info')}>
          账号信息
        </button>
      </div>

      {tab === 'task' &&
        (a.driver === 'protocol' ? (
          <ProtocolLiveChat
            account={a}
            onGoInfo={() => setTab('info')}
            onOpenBrowser={() => setTab('browser')}
          />
        ) : (
          <div className="space-y-3 mt-4">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-[var(--ink)]">实时输出流</span>
              <div className="flex items-center gap-2">
                <small className="font-mono">耗时 {elapsed(a, now)}</small>
                <button className="tiny-btn" onClick={() => setDarkLog((v) => !v)}>
                  {darkLog ? '浅色阅读' : '深色终端'}
                </button>
              </div>
            </div>
            <div className={'stream ' + (darkLog ? 'dark' : 'light')}>
              <b>{a.step}</b>
              <p className="mt-1.5">
                {stream?.taskId === a.taskId
                  ? stream.text
                  : a.capabilities.liveEvents
                    ? '等待新的流式片段…'
                    : '此驱动不支持实时流'}
              </p>
            </div>
            {a.taskId && (
              <button className="link text-xs" onClick={() => openTask(a.taskId!)}>
                打开完整任务结果与产物证据 →
              </button>
            )}
          </div>
        ))}

      {tab === 'connectors' && a.driver === 'protocol' && (
        <ProtocolConnectorsPanel account={a} onGoInfo={() => setTab('info')} />
      )}

      {tab === 'browser' && a.driver === 'protocol' && (
        <ProtocolVmBrowser account={a} onGoInfo={() => setTab('info')} />
      )}

      {tab === 'timeline' && (
        <div className="space-y-3 mt-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-[var(--ink)]">今日足迹时间线</span>
            <input
              type="date"
              aria-label="时间线日期"
              className="tiny-date"
              value={date}
              onChange={(e) => setDate(e.target.value)}
            />
          </div>
          <div className="timeline">
            {isLoading ? (
              <small>正在加载时间线…</small>
            ) : data?.length ? (
              data.map((e) => (
                <div key={e.id}>
                  <small className="font-mono">{clock(e.at, zone)}</small>
                  <p>{eventLabel(e)}</p>
                </div>
              ))
            ) : (
              <small>该日期暂无活动记录</small>
            )}
          </div>
        </div>
      )}

      {tab === 'info' && (
        <div className="space-y-4 mt-4">
          <div>
            <small className="block mb-2">分组标签（首标签为主分组）</small>
            <div className="flex items-center gap-1.5 flex-wrap">
              {a.tags.map((t) => (
                <span key={t} className="tag-chip">
                  {t}
                  <button
                    aria-label={`移除 ${t}`}
                    disabled={saveTags.isPending}
                    onClick={() => saveTags.mutate(a.tags.filter((x) => x !== t))}
                  >
                    <UiIcon icon="lucide:x" size={11} />
                  </button>
                </span>
              ))}
              <form
                className="inline-flex items-center gap-1"
                onSubmit={(e) => {
                  e.preventDefault()
                  addTag()
                }}
              >
                <input
                  className="tag-input"
                  placeholder="+ 新标签"
                  value={newTag}
                  maxLength={32}
                  onChange={(e) => setNewTag(e.target.value)}
                />
                {newTag.trim() && (
                  <button className="tiny-btn" type="submit" disabled={saveTags.isPending}>
                    添加
                  </button>
                )}
              </form>
            </div>
          </div>

          <div className="well space-y-1.5 text-xs">
            <div className="flex justify-between">
              <span className="text-[var(--ink-muted)]">接入驱动</span>
              <span className="font-mono">{a.driver}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-[var(--ink-muted)]">同步能力</span>
              <span>
                {a.capabilities.liveEvents
                  ? '实时订阅 + 历史对账'
                  : a.capabilities.historyReconciliation
                    ? '仅周期拉取'
                    : '未验证'}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-[var(--ink-muted)]">连接态 / 新鲜度</span>
              <span>
                {connection[a.connection]} · {freshness[a.freshness]}
              </span>
            </div>
          </div>

          <div className="space-y-2">
            <div className="grid grid-cols-2 gap-2">
              <button
                disabled={reconcileNow.isPending}
                onClick={() => reconcileNow.mutate()}
              >
                <UiIcon icon="lucide:refresh-cw" size={13} />
                手动对账
              </button>
              {a.connection === 'auth_required' ? (
                <button
                  className="primary"
                  disabled={restoreAuth.isPending}
                  onClick={() => restoreAuth.mutate()}
                >
                  <UiIcon icon="lucide:check-circle-2" size={13} />
                  恢复在线
                </button>
              ) : (
                <button
                  disabled={markReauth.isPending}
                  onClick={() => markReauth.mutate()}
                >
                  <UiIcon icon="lucide:key-round" size={13} />
                  标记需要重新登录
                </button>
              )}
            </div>

            {a.driver === 'protocol' && (
              <div className="well space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <strong className="text-xs">真实 Meta Muse 直连（muse-cli 协议）</strong>
                  <span className={'rail-tag ' + (protoInfo?.hasCookie ? '' : 'warn')}>
                    {protoInfo?.hasCookie ? '已授权' : '待登录'}
                  </span>
                </div>

                {protoInfo && (
                  <div className="space-y-1 text-[11px] text-[var(--ink-secondary)]">
                    <div className="flex justify-between">
                      <span>凭据来源</span>
                      <span>
                        {protoInfo.cookieSource === 'browser'
                          ? '隔离浏览器 Profile'
                          : protoInfo.cookieSource === 'manual'
                            ? '手动导入 Cookie'
                            : '未绑定'}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span>当前生效代理</span>
                      <span className="font-mono">{protoInfo.effectiveProxyDisplay}</span>
                    </div>
                    {protoInfo.vmId && (
                      <div className="flex justify-between">
                        <span>个人 VM</span>
                        <span className="font-mono truncate max-w-[170px]">{protoInfo.vmId}</span>
                      </div>
                    )}
                  </div>
                )}

                {/* Channel A: One-click isolated browser login (auto-adapts to headless Linux VPS) */}
                <div className="space-y-1.5 pt-1 border-t border-[var(--hairline)]">
                  {protoInfo?.browserLoginAvailable === false ? (
                    <div className="p-2 rounded bg-[var(--surface-raised)] border border-[var(--hairline)] text-[11px] text-[var(--ink-secondary)]">
                      {protoInfo.browserLoginReason === 'headless'
                        ? '当前服务端运行在无图形界面环境（Linux VPS / 容器），不支持弹窗登录；请在下方直接粘贴已登录的 Cookie 导入。'
                        : '当前服务端未检测到可用浏览器（Chrome / Edge / Chromium / Brave），可安装浏览器或直接在下方粘贴 Cookie 导入。'}
                    </div>
                  ) : (
                    <div className="flex items-center gap-1.5">
                      <select
                        className="text-xs py-1 px-2"
                        value={browserChoice}
                        onChange={(e) => setBrowserChoice(e.target.value as BrowserChoice)}
                      >
                        <option value="auto">自动选择系统浏览器</option>
                        <option value="chrome">Google Chrome</option>
                        <option value="edge">Microsoft Edge</option>
                        <option value="chromium">Chromium</option>
                        <option value="brave">Brave Browser</option>
                      </select>
                      {protoInfo &&
                      ['launching', 'waiting_login', 'verifying'].includes(protoInfo.loginStatus) ? (
                        <button
                          type="button"
                          className="tiny-btn flex-1"
                          disabled={cancelLogin.isPending}
                          onClick={() => cancelLogin.mutate()}
                        >
                          取消登录窗口
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="tiny-btn primary-mini flex-1"
                          disabled={startLogin.isPending}
                          onClick={() => startLogin.mutate()}
                        >
                          <UiIcon icon="lucide:globe" size={11} />
                          一键浏览器登录
                        </button>
                      )}
                    </div>
                  )}
                  {protoInfo?.loginMessage && (
                    <small className="block text-[11px]">{protoInfo.loginMessage}</small>
                  )}
                  <div className="flex items-center gap-1.5 flex-wrap">
                    {protoInfo?.hasProfile && (
                      <button
                        type="button"
                        className="tiny-btn"
                        disabled={refreshAuth.isPending}
                        onClick={() => refreshAuth.mutate()}
                      >
                        <UiIcon icon="lucide:refresh-cw" size={11} />
                        {refreshAuth.isPending ? '续期中…' : '静默续期'}
                      </button>
                    )}
                    <button
                      type="button"
                      className="tiny-btn"
                      onClick={() => setShowCookieBox((v) => !v)}
                    >
                      <UiIcon icon="lucide:cookie" size={11} />
                      {showCookieBox ? '收起 Cookie 导入' : '手动粘贴 Cookie'}
                    </button>
                  </div>
                </div>

                {/* Channel B: Manual Cookie Import */}
                {showCookieBox && (
                  <div className="space-y-2 pt-2 border-t border-[var(--hairline)]">
                    <textarea
                      rows={3}
                      placeholder="支持直接粘贴 hatch_sess 值、Cookie Header、Cookie-Editor JSON 或 Netscape cookies.txt"
                      value={cookieInput}
                      onChange={(e) => setCookieInput(e.target.value)}
                    />
                    <button
                      type="button"
                      className="tiny-btn primary-mini w-full"
                      disabled={importCookie.isPending || !cookieInput.trim()}
                      onClick={() => importCookie.mutate()}
                    >
                      {importCookie.isPending ? '验证并加密中…' : '校验并加密保存 Cookie'}
                    </button>
                  </div>
                )}

                {/* Per-Account Proxy Override */}
                <div className="space-y-2 pt-2 border-t border-[var(--hairline)]">
                  <div className="flex items-center justify-between">
                    <small className="font-semibold text-[var(--ink)]">单账号代理覆盖</small>
                    <button
                      type="button"
                      className="tiny-btn"
                      disabled={testAccountProxy.isPending}
                      onClick={() => testAccountProxy.mutate()}
                    >
                      {testAccountProxy.isPending ? '测速中…' : '测试出口'}
                    </button>
                  </div>
                  <select
                    className="w-full text-xs"
                    value={acctProxyMode}
                    onChange={(e) => setAcctProxyMode(e.target.value as AccountProxyMode)}
                  >
                    <option value="inherit">跟随全局代理设置</option>
                    <option value="direct">强制本地直连</option>
                    <option value="clash">指定 Clash 本地端口</option>
                    <option value="static">独立静态 IP 代理（一账号一 IP）</option>
                  </select>
                  {(acctProxyMode === 'clash' || acctProxyMode === 'static') && (
                    <div className="space-y-1.5">
                      <input
                        className="w-full text-xs"
                        placeholder={
                          acctProxyMode === 'clash'
                            ? '留空复用全局 Clash，或填 http://127.0.0.1:7897'
                            : protoInfo?.proxyDisplay
                              ? `已保存 (${protoInfo.proxyDisplay})，留空保留`
                              : 'socks5://1.2.3.4:1080 或 http://user:pass@ip:port'
                        }
                        value={acctProxyUrl}
                        onChange={(e) => setAcctProxyUrl(e.target.value)}
                      />
                      {acctProxyMode === 'static' && (
                        <div className="grid grid-cols-2 gap-1.5">
                          <input
                            className="text-xs"
                            placeholder="用户名（可选）"
                            value={acctProxyUser}
                            onChange={(e) => setAcctProxyUser(e.target.value)}
                          />
                          <input
                            className="text-xs"
                            type="password"
                            placeholder="密码（可选）"
                            value={acctProxyPass}
                            onChange={(e) => setAcctProxyPass(e.target.value)}
                          />
                        </div>
                      )}
                    </div>
                  )}
                  <button
                    type="button"
                    className="tiny-btn w-full"
                    disabled={saveAccountProxy.isPending}
                    onClick={() => saveAccountProxy.mutate()}
                  >
                    {saveAccountProxy.isPending ? '保存中…' : '保存该账号代理设置'}
                  </button>
                  {acctProxyTest && (
                    <small
                      className="block font-mono"
                      style={{ color: acctProxyTest.ok ? 'var(--ok)' : 'var(--danger)' }}
                    >
                      {acctProxyTest.ok
                        ? `✓ ${acctProxyTest.proxyDisplay} · ${acctProxyTest.latencyMs}ms${acctProxyTest.exitIp ? ' · IP ' + acctProxyTest.exitIp : ''}`
                        : `✗ ${acctProxyTest.error || '不可达'}`}
                    </small>
                  )}
                </div>
              </div>
            )}

            {a.driver === 'connector' && (
              <div className="well space-y-3 min-w-0">
                <div className="flex items-center justify-between gap-2">
                  <strong className="text-xs">Connector 控制台</strong>
                  <div className="flex items-center gap-1.5">
                    <button
                      className="tiny-btn primary-mini"
                      disabled={issueToken.isPending}
                      onClick={() => issueToken.mutate()}
                    >
                      {connectorState?.hasToken || connectorCred ? '轮换令牌' : '生成接入令牌'}
                    </button>
                    {(connectorState?.hasToken || connectorCred) && (
                      <button
                        type="button"
                        className="tiny-btn"
                        style={{
                          color: 'var(--danger)',
                          borderColor: 'var(--danger-border)',
                          background: 'var(--danger-bg)',
                        }}
                        disabled={revokeToken.isPending}
                        onClick={() => revokeToken.mutate()}
                      >
                        {revokeToken.isPending ? '撤销中…' : '撤销令牌'}
                      </button>
                    )}
                  </div>
                </div>

                <div className="space-y-1 text-[11px] text-[var(--ink-secondary)]">
                  <div className="flex justify-between items-center gap-2">
                    <span>Worker 状态</span>
                    <span
                      className={'rail-tag shrink-0 ' + (connectorWorkerOnline ? '' : 'warn')}
                      style={
                        connectorWorkerOnline
                          ? {
                              color: 'var(--ok)',
                              borderColor: 'var(--ok-border, var(--hairline))',
                              background: 'var(--ok-bg, var(--surface-raised))',
                            }
                          : {
                              color: 'var(--danger)',
                              borderColor: 'var(--danger-border)',
                              background: 'var(--danger-bg)',
                            }
                      }
                    >
                      {connectorWorkerOnline ? '在线' : '离线'}
                    </span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span>主机名</span>
                    <span className="font-mono truncate max-w-[180px]">
                      {connectorWorker?.hostname || '—'}
                    </span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span>平台</span>
                    <span className="font-mono truncate max-w-[180px]">
                      {connectorWorker
                        ? [connectorWorker.platform, connectorWorker.version, connectorWorker.pid ? `PID ${connectorWorker.pid}` : '']
                            .filter(Boolean)
                            .join(' · ') || '—'
                        : '—'}
                    </span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span>最近心跳</span>
                    <span className="font-mono">
                      {connectorWorker ? clock(connectorWorker.lastSeenAt, zone, true) : '—'}
                    </span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span>接入令牌</span>
                    <span>{connectorState ? (connectorState.hasToken ? '已签发' : '未签发') : '—'}</span>
                  </div>
                </div>

                <div className="grid grid-cols-4 gap-1.5 text-center">
                  {connectorQueue.map(([label, value]) => (
                    <div
                      key={label}
                      className="rounded border border-[var(--hairline)] bg-[var(--surface-raised)] px-1 py-1.5 min-w-0"
                    >
                      <div className="font-mono text-sm leading-none">{value}</div>
                      <small className="block text-[10px] mt-1">{label}</small>
                    </div>
                  ))}
                </div>

                {activeLease && (
                  <div
                    className="rounded border p-2 space-y-1.5 text-[11px] min-w-0"
                    style={{
                      borderColor: 'var(--warn-border)',
                      background: 'var(--warn-bg)',
                    }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <strong className="text-xs">活跃租约</strong>
                      <span className="font-mono shrink-0">
                        {leaseRemainingMs > 0
                          ? `租约剩余 ${Math.ceil(leaseRemainingMs / 1000)}s`
                          : '租约已过期'}
                      </span>
                    </div>
                    <div className="font-mono break-all">任务 ID：{activeLease.taskId}</div>
                    <div className="break-words text-[var(--ink-secondary)]">
                      指令：{activeLease.instruction}
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <small className="min-w-0">
                        第 {activeLease.attempts} 次租约
                        {activeLease.cancelRequested ? ' · 已请求取消' : ''}
                      </small>
                      <button
                        type="button"
                        className="tiny-btn shrink-0"
                        style={{
                          color: 'var(--danger)',
                          borderColor: 'var(--danger-border)',
                          background: 'var(--danger-bg)',
                        }}
                        disabled={cancelTask.isPending}
                        onClick={() => cancelTask.mutate(activeLease.taskId)}
                      >
                        {cancelTask.isPending ? '取消中…' : '取消任务'}
                      </button>
                    </div>
                  </div>
                )}

                {connectorCred ? (
                  <div className="space-y-2 font-mono text-[11px] min-w-0">
                    <div className="rounded border border-[var(--hairline)] bg-[var(--surface-raised)] p-2 space-y-1.5 min-w-0">
                      <div className="flex items-start justify-between gap-2 min-w-0">
                        <span className="break-all min-w-0">Token: {connectorCred.token}</span>
                        <button
                          type="button"
                          className="tiny-btn shrink-0 font-sans"
                          onClick={() =>
                            copyConnectorText(connectorCred.token, '已复制 Connector 令牌')
                          }
                        >
                          <UiIcon icon="lucide:copy" size={11} />
                          复制令牌
                        </button>
                      </div>
                      <div className="break-all">Pull: POST {connectorCred.pullUrl}</div>
                      <div className="break-all">Report: POST {connectorCred.reportUrl}</div>
                    </div>
                    <div className="rounded border border-[var(--hairline)] bg-[var(--surface-raised)] p-2 space-y-1.5 min-w-0">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-sans text-[11px] text-[var(--ink-secondary)]">
                          启动 Worker 命令
                        </span>
                        <button
                          type="button"
                          className="tiny-btn shrink-0 font-sans"
                          onClick={() =>
                            copyConnectorText(connectorWorkerCommand, '已复制 Worker 启动命令')
                          }
                        >
                          <UiIcon icon="lucide:copy" size={11} />
                          复制启动命令
                        </button>
                      </div>
                      <div className="break-all whitespace-pre-wrap select-all">
                        {connectorWorkerCommand}
                      </div>
                    </div>
                    <div className="rounded border border-[var(--hairline)] bg-[var(--surface-raised)] p-2 space-y-1.5 min-w-0">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-sans text-[11px] text-[var(--ink-secondary)]">
                          curl 测试命令
                        </span>
                        <button
                          type="button"
                          className="tiny-btn shrink-0 font-sans"
                          onClick={() =>
                            copyConnectorText(connectorCurlCommand, '已复制 curl 测试命令')
                          }
                        >
                          <UiIcon icon="lucide:copy" size={11} />
                          复制 curl 命令
                        </button>
                      </div>
                      <div className="break-all whitespace-pre-wrap select-all">
                        {connectorCurlCommand}
                      </div>
                    </div>
                    <small className="block font-sans">
                      令牌仅显示一次，哈希已通过本机安全凭据库加密存储。请配置客户端并发起首次 pull-task 握手后自动上线。
                    </small>
                  </div>
                ) : (
                  <small className="block">
                    生成专属 Bearer 令牌后，启动官方零依赖 Worker 即可长轮询拉取任务、下载多模态附件、心跳续租并实时回传进度；首次认证后账号自动上线。
                  </small>
                )}
              </div>
            )}

            <div className="pt-2 border-t border-[var(--hairline)]">
              {confirmDelete ? (
                <div className="flex items-center justify-between gap-2">
                  <small style={{ color: 'var(--danger)' }}>将永久清除此账号与历史日志，确定？</small>
                  <div className="flex gap-1.5">
                    <button className="tiny-btn" onClick={() => setConfirmDelete(false)}>
                      取消
                    </button>
                    <button
                      className="tiny-btn"
                      style={{ color: 'var(--danger)', borderColor: 'var(--danger-border)', background: 'var(--danger-bg)' }}
                      disabled={deleteAccount.isPending}
                      onClick={() => deleteAccount.mutate()}
                    >
                      确认删除
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  className="w-full"
                  style={{ color: 'var(--danger)' }}
                  onClick={() => setConfirmDelete(true)}
                >
                  <UiIcon icon="lucide:trash-2" size={13} />
                  删除账号
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </Overlay>
  )
}
