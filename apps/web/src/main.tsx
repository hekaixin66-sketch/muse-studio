import '@fontsource/oxanium/500.css'
import '@fontsource/oxanium/600.css'
import '@fontsource/oxanium/700.css'
import '@fontsource/space-grotesk/400.css'
import '@fontsource/space-grotesk/500.css'
import '@fontsource/space-grotesk/600.css'
import '@fontsource/space-grotesk/700.css'
import '@fontsource/jetbrains-mono/400.css'
import '@fontsource/jetbrains-mono/500.css'
import '@fontsource/jetbrains-mono/600.css'
import '@fontsource/noto-sans-sc/400.css'
import '@fontsource/noto-sans-sc/500.css'
import '@fontsource/noto-sans-sc/700.css'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClientProvider } from '@tanstack/react-query'
import type { Account, Approval, Settings, SSEEvent } from '@muse/shared'
import {
  client,
  Context,
  TaskDetail,
  UiIcon,
  useData,
  type BatchDraft,
  type FleetFilter,
  type FleetPreset,
  type MuseMood,
  type Stream,
} from './common'
import { Overview } from './overview'
import { AccountDrawer, Wall } from './now'
import { Approvals, Batches, Today } from './views'
import { AssistantDock, CommandPalette, NewAccount, NewBatch, Preferences } from './panels'
import { PromptSkillHub } from './promptHub'
import { Network } from './network'
import './style.css'

const pages = [
  { label: '运行总览', icon: 'lucide:gauge' },
  { label: '舰队墙', icon: 'lucide:layout-grid' },
  { label: '批次任务', icon: 'lucide:kanban' },
  { label: '今日复盘', icon: 'lucide:calendar-days' },
  { label: '群聊互联', icon: 'lucide:network' },
  { label: '审批箱', icon: 'lucide:shield-check' },
]

