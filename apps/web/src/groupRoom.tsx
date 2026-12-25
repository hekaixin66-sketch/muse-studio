import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import type { GroupMember } from '@muse/shared'
import type { RoomDraft, PhaseIGroup, PhaseIGroupMessage } from './api'
import {
  abortGroupRun,
  groupExportUrl,
  listGroupMessages,
  retryGroupMessage,
  sendGroupMessage,
  updateGroup,
} from './api'
import {
  AttachmentStrip,
  client,
  clock,
  copyToClipboard,
  duration,
  formatBytes,
  UiIcon,
  useAttachments,
  useFleet,
} from './common'
import { MarkdownView } from './markdown'
import {
  buildSendPayload,
  completeMention,
  deriveStreamItems,
  detectMentionQuery,
  distinctRounds,
  DRIVER_META,
  effectiveDraftMode,
  effectiveDraftRounds,
  filterRoomMessages,
  GROUP_MODES,
  groupKeys,
  mentionCandidates,
  modeLabel,
  progressPercent,
  removeMentionToken,
  resolveRunProgress,
  runElapsedSeconds,
  shouldShowRoundBar,
  sortedMembers,
  thinkingMembers,
  type GroupAdminTab,
  type MentionQuery,
} from './groupModel'

export interface GroupRoomProps {
  group: PhaseIGroup
  draft: RoomDraft
  onDraftChange: (patch: Partial<RoomDraft>) => void
  panelOpen: boolean
  onTogglePanel: () => void
  onOpenAdmin: (tab: GroupAdminTab) => void
  onBack: () => void
  notify: (message: string) => void
}

