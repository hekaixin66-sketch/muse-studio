import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { useMutation, useQuery, QueryClient } from '@tanstack/react-query'
import type {
  Account,
  DurableEvent,
  ExecutionState,
  Progress,
  Settings,
  TaskResult,
  UploadedAttachment,
} from '@muse/shared'
import { UiIcon } from './icons'
import { MuseAvatar, getMuseMood, moodMeta, type MuseMood } from './MuseAvatar'
import type { GroupsIntent, NetworkIntent, NewGroupSeed } from './api'

export { UiIcon, MuseAvatar, getMuseMood, moodMeta }
export type { MuseMood }

export const UNGROUPED = '__ungrouped__'

export const client = new QueryClient({
  defaultOptions: {
    queries: { retry: 1, staleTime: 10000 },
    mutations: {
      onError: (err) => window.dispatchEvent(new CustomEvent('problem', { detail: err.message })),
    },
  },
})

export async function api<T>(path: string, body?: unknown, method = 'POST'): Promise<T> {
  const init: RequestInit =
    body === undefined
      ? method === 'POST'
        ? {}
        : { method }
      : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
  const res = await fetch('/api/' + path, init)
  if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? '无法连接本机服务')
  return res.json()
}

export function useData<T>(path: string, enabled = true) {
  return useQuery<T>({ queryKey: [path], queryFn: () => api<T>(path), enabled })
}

export const execution: Record<ExecutionState, string> = {
  running: '工作中',
  waiting_approval: '待审批',
  idle: '休眠',
  queued: '排队中',
  dispatching: '派发中',
  completed: '已完成',
  failed: '失败',
  delivery_uncertain: '待核查',
}

export const connection = {
  online: '在线',
  reconnecting: '重连中',
  auth_required: '需登录',
  unavailable: '不可用',
}

export const freshness = { live: '实时', reconciled: '已同步', stale: '已过时', unknown: '未知' }

export const active = (a: Account) => ['running', 'dispatching', 'queued'].includes(a.execution)
export const isIdle = (a: Account) =>
  a.connection === 'online' && ['idle', 'completed'].includes(a.execution)
export const isError = (a: Account) => ['delivery_uncertain', 'failed'].includes(a.execution)
export const isOffline = (a: Account) => a.connection !== 'online'
export const isIssue = (a: Account) => isError(a) || isOffline(a)

export function primaryGroup(a: Account): string {
  return a.tags[0] || UNGROUPED
}

export function groupLabel(g: string): string {
  return g === UNGROUPED ? '未分组' : g
}

export type FleetPreset = 'all' | 'active' | 'approval' | 'idle' | 'offline' | 'error' | 'issues'

export const presetMeta: Record<
  FleetPreset,
  { name: string; icon: string; color: string; filter: (a: Account) => boolean }
> = {
  all: { name: '全部节点', icon: 'lucide:layers', color: 'var(--ink)', filter: () => true },
  active: { name: '执行中', icon: 'lucide:activity', color: 'var(--info)', filter: active },
  approval: {
    name: '待审批',
    icon: 'lucide:shield-alert',
    color: 'var(--warn)',
    filter: (a) => a.execution === 'waiting_approval',
  },
  idle: { name: '休眠空闲', icon: 'lucide:moon', color: 'var(--idle)', filter: isIdle },
  offline: { name: '离线', icon: 'lucide:wifi-off', color: 'var(--offline)', filter: isOffline },
  error: { name: '异常核查', icon: 'lucide:alert-octagon', color: 'var(--danger)', filter: isError },
  issues: { name: '异常与离线', icon: 'lucide:alert-triangle', color: 'var(--danger)', filter: isIssue },
}

export type Stream = { taskId: string; text: string }

export type BatchDraft = {
  tag?: string
  accountIds?: string[]
  instruction?: string
  strategy?: 'broadcast' | 'shard' | 'least_busy'
  items?: string[]
  limit?: number
}

export type FleetFilter = {
  preset?: FleetPreset
  group?: string
  mood?: MuseMood | ''
}