function App() {
  const { data: accounts = [], error } = useData<Account[]>('accounts')
  const { data: approvals = [] } = useData<Approval[]>('approvals')
  const { data: settings } = useData<Settings>('settings')
  const [page, setPage] = useState(0)
  const [preset, setPreset] = useState<FleetPreset>('all')
  const [fleetGroup, setFleetGroup] = useState('')
  const [fleetMood, setFleetMood] = useState<MuseMood | ''>('')
  const [batch, setBatch] = useState('')
  const [task, setTask] = useState('')
  const [selected, setSelected] = useState<{ id: string; date?: string } | null>(null)
  const [modal, setModal] = useState<'' | 'new' | 'prefs' | 'account' | 'cmd' | 'prompts'>('')
  const [batchDraft, setBatchDraft] = useState<BatchDraft | undefined>(undefined)
  const [agentOpen, setAgentOpen] = useState(false)
  const [live, setLive] = useState(false)
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null)
  const [streams, setStreams] = useState<Record<string, Stream>>({})
  const [now, setNow] = useState(Date.now())
  const [notice, notify] = useState('')
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    try {
      const saved = localStorage.getItem('muse-studio-theme')
      return saved === 'light' || saved === 'dark' ? saved : 'dark'
    } catch {
      return 'dark'
    }
  })

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    try {
      localStorage.setItem('muse-studio-theme', theme)
    } catch {
      // ignore storage errors
    }
  }, [theme])

  const toggleTheme = useCallback(() => {
    document.documentElement.classList.add('theme-fade')
    setTheme((t) => (t === 'dark' ? 'light' : 'dark'))
    window.setTimeout(() => document.documentElement.classList.remove('theme-fade'), 220)
  }, [])

  const account = selected ? accounts.find((a) => a.accountId === selected.id) : undefined
  const pendingApprovalItems = approvals.filter((a) => a.status === 'pending').length

  useEffect(() => {
    const source = new EventSource('/api/events')
    source.onopen = () => {
      setLive(true)
      setLastSyncedAt(Date.now())
      void client.invalidateQueries()
    }
    source.onerror = () => setLive(false)
    source.onmessage = ({ data }) => {
      const event = JSON.parse(data) as SSEEvent
      setLastSyncedAt(Date.now())
      if (event.type === 'protocol_chat') {
        // Server-side background refresh / reconcile produced newer chat data:
        // invalidate both the Phase F bootstrap cache and legacy chat keys so
        // any open drawer picks it up immediately (no waiting for next poll).
        const accountId = event.accountId
        if (accountId) {
          void client.invalidateQueries({
            predicate: (q) => {
              if (q.queryKey[0] === 'protocol/chat-bootstrap' && q.queryKey[1] === accountId) {
                return true
              }
              const key = String(q.queryKey[0] ?? '')
              return (
                key === `accounts/${accountId}/protocol/chat` ||
                key.startsWith(`accounts/${accountId}/protocol/chat?`) ||
                key === `accounts/${accountId}/protocol/sessions`
              )
            },
          })
        }
        return
      }
      if (event.type === 'group_update') {
        // Multi-Muse group chat & collaborative run progress:
        // refresh the group roster and that group's message stream immediately.
        void client.invalidateQueries({ queryKey: ['groups'] })
        if (event.kind === 'deleted') {
          client.removeQueries({ queryKey: ['group-messages', event.groupId] })
        } else {
          void client.invalidateQueries({ queryKey: ['group-messages', event.groupId] })
        }
        return
      }
      if (event.type === 'snapshot') client.setQueryData(['accounts'], event.accounts)
      if (event.type === 'stream') setStreams((s) => ({ ...s, [event.accountId]: event }))
      if (event.type === 'refresh')
        void client.invalidateQueries({
          predicate: (q) => {
            const key = String(q.queryKey[0])
            // Properly match date-parameterized account timeline keys and recent events
            if (event.resource === 'daily')
              return (
                key.startsWith('activity') ||
                key.includes('/events') ||
                key.startsWith('events/recent')
              )
            if (event.resource === 'batches')
              return key.startsWith('tasks/') || key.startsWith('batches')
            return key === event.resource
          },
        })
    }
    // 2s cadence keeps relative timers accurate without re-rendering the app every second
    const tick = setInterval(() => setNow(Date.now()), 2000)
    const problem = (e: Event) => notify((e as CustomEvent).detail)
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setModal((m) => (m === 'cmd' ? '' : 'cmd'))
      }
    }
    window.addEventListener('problem', problem)
    window.addEventListener('keydown', onKey)
    return () => {
      clearInterval(tick)
      source.close()
      window.removeEventListener('problem', problem)
      window.removeEventListener('keydown', onKey)
    }
  }, [])

  useEffect(() => {
    if (notice) {
      const timer = setTimeout(() => notify(''), 3800)
      return () => clearTimeout(timer)
    }
  }, [notice])

  const openBatch = useCallback((id: string) => {
    setBatch(id)
    setPage(2)
  }, [])

  const openFleet = useCallback((opts?: FleetFilter) => {
    setPreset(opts?.preset ?? 'all')
    setFleetGroup(opts?.group ?? '')
    setFleetMood(opts?.mood ?? '')
    setPage(1)
  }, [])

  const openNewBatch = useCallback((draft?: BatchDraft) => {
    setBatchDraft(draft)
    setModal('new')
  }, [])

  const openAccount = useCallback((id: string, date?: string) => setSelected({ id, date }), [])
  const openTask = useCallback((id: string) => setTask(id), [])
  const openBatches = useCallback(() => setPage(2), [])
  const openApprovals = useCallback(() => setPage(5), [])
  const openToday = useCallback(() => setPage(3), [])
  const openOverview = useCallback(() => setPage(0), [])
  const openNewAccount = useCallback(() => setModal('account'), [])
  const openCommand = useCallback(() => setModal('cmd'), [])
  const resetFleetFilter = useCallback(() => {
    setPreset('all')
    setFleetGroup('')
    setFleetMood('')
  }, [])

  const contextValue = useMemo(
    () => ({
      settings,
      accounts,
      now,
      live,
      lastSyncedAt,
      streams,
      theme,
      toggleTheme,
      notify,
      openAccount,
      openTask,
      openBatch,
      openBatches,
      openFleet,
      openApprovals,
      openToday,
      openOverview,
      openNewBatch,
      openNewAccount,
      openCommand,
    }),
    [
      settings,
      accounts,
      now,
      live,
      lastSyncedAt,
      streams,
      theme,
      toggleTheme,
      notify,
      openAccount,
      openTask,
      openBatch,
      openBatches,
      openFleet,
      openApprovals,
      openToday,
      openOverview,
      openNewBatch,
      openNewAccount,
      openCommand,
    ],
  )

  const shortcutHint =
    typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform) ? '⌘K' : 'Ctrl+K'
  const contextLabel =
    page === 2 && batch ? `批次 ${batch.slice(0, 8)}` : pages[page]?.label ?? '全局'

  return (
    <Context.Provider value={contextValue}>
      <header>
        <button className="brand" onClick={() => setPage(0)}>
          <span className="brand-mark" aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 18 18" fill="none">
              <path
                d="M2.2 14.5V3.5H5.2L9 9.2L12.8 3.5H15.8V14.5H13.1V7.7L9.6 12.9H8.4L4.9 7.7V14.5H2.2Z"
                fill="currentColor"
              />
            </svg>
          </span>
          MUSE
          <span className="brand-meta">OS // STUDIO</span>
        </button>

        <nav>
          {pages.map(({ label, icon }, i) => (
            <button
              className={page === i ? 'current' : ''}
              key={label}
              onClick={() => {
                setPage(i)
                if (i !== 1) {
                  setPreset('all')
                  setFleetGroup('')
                  setFleetMood('')
                }
              }}
            >
              <span className="nav-idx" aria-hidden="true">
                0{i + 1}
              </span>
              <UiIcon icon={icon} size={14} />
              {label}
              {i === 5 && pendingApprovalItems > 0 && <em>{pendingApprovalItems}</em>}
            </button>
          ))}
        </nav>

        <div className="actions">
          <button
            className="cmd-trigger"
            aria-label="命令面板"
            onClick={() => setModal('cmd')}
          >
            <UiIcon icon="lucide:search" size={13} />
            <span className="hidden md:inline">搜索</span>
            <kbd>{shortcutHint}</kbd>
          </button>

          <span className={'signal ' + (live ? 'online' : '')}>
            <i />
            {live ? '实时连接' : '重连中'}
          </span>

          <button
            className="theme-toggle"
            aria-label="切换黑白主题"
            title={theme === 'dark' ? '切换到极白机能主题' : '切换到暗夜黑曜主题'}
            onClick={toggleTheme}
          >
            <UiIcon icon={theme === 'dark' ? 'lucide:sun' : 'lucide:moon'} size={13} />
            <span>{theme === 'dark' ? '黑曜' : '极白'}</span>
          </button>

          <button
            className="theme-toggle"
            aria-label="提示词注入与技能库"
            title="一键提示词注入与 Agent Skills 技能库"
            onClick={() => setModal('prompts')}
          >
            <UiIcon icon="lucide:sparkles" size={13} />
            <span className="hidden sm:inline">提示词</span>
          </button>

          <button className="primary" onClick={() => openNewBatch()}>
            <UiIcon icon="lucide:plus" size={14} />
            新建批次
          </button>

          <button
            className="icon"
            aria-label="设置"
            disabled={!settings}
            onClick={() => setModal('prefs')}
          >
            <UiIcon icon="lucide:sliders-horizontal" size={16} />
          </button>
        </div>
      </header>

      <div className={'workspace ' + (agentOpen ? 'agent-open' : 'dock-mode')}>
        <main key={page}>
          {error && <div className="well mb-3">无法读取本机服务，请检查连接。</div>}
          {!live && lastSyncedAt && (
            <div className="stale-banner mb-3">
              <UiIcon icon="lucide:wifi-off" size={13} />
              实时推送已断开，当前显示的数据可能已过时，正在自动重连…
            </div>
          )}

          {page === 0 ? (
            <Overview />
          ) : page === 1 ? (
            <Wall
              preset={preset}
              initialGroup={fleetGroup}
              initialMood={fleetMood}
              reset={resetFleetFilter}
            />
          ) : page === 2 ? (
            <Batches selected={batch} select={setBatch} />
          ) : page === 3 ? (
            <Today />
          ) : page === 4 ? (
            <Network />
          ) : (
            <Approvals />
          )}
        </main>

        <AssistantDock
          expanded={agentOpen}
          setExpanded={setAgentOpen}
          batchId={page === 2 ? batch || undefined : undefined}
          contextLabel={contextLabel}
          openPromptHub={() => setModal('prompts')}
        />
      </div>

      {modal === 'cmd' && <CommandPalette close={() => setModal('')} />}
      {modal === 'prompts' && <PromptSkillHub close={() => setModal('')} />}
      {modal === 'new' && (
        <NewBatch
          draft={batchDraft}
          close={() => {
            setModal('')
            setBatchDraft(undefined)
          }}
        />
      )}
      {modal === 'account' && <NewAccount close={() => setModal('')} />}
      {modal === 'prefs' && settings && (
        <Preferences settings={settings} close={() => setModal('')} />
      )}
      {account && (
        <AccountDrawer
          key={account.accountId}
          a={account}
          initialDate={selected?.date}
          close={() => setSelected(null)}
        />
      )}
      {task && <TaskDetail taskId={task} close={() => setTask('')} />}
      {notice && (
        <div role="alert" className="notice">
          {notice}
        </div>
      )}
    </Context.Provider>
  )
}

createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={client}>
    <App />
  </QueryClientProvider>,
)