export function GroupRoom({
  group,
  draft,
  onDraftChange,
  panelOpen,
  onTogglePanel,
  onOpenAdmin,
  onBack,
  notify,
}: GroupRoomProps) {
  const { settings, now } = useFleet()
  const [keyword, setKeyword] = useState('')
  const [roundFocus, setRoundFocus] = useState<number | null>(null)
  const [sending, setSending] = useState(false)
  const [aborting, setAborting] = useState(false)
  const [retryingId, setRetryingId] = useState('')
  const [restoring, setRestoring] = useState(false)
  const [mention, setMention] = useState<MentionQuery | null>(null)
  const [activeCandidate, setActiveCandidate] = useState(0)
  const [atBottom, setAtBottom] = useState(true)
  const [hasNew, setHasNew] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const streamRef = useRef<HTMLDivElement>(null)
  const atBottomRef = useRef(true)
  const prevCountRef = useRef(0)
  const { attachments, uploading, addFiles, removeAttachment, clearAttachments } = useAttachments(notify)

  const running = Boolean(group.activeRunId)
  const archived = Boolean(group.archivedAt)
  const members = useMemo(() => sortedMembers(group), [group])
  const memberById = useMemo(
    () => new Map(members.map((member) => [member.accountId, member])),
    [members],
  )

  const messagesQuery = useQuery<PhaseIGroupMessage[]>({
    queryKey: groupKeys.messages(group.id),
    queryFn: () => listGroupMessages(group.id, { limit: 200 }),
    refetchInterval: running ? 2000 : false,
    staleTime: 1000,
  })
  const messages = messagesQuery.data ?? []

  const progress = useMemo(() => resolveRunProgress(group, messages), [group, messages])
  const pct = progress ? progressPercent(progress) : 0
  const rounds = useMemo(() => distinctRounds(messages), [messages])
  const showRoundBar = shouldShowRoundBar(group, rounds)
  const effectiveRound = showRoundBar ? roundFocus : null
  const visibleMessages = useMemo(
    () => filterRoomMessages(messages, { q: keyword, round: effectiveRound }),
    [messages, keyword, effectiveRound],
  )
  const streamItems = useMemo(() => deriveStreamItems(visibleMessages), [visibleMessages])
  const ghosts = useMemo(() => thinkingMembers(group), [group])
  const effectiveMode = effectiveDraftMode(group, draft)
  const effectiveRounds = effectiveDraftRounds(group, draft)
  const emptyFiltered = messages.length > 0 && visibleMessages.length === 0

  const candidates = useMemo(
    () =>
      mention
        ? mentionCandidates(
            members.map((member) => ({
              accountId: member.accountId,
              accountName: member.accountName,
              role: member.role,
            })),
            mention.query,
          )
        : [],
    [mention, members],
  )
  const mentionOpen = Boolean(mention) && candidates.length > 0 && !archived

  // Reset transient stream focus when the group changes or a focused round vanishes.
  useEffect(() => {
    if (roundFocus !== null && !rounds.includes(roundFocus)) setRoundFocus(null)
  }, [rounds, roundFocus])

  // Distance-from-bottom scroll anchoring: follow only when the user is near the bottom.
  useLayoutEffect(() => {
    const el = streamRef.current
    if (!el) return
    const previous = prevCountRef.current
    prevCountRef.current = messages.length
    if (previous === 0) {
      el.scrollTop = el.scrollHeight
      atBottomRef.current = true
      setAtBottom(true)
      setHasNew(false)
      return
    }
    if (atBottomRef.current) {
      el.scrollTop = el.scrollHeight
      setHasNew(false)
    } else if (messages.length > previous) {
      setHasNew(true)
    }
  }, [messages.length])

  useEffect(() => {
    setHasNew(false)
  }, [roundFocus, keyword])

  const scrollToBottom = () => {
    const el = streamRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
    atBottomRef.current = true
    setAtBottom(true)
    setHasNew(false)
  }

  const onStreamScroll = () => {
    const el = streamRef.current
    if (!el) return
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 80
    atBottomRef.current = nearBottom
    setAtBottom(nearBottom)
    if (nearBottom) setHasNew(false)
  }

  /* --- composer handlers --- */

  const refreshMention = (value: string, caret: number | null) => {
    const hit = detectMentionQuery(value, caret ?? value.length)
    setMention(hit)
    setActiveCandidate(0)
  }

  const handleTextChange = (event: ChangeEvent<HTMLTextAreaElement>) => {
    const value = event.target.value
    onDraftChange({ text: value })
    refreshMention(value, event.target.selectionStart)
  }

  const pickMention = (member: { accountId: string; accountName: string }) => {
    if (!mention) return
    const next = completeMention(draft.text, mention, member.accountName)
    onDraftChange({
      text: next.text,
      mentions: draft.mentions.includes(member.accountId)
        ? draft.mentions
        : [...draft.mentions, member.accountId],
    })
    setMention(null)
    const caret = next.caret
    window.requestAnimationFrame(() => {
      const el = textareaRef.current
      if (!el) return
      el.focus()
      el.setSelectionRange(caret, caret)
    })
  }

  const toggleMentionChip = (member: GroupMember) => {
    if (draft.mentions.includes(member.accountId)) {
      onDraftChange({
        mentions: draft.mentions.filter((id) => id !== member.accountId),
        text: removeMentionToken(draft.text, member.accountName),
      })
    } else {
      onDraftChange({ mentions: [...draft.mentions, member.accountId] })
    }
  }

  const handleTextKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    // Never hijack Enter while an IME composition session is active (Chinese input).
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (mentionOpen) {
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        setActiveCandidate((index) => (index + 1) % candidates.length)
        return
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        setActiveCandidate((index) => (index - 1 + candidates.length) % candidates.length)
        return
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault()
        const chosen = candidates[Math.min(activeCandidate, candidates.length - 1)]
        if (chosen) pickMention(chosen)
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        setMention(null)
        return
      }
    }
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault()
      void send()
    }
  }

  const invalidateRoom = async () => {
    await Promise.all([
      client.invalidateQueries({ queryKey: groupKeys.all }),
      client.invalidateQueries({ queryKey: groupKeys.one(group.id) }),
      client.invalidateQueries({ queryKey: groupKeys.messages(group.id) }),
    ])
  }

  const send = async () => {
    if (archived) return
    if (running) {
      notify('协作运行中，请等待完成或先停止协作')
      return
    }
    const content = draft.text.trim()
    if (!content && !attachments.length) {
      notify('请输入群聊消息或添加附件')
      return
    }
    if (sending || uploading) return
    setSending(true)
    try {
      await sendGroupMessage(
        group.id,
        buildSendPayload(
          group,
          draft,
          attachments.map((item) => item.id),
        ),
      )
      onDraftChange({ text: '', mentions: [] })
      clearAttachments()
      setMention(null)
      atBottomRef.current = true
      setAtBottom(true)
      await invalidateRoom()
    } catch (error) {
      notify(error instanceof Error ? error.message : '发送失败')
    } finally {
      setSending(false)
    }
  }

  const abort = async () => {
    if (aborting) return
    setAborting(true)
    try {
      const result = await abortGroupRun(group.id)
      notify(result.aborted ? '已停止本次协作' : '当前没有运行中的协作')
      await invalidateRoom()
    } catch (error) {
      notify(error instanceof Error ? error.message : '停止协作失败')
    } finally {
      setAborting(false)
    }
  }

  const retry = async (message: PhaseIGroupMessage) => {
    if (running || archived || retryingId) return
    setRetryingId(message.id)
    try {
      await retryGroupMessage(group.id, message.id)
      notify(`已重新发起 ${message.senderName} 的回复`)
      await invalidateRoom()
    } catch (error) {
      notify(error instanceof Error ? error.message : '重试失败')
    } finally {
      setRetryingId('')
    }
  }

  const restoreArchived = async () => {
    if (restoring) return
    setRestoring(true)
    try {
      const updated = await updateGroup(group.id, { archived: false })
      client.setQueryData(groupKeys.one(group.id), updated)
      await invalidateRoom()
      notify('群聊已恢复，可继续发送消息')
    } catch (error) {
      notify(error instanceof Error ? error.message : '恢复群聊失败')
    } finally {
      setRestoring(false)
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
    <section
      className={'net-card grp-room' + (archived ? ' archived' : '')}
      aria-label={`协作室 ${group.name}`}
    >
      <div className="grp-room-head">
        <div className="grp-room-head-main">
          <button type="button" className="tiny-btn grp-back" onClick={onBack}>
            <UiIcon icon="lucide:arrow-left" size={12} /> 群聊
          </button>
          <div className="grp-room-title">
            <div>
              <h2>{group.name}</h2>
              {group.pinned && <span className="net-chip">PIN</span>}
              <span className="net-chip">{DRIVER_META[group.driver]?.label ?? group.driver}</span>
              <span className="net-chip">{modeLabel(group.mode, group.maxRounds)}</span>
              {running && (
                <span className="net-chip live">
                  <i className="grp-dot" /> 协作运行中
                </span>
              )}
              {archived && <span className="net-chip">已归档 · 只读</span>}
            </div>
            {group.description && <small className="grp-desc">{group.description}</small>}
          </div>
        </div>
        <div className="grp-room-actions">
          {running && (
            <button type="button" className="tiny-btn danger-mini" disabled={aborting} onClick={abort}>
              <UiIcon icon="lucide:square" size={11} /> {aborting ? '停止中…' : '停止协作'}
            </button>
          )}
          <button type="button" className="tiny-btn" onClick={exportMarkdown}>
            <UiIcon icon="lucide:download" size={12} /> 导出 .md
          </button>
          <button
            type="button"
            className={'tiny-btn grp-panel-toggle' + (panelOpen ? ' active' : '')}
            aria-expanded={panelOpen}
            aria-controls="group-admin-panel"
            onClick={onTogglePanel}
          >
            <UiIcon icon="lucide:panel-right" size={12} /> 群管理
          </button>
        </div>
      </div>

      {running && progress && (
        <div className="grp-progress" role="group" aria-label="协作运行进度">
          <div className="grp-progress-info">
            <span className="net-kicker">
              {progress.mode === 'relay' ? 'RELAY' : 'BROADCAST'} · RUN{' '}
              {progress.runId.slice(0, 8).toUpperCase()}
            </span>
            <span className="grp-progress-stats">
              {progress.mode === 'relay' && (
                <>
                  第 {Math.min(progress.currentRound, progress.rounds)} / {progress.rounds} 轮 ·{' '}
                </>
              )}
              已完成 {progress.completed}
              {progress.failed > 0 ? ` · 失败 ${progress.failed}` : ''} / {progress.totalTurns} 回合
              {' · '}耗时 {duration(runElapsedSeconds(progress, now))}
            </span>
          </div>
          <div
            className="grp-progress-track"
            role="progressbar"
            aria-label="协作进度"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={pct}
            aria-valuetext={`${pct}% · 已完成 ${progress.completed}/${progress.totalTurns}`}
          >
            <div className="grp-progress-fill" style={{ width: `${pct}%` }} />
          </div>
        </div>
      )}

      <div className="grp-member-bar">
        <span className="net-kicker">@提及</span>
        <div className="grp-members">
          {members.map((member) => {
            const mentioned = draft.mentions.includes(member.accountId)
            const status = member.status ?? 'idle'
            return (
              <button
                key={member.accountId}
                type="button"
                className={'grp-member status-' + status + (mentioned ? ' mentioned' : '')}
                aria-pressed={mentioned}
                title={`${member.role} · ${
                  status === 'thinking'
                    ? '思考中'
                    : status === 'done'
                      ? '已响应'
                      : status === 'error'
                        ? '异常'
                        : '待命'
                } · 点击 @提及`}
                onClick={() => toggleMentionChip(member)}
              >
                <span className="grp-dot" />
                <span>{member.accountName}</span>
                <span className="grp-member-role">{member.role}</span>
                {status === 'thinking' && <UiIcon icon="lucide:loader-2" size={11} className="spin" />}
              </button>
            )
          })}
          <button
            type="button"
            className={'grp-member grp-all' + (draft.mentions.length === 0 ? ' mentioned' : '')}
            aria-pressed={draft.mentions.length === 0}
            title="不指定单人即 @所有人"
            onClick={() => onDraftChange({ mentions: [] })}
          >
            <UiIcon icon="lucide:users" size={12} /> @所有人
          </button>
        </div>
        <button type="button" className="tiny-btn grp-manage-btn" onClick={() => onOpenAdmin('members')}>
          <UiIcon icon="lucide:sliders-horizontal" size={12} /> 管理成员
        </button>
      </div>

      {(showRoundBar || messages.length > 0) && (
        <div className="grp-stream-tools">
          {showRoundBar && (
            <div className="grp-round-bar" role="group" aria-label="轮次聚焦">
              <span className="net-kicker">轮次聚焦</span>
              <button
                type="button"
                className={'filter-pill' + (roundFocus === null ? ' active' : '')}
                aria-pressed={roundFocus === null}
                onClick={() => setRoundFocus(null)}
              >
                全部
              </button>
              {rounds.map((round) => (
                <button
                  type="button"
                  key={round}
                  className={'filter-pill' + (roundFocus === round ? ' active' : '')}
                  aria-pressed={roundFocus === round}
                  onClick={() => setRoundFocus(round)}
                >
                  第 {round} 轮
                </button>
              ))}
            </div>
          )}
          <div className="grp-keyword">
            <UiIcon icon="lucide:search" size={13} />
            <input
              aria-label="过滤消息关键词"
              placeholder="按关键词过滤消息…"
              value={keyword}
              onChange={(event) => setKeyword(event.target.value)}
            />
            {keyword && (
              <button
                type="button"
                className="grp-keyword-clear"
                aria-label="清除关键词"
                onClick={() => setKeyword('')}
              >
                <UiIcon icon="lucide:x" size={11} />
              </button>
            )}
          </div>
        </div>
      )}

      <div className="grp-stream-wrap">
        <div
          className="grp-stream"
          ref={streamRef}
          onScroll={onStreamScroll}
          aria-label="群聊消息流"
          aria-live="polite"
        >
          {messagesQuery.isLoading ? (
            <div className="grp-stream-empty">
              <UiIcon icon="lucide:loader-2" size={14} className="spin" /> 正在读取群聊消息…
            </div>
          ) : messages.length === 0 ? (
            <div className="grp-stream-empty">
              <strong>{group.name}</strong>
              <br />
              还没有消息。发出第一条任务，让 {group.members.length} 位 Muse 开始协作。
            </div>
          ) : emptyFiltered ? (
            <div className="grp-stream-empty">
              {effectiveRound !== null ? `第 ${effectiveRound} 轮` : ''}
              {effectiveRound !== null && keyword.trim() ? ' · ' : ''}
              {keyword.trim() ? `关键词「${keyword.trim()}」` : ''}
              没有匹配的消息。
              <br />
              <button
                type="button"
                className="tiny-btn"
                style={{ marginTop: 8 }}
                onClick={() => {
                  setKeyword('')
                  setRoundFocus(null)
                }}
              >
                清除过滤条件
              </button>
            </div>
          ) : (
            streamItems.map((item) => {
              if (item.type === 'divider') {
                return (
                  <div
                    key={item.key}
                    className="grp-run-divider"
                    role="separator"
                    aria-label={item.label}
                  >
                    <span>{item.label}</span>
                    {item.sub && <small>{item.sub}</small>}
                  </div>
                )
              }
              const message = item.message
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
                (id) => memberById.get(id)?.accountName ?? id,
              )
              return (
                <div
                  key={message.id}
                  className={
                    'grp-msg ' +
                    message.senderType +
                    (message.status === 'failed' ? ' failed' : '') +
                    (message.retryOf ? ' retried' : '')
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
                      {message.retryOf && <span className="net-chip live">重试</span>}
                      {message.status === 'failed' && <span className="net-chip danger">失败</span>}
                      {message.status === 'pending' && <span className="net-chip">生成中</span>}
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
                        {message.attachments.map((file) => (
                          <a
                            key={file.id}
                            className="grp-file"
                            href={'/api/uploads/' + encodeURIComponent(file.id) + '/content'}
                            target="_blank"
                            rel="noreferrer"
                          >
                            <UiIcon
                              icon={file.kind === 'image' ? 'lucide:image' : 'lucide:file-text'}
                              size={12}
                            />
                            <span>{file.filename}</span>
                            <small>{formatBytes(file.size)}</small>
                          </a>
                        ))}
                      </div>
                    ) : null}
                    {message.status === 'failed' && (
                      <div className="grp-fail-actions">
                        <button
                          type="button"
                          className="tiny-btn"
                          onClick={() =>
                            void copyToClipboard(message.content || '未知错误', notify, '已复制错误信息')
                          }
                        >
                          <UiIcon icon="lucide:copy" size={11} /> 复制错误
                        </button>
                        <button
                          type="button"
                          className="tiny-btn danger-mini"
                          disabled={running || archived || retryingId === message.id}
                          title={
                            archived ? '已归档群聊不可重试' : running ? '协作运行中不可重试' : undefined
                          }
                          onClick={() => void retry(message)}
                        >
                          <UiIcon icon="lucide:rotate-ccw" size={11} />{' '}
                          {retryingId === message.id ? '重试中…' : '重试'}
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              )
            })
          )}

          {running &&
            ghosts.map((member) => (
              <div key={'ghost-' + member.accountId} className="grp-msg muse ghost">
                <div className="grp-msg-avatar" aria-hidden="true">
                  {member.accountName.slice(0, 1)}
                </div>
                <div className="grp-msg-main">
                  <div className="grp-msg-meta">
                    <strong>{member.accountName}</strong>
                    {member.role && <span className="net-chip">{member.role}</span>}
                    <span>思考中</span>
                  </div>
                  <div className="grp-ghost-line" aria-label={`${member.accountName} 正在思考`}>
                    <i />
                    <i />
                    <i />
                    <span>正在思考…</span>
                  </div>
                </div>
              </div>
            ))}
        </div>

        {hasNew && !atBottom && (
          <button type="button" className="grp-new-msg" onClick={scrollToBottom}>
            <UiIcon icon="lucide:arrow-down" size={12} /> 有新消息
          </button>
        )}
      </div>

      {archived ? (
        <div className="grp-archived-banner" role="status">
          <UiIcon icon="lucide:archive" size={15} />
          <div className="min-w-0">
            <strong>该群聊已归档（只读）</strong>
            <small>历史消息仍可查看与导出；恢复群聊后可继续发送消息与发起协作。</small>
          </div>
          <button
            type="button"
            className="tiny-btn primary-mini"
            disabled={restoring}
            onClick={() => void restoreArchived()}
          >
            <UiIcon icon="lucide:archive-restore" size={12} /> {restoring ? '恢复中…' : '恢复群聊'}
          </button>
        </div>
      ) : (
        <div className="grp-composer">
          {running && (
            <div className="grp-run-banner">
              <UiIcon icon="lucide:loader-2" size={13} className="spin" />
              <span>
                协作运行中，成员正在并行或接力产出；可继续编辑草稿，等待完成或点击「停止协作」中止。
              </span>
            </div>
          )}
          <AttachmentStrip attachments={attachments} onRemove={removeAttachment} />
          <div className="grp-composer-input">
            {mentionOpen && (
              <div
                className="grp-mention-pop"
                role="listbox"
                aria-label="提及成员"
                id="grp-mention-listbox"
              >
                {candidates.map((candidate, index) => (
                  <button
                    type="button"
                    role="option"
                    aria-selected={index === activeCandidate}
                    key={candidate.accountId}
                    className={'grp-mention-opt' + (index === activeCandidate ? ' active' : '')}
                    onMouseDown={(event) => {
                      event.preventDefault()
                      pickMention(candidate)
                    }}
                  >
                    <span className="grp-dot" />
                    <strong>{candidate.accountName}</strong>
                    <small>{candidate.role}</small>
                    {draft.mentions.includes(candidate.accountId) && (
                      <UiIcon icon="lucide:check" size={11} />
                    )}
                  </button>
                ))}
              </div>
            )}
            <textarea
              ref={textareaRef}
              rows={3}
              value={draft.text}
              aria-label="群聊消息输入框"
              aria-autocomplete="list"
              aria-expanded={mentionOpen}
              aria-controls={mentionOpen ? 'grp-mention-listbox' : undefined}
              placeholder="向群里的 Muse 发消息，输入 @ 提及成员，Ctrl/⌘ + Enter 发送…"
              onChange={handleTextChange}
              onClick={(event) =>
                refreshMention(event.currentTarget.value, event.currentTarget.selectionStart)
              }
              onKeyDown={handleTextKeyDown}
              onBlur={() => setMention(null)}
            />
          </div>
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
              <div className="grp-seg" role="group" aria-label="协同模式（按次覆盖）">
                <button
                  type="button"
                  className={draft.mode === 'auto' ? 'active' : ''}
                  aria-pressed={draft.mode === 'auto'}
                  aria-label="模式跟随群默认"
                  title={`跟随群默认：${modeLabel(group.mode, group.maxRounds)}`}
                  onClick={() => onDraftChange({ mode: 'auto' })}
                >
                  跟随群默认
                </button>
                {GROUP_MODES.map((mode) => (
                  <button
                    type="button"
                    key={mode.key}
                    className={draft.mode === mode.key ? 'active' : ''}
                    aria-pressed={draft.mode === mode.key}
                    onClick={() => onDraftChange({ mode: mode.key })}
                  >
                    {mode.short}
                  </button>
                ))}
              </div>
              {effectiveMode === 'relay' && (
                <div className="grp-seg" role="group" aria-label="接力轮次（按次覆盖）">
                  <button
                    type="button"
                    className={draft.rounds === 0 ? 'active' : ''}
                    aria-pressed={draft.rounds === 0}
                    aria-label="轮次跟随群默认"
                    title={`跟随群默认：${group.maxRounds} 轮`}
                    onClick={() => onDraftChange({ rounds: 0 })}
                  >
                    跟随群默认
                  </button>
                  {[1, 2, 3].map((round) => (
                    <button
                      type="button"
                      key={round}
                      className={draft.rounds === round ? 'active' : ''}
                      aria-pressed={draft.rounds === round}
                      onClick={() => onDraftChange({ rounds: round as 1 | 2 | 3 })}
                    >
                      {round} 轮
                    </button>
                  ))}
                </div>
              )}
            </div>
            <div className="grp-composer-right">
              <span className="grp-mention-hint">
                {draft.mentions.length ? `仅 @ ${draft.mentions.length} 位成员` : '@所有人'} ·{' '}
                {effectiveMode === 'relay' ? `接力 ${effectiveRounds} 轮` : '广播'}
              </span>
              <button
                type="button"
                className="primary"
                disabled={running || sending || uploading || (!draft.text.trim() && !attachments.length)}
                title={running ? '协作运行中，暂不可发送' : undefined}
                onClick={() => void send()}
              >
                <UiIcon icon="lucide:send" size={13} /> {sending ? '发送中…' : '发送'}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  )
}