/** Clipboard helper with legacy fallback, shared by peers / group admin / room. */
export async function copyToClipboard(text: string, notify: (message: string) => void, success: string) {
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

export const Context = createContext<{
  accounts: Account[]
  settings?: Settings
  streams: Record<string, Stream>
  now: number
  live: boolean
  lastSyncedAt: number | null
  theme: 'dark' | 'light'
  toggleTheme: () => void
  openAccount: (id: string, date?: string) => void
  openTask: (id: string) => void
  openBatch: (id: string) => void
  openBatches: () => void
  openFleet: (opts?: FleetFilter) => void
  openApprovals: () => void
  openToday: () => void
  openOverview: () => void
  openGroups: (intent?: Omit<GroupsIntent, 'nonce'>) => void
  openNewGroup: (seed?: NewGroupSeed) => void
  openNetwork: (opts?: Omit<NetworkIntent, 'nonce'>) => void
  openNewBatch: (draft?: BatchDraft) => void
  openNewAccount: () => void
  openCommand: () => void
  notify: (s: string) => void
}>(null!)

export const useFleet = () => useContext(Context)

export function clock(at: string, zone?: string, full = false) {
  return new Date(at).toLocaleString('zh-CN', {
    timeZone: zone ?? 'Asia/Shanghai',
    hour12: false,
    ...(full ? { month: '2-digit', day: '2-digit' } : {}),
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}

export function duration(s: number) {
  const n = Math.max(0, Math.floor(s))
  return n >= 3600
    ? Math.floor(n / 3600) + 'h ' + Math.floor((n % 3600) / 60) + 'm'
    : n >= 60
      ? Math.floor(n / 60) + 'm ' + (n % 60) + 's'
      : n + 's'
}

export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024
export const MAX_ATTACHMENTS = 6

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index += 1
  }
  const precision = value >= 100 ? 0 : value >= 10 ? 1 : 2
  let text = value.toFixed(precision)
  if (text.includes('.')) text = text.replace(/0+$/, '').replace(/\.$/, '')
  return `${text} ${units[index]}`
}

export async function uploadAttachment(file: File): Promise<UploadedAttachment> {
  const name = file.name || 'attachment.bin'
  if (!file.size) throw new Error(`「${name}」是空文件，无法上传`)
  if (file.size > MAX_ATTACHMENT_BYTES) {
    throw new Error(`「${name}」大小 ${formatBytes(file.size)}，超过单文件 50 MB 上限`)
  }
  const res = await fetch('/api/uploads', {
    method: 'POST',
    headers: {
      'content-type': 'application/octet-stream',
      'x-filename': encodeURIComponent(name),
      'x-mime-type': file.type || 'application/octet-stream',
    },
    body: file,
  })
  if (!res.ok) {
    const data = await res.json().catch(() => null)
    throw new Error(data?.error ?? `上传失败（HTTP ${res.status}）`)
  }
  return (await res.json()) as UploadedAttachment
}

export async function deleteAttachment(id: string): Promise<void> {
  try {
    await fetch('/api/uploads/' + encodeURIComponent(id), { method: 'DELETE' })
  } catch {
    // Best-effort cleanup for unsent attachment chips.
  }
}

export function clipboardFiles(data: DataTransfer | null): File[] {
  if (!data) return []
  const files = Array.from(data.files ?? [])
  if (files.length) return files
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind === 'file') {
      const file = item.getAsFile()
      if (file) files.push(file)
    }
  }
  return files
}

/**
 * Shared attachment state for the direct chat composer and batch dispatch modal.
 * Uploads run sequentially, enforce the 6-file / 50 MB limits, and clean up
 * removed (unsent) chips on the server best-effort.
 */
export function useAttachments(notify: (message: string) => void) {
  const [attachments, setAttachments] = useState<UploadedAttachment[]>([])
  const [uploading, setUploading] = useState(false)
  const itemsRef = useRef<UploadedAttachment[]>([])
  const reservedRef = useRef(0)
  const activeBatchesRef = useRef(0)
  const epochRef = useRef(0)
  const queueRef = useRef<Promise<void>>(Promise.resolve())

  useEffect(
    () => () => {
      epochRef.current += 1
    },
    [],
  )

  const commit = (next: UploadedAttachment[]) => {
    itemsRef.current = next
    setAttachments(next)
  }

  const addFiles = (input: File[] | FileList | null | undefined) => {
    const list = Array.from(input ?? []).filter((file) => file instanceof File)
    if (!list.length) return
    const available = Math.max(0, MAX_ATTACHMENTS - reservedRef.current)
    if (available === 0) {
      notify(`最多只能添加 ${MAX_ATTACHMENTS} 个附件`)
      return
    }
    let accepted = list
    if (list.length > available) {
      notify(`最多只能添加 ${MAX_ATTACHMENTS} 个附件，已忽略多余的 ${list.length - available} 个文件`)
      accepted = list.slice(0, available)
    }
    const epoch = epochRef.current
    reservedRef.current += accepted.length
    activeBatchesRef.current += 1
    setUploading(true)
    const run = async () => {
      try {
        for (const file of accepted) {
          try {
            const uploaded = await uploadAttachment(file)
            if (epochRef.current !== epoch) {
              void deleteAttachment(uploaded.id)
              continue
            }
            commit([...itemsRef.current, uploaded])
          } catch (error) {
            if (epochRef.current === epoch) {
              reservedRef.current = Math.max(0, reservedRef.current - 1)
              notify((error as Error).message || `上传「${file.name || '附件'}」失败`)
            }
          }
        }
      } finally {
        activeBatchesRef.current -= 1
        if (activeBatchesRef.current === 0) setUploading(false)
      }
    }
    queueRef.current = queueRef.current.then(run, run)
  }

  const removeAttachment = (id: string) => {
    if (!itemsRef.current.some((item) => item.id === id)) return
    reservedRef.current = Math.max(0, reservedRef.current - 1)
    commit(itemsRef.current.filter((item) => item.id !== id))
    void deleteAttachment(id)
  }

  /** Clear staged attachments locally without deleting uploaded files (e.g. after sending). */
  const clearAttachments = () => {
    epochRef.current += 1
    reservedRef.current = 0
    commit([])
  }

  return { attachments, uploading, addFiles, removeAttachment, clearAttachments }
}

const attachmentIcons: Record<UploadedAttachment['kind'], string> = {
  image: 'lucide:image',
  video: 'lucide:film',
  audio: 'lucide:music',
  file: 'lucide:file-text',
}

export function AttachmentStrip({
  attachments,
  onRemove,
  label = '已添加附件',
}: {
  attachments: UploadedAttachment[]
  onRemove?: (id: string) => void
  label?: string
}) {
  if (!attachments.length) return null
  return (
    <div role="list" aria-label={label} className="flex flex-wrap items-center gap-1.5">
      {attachments.map((a) => (
        <div
          key={a.id}
          role="listitem"
          title={`${a.filename} · ${a.mimeType} · ${formatBytes(a.size)}`}
          className="inline-flex min-w-0 max-w-[240px] items-center gap-1.5 rounded-lg text-xs"
          style={{
            padding: '3px 6px',
            background: 'var(--surface-raised)',
            border: '1px solid var(--hairline)',
            color: 'var(--ink)',
          }}
        >
          {a.kind === 'image' ? (
            <img
              src={'/api/uploads/' + encodeURIComponent(a.id) + '/content'}
              alt={a.filename}
              loading="lazy"
              style={{
                width: 28,
                height: 28,
                objectFit: 'cover',
                borderRadius: 5,
                border: '1px solid var(--hairline)',
                background: 'var(--surface-sunken)',
                flexShrink: 0,
                display: 'block',
              }}
            />
          ) : (
            <span
              className="inline-flex shrink-0 items-center justify-center rounded"
              style={{
                width: 28,
                height: 28,
                background: 'var(--surface-sunken)',
                border: '1px solid var(--hairline)',
                color: 'var(--ink-secondary)',
              }}
            >
              <UiIcon icon={attachmentIcons[a.kind] ?? 'lucide:file-text'} size={14} />
            </span>
          )}
          <span className="truncate text-[var(--ink)]" style={{ maxWidth: 120 }}>
            {a.filename}
          </span>
          <span
            className="shrink-0 font-mono text-[11px] text-[var(--ink-secondary)]"
            style={{ whiteSpace: 'nowrap' }}
          >
            {formatBytes(a.size)}
          </span>
          {onRemove && (
            <button
              type="button"
              aria-label={`移除附件 ${a.filename}`}
              title="移除附件"
              onClick={() => onRemove(a.id)}
              className="inline-flex shrink-0 items-center justify-center rounded-full"
              style={{
                width: 20,
                height: 20,
                minHeight: 20,
                padding: 0,
                lineHeight: 1,
                borderRadius: '50%',
                cursor: 'pointer',
                background: 'var(--surface-sunken)',
                border: '1px solid var(--hairline)',
                color: 'var(--ink-secondary)',
              }}
            >
              <UiIcon icon="lucide:x" size={11} />
            </button>
          )}
        </div>
      ))}
    </div>
  )
}

export function elapsed(a: Account, time: number) {
  return a.startedAt && (['waiting_approval', 'delivery_uncertain'].includes(a.execution) || active(a))
    ? duration((time - Date.parse(a.startedAt)) / 1000)
    : '—'
}

export function observed(a: Account, time: number) {
  if (a.freshness === 'stale') return '已过时'
  const at = a.capabilities.liveEvents ? a.observedAt : a.syncedAt
  if (!at || a.freshness === 'unknown') return a.capabilities.liveEvents ? '未观测' : '尚未同步'
  return (
    duration((time - Date.parse(at)) / 1000) +
    ' 前' +
    (a.freshness === 'reconciled' || !a.capabilities.liveEvents ? '同步' : '')
  )
}

export function eventLabel(e: DurableEvent) {
  switch (e.kind) {
    case 'step':
      return e.step
    case 'execution':
      return e.step + (e.result ? ' · ' + e.result : '')
    case 'connection':
      return connection[e.connection] + ' · ' + freshness[e.freshness]
    case 'artifact':
      return '产物已送达 · ' + e.artifact.name
    case 'approval':
      return (
        { pending: '发起审批', approved: '审批通过', rejected: '审批拒绝' }[e.approval.status] +
        ' · ' +
        e.approval.action
      )
  }
}

export function Badge({ state }: { state: ExecutionState }) {
  return <span className={'badge ' + state}>{execution[state]}</span>
}

export function MoodBadge({ account, now }: { account: Account; now: number }) {
  const mood = getMuseMood(account, now)
  const meta = moodMeta[mood]
  return (
    <span
      className="mood-pill"
      style={{ color: meta.color, background: meta.bg, borderColor: meta.border }}
    >
      <span className="pill-dot" style={{ background: meta.color }} />
      {meta.label}
    </span>
  )
}

export function Meter({ p, compact = false }: { p: Progress; compact?: boolean }) {
  return (
    <div className="meter">
      <div className="flex justify-between items-center text-xs gap-2">
        <span className="text-[var(--ink-secondary)] truncate">
          {p.completed} / {p.total}
          {!compact && p.running > 0 ? ` · 执行 ${p.running}` : ''}
          {!compact && p.waiting > 0 ? ` · 待批 ${p.waiting}` : ''}
          {!compact && p.failed + p.uncertain > 0 ? ` · 异常 ${p.failed + p.uncertain}` : ''}
        </span>
        <b className="text-[var(--ink)]">{p.percent}%</b>
      </div>
      <div className="track">
        <div style={{ width: p.percent + '%' }} />
      </div>
    </div>
  )
}

export function Overlay({
  title,
  subtitle,
  close,
  children,
  drawer = false,
  wide = false,
}: {
  title: string
  subtitle?: string
  close: () => void
  children: ReactNode
  drawer?: boolean
  wide?: boolean
}) {
  useEffect(() => {
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close()
    }
    window.addEventListener('keydown', esc)
    return () => window.removeEventListener('keydown', esc)
  }, [close])
  return (
    <div
      className={'overlay ' + (drawer ? 'drawer ' : '') + (wide ? 'wide ' : '')}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close()
      }}
    >
      <section role="dialog" aria-label={title} aria-modal="true">
        <div className="overlay-head">
          <div className="min-w-0">
            <h2 className="truncate">{title}</h2>
            {subtitle && <small className="block truncate">{subtitle}</small>}
          </div>
          <button className="icon" aria-label="关闭" onClick={close}>
            <UiIcon icon="lucide:x" size={16} />
          </button>
        </div>
        <div className="overlay-body">{children}</div>
      </section>
    </div>
  )
}

export function Evidence({ ids }: { ids: string[] }) {
  const { openTask } = useFleet()
  if (!ids.length) return null
  return (
    <div className="flex flex-wrap gap-2 mt-2.5">
      {ids.map((id, i) => (
        <button className="chip-link" key={id} onClick={() => openTask(id)}>
          <UiIcon icon="lucide:file-check-2" size={12} />
          证据 #{i + 1}
        </button>
      ))}
    </div>
  )
}

export function TaskDetail({ taskId, close }: { taskId: string; close: () => void }) {
  const { data: t, isLoading } = useData<TaskResult>('tasks/' + taskId)
  const { accounts, now, openAccount, notify } = useFleet()
  const acc = t ? accounts.find((a) => a.accountId === t.accountId) : undefined
  const confirmAbsent = useMutation({
    mutationFn: () => api('tasks/' + taskId + '/confirm-absent', {}),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['tasks/' + taskId] })
      void client.invalidateQueries({ queryKey: ['batches'] })
      void client.invalidateQueries({ queryKey: ['accounts'] })
      notify('已人工确认未送达，任务已重新排队')
    },
  })
  return (
    <Overlay title="任务证据" subtitle={t ? `ID · ${t.id}` : undefined} close={close}>
      {isLoading ? (
        <div className="well">正在加载任务详情…</div>
      ) : t ? (
        <div className="space-y-3.5">
          <div className="flex gap-3 items-center justify-between border border-[var(--hairline)] rounded-lg p-3 bg-[var(--surface-sunken)]">
            <div className="flex items-center gap-2.5 min-w-0">
              {acc && <MuseAvatar account={acc} now={now} size={36} />}
              <div className="min-w-0">
                {acc ? (
                  <button
                    className="link text-left font-semibold text-[var(--ink)]"
                    onClick={() => {
                      close()
                      openAccount(acc.accountId)
                    }}
                  >
                    {acc.name}
                  </button>
                ) : (
                  <strong>{t.accountId}</strong>
                )}
                <small className="block">{acc?.tags.join(' · ') || '未分组'}</small>
              </div>
            </div>
            <Badge state={t.execution} />
          </div>
          {t.execution === 'delivery_uncertain' && (
            <div
              className="well space-y-2"
              style={{ borderColor: 'var(--danger-border)', background: 'var(--danger-bg)' }}
            >
              <div
                className="flex items-center gap-1.5 text-xs font-semibold"
                style={{ color: 'var(--danger)' }}
              >
                <UiIcon icon="lucide:alert-octagon" size={14} />
                投递结果未确认（为防止重复执行已暂停自动重试）
              </div>
              <small className="block">
                请先在目标 Muse
                会话中核查是否收到该指令。仅在确认远端确实未收到时，点击下方按钮沿用原幂等键重新排队。
              </small>
              <button
                className="tiny-btn"
                style={{
                  color: 'var(--danger)',
                  borderColor: 'var(--danger-border)',
                  background: 'var(--danger-bg)',
                }}
                disabled={confirmAbsent.isPending}
                onClick={() => confirmAbsent.mutate()}
              >
                <UiIcon icon="lucide:rotate-ccw" size={12} />
                {confirmAbsent.isPending ? '处理中…' : '人工确认未送达并重新排队'}
              </button>
            </div>
          )}
          <div>
            <small className="block mb-1">任务指令</small>
            <div className="well font-medium text-[var(--ink)]">{t.instruction}</div>
          </div>
          <div>
            <small className="block mb-1">执行输出</small>
            <div className="well whitespace-pre-wrap">{t.result || '尚无结果'}</div>
          </div>
          {t.artifacts.length > 0 && (
            <div>
              <small className="block mb-1">产出文件 ({t.artifacts.length})</small>
              <div className="space-y-2">
                {t.artifacts.map((a) => (
                  <div className="well" key={a.id}>
                    <div className="flex items-center gap-1.5 font-medium text-[var(--ink)]">
                      <UiIcon icon="lucide:paperclip" size={13} />
                      {a.name}
                    </div>
                    <small className="block break-all mt-0.5">{a.path}</small>
                    <small className="block break-all font-mono text-[11px]">
                      SHA-256 · {a.checksum}
                    </small>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="well">未找到对应任务。</div>
      )}
    </Overlay>
  )
}
