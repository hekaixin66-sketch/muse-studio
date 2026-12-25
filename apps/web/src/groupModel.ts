/**
 * Phase I — Pure domain helpers for the Groups workspace.
 *
 * Everything in this module is side-effect free (no React, no DOM, no fetch) so
 * it can be unit-reasoned about and shared between `groups.tsx`,
 * `groupRoom.tsx`, `groupAdmin.tsx` and `peers.tsx`.
 */
import type { Account, DriverKind, GroupMember, GroupMode, PeerAutoMeshPairResult } from '@muse/shared'
import type {
  GroupAdminTab,
  GroupMemberDraft,
  GroupMessageQuery,
  GroupPeerEdge,
  GroupPeerEdgeStatus,
  GroupPeersMatrix,
  GroupRunProgress,
  GroupsIntent,
  GroupView,
  NetworkIntent,
  NewGroupSeed,
  PhaseICreateMuseGroupRequest,
  PhaseIGroup,
  PhaseIGroupMessage,
  PhaseIUpdateMuseGroupRequest,
  RoomDraft,
} from './api'

export type { GroupAdminTab, GroupsIntent, GroupView, NetworkIntent, NewGroupSeed, RoomDraft }

/* ---------------------------------------------------------------------------- *
 * Constants & metadata
 * ---------------------------------------------------------------------------- */

export const DRIVER_META: Record<DriverKind, { label: string; short: string }> = {
  mock: { label: '模拟 Mock', short: 'MOCK' },
  protocol: { label: '直连 Protocol', short: 'PROTO' },
  connector: { label: '连接器 Connector', short: 'CONN' },
}

export const GROUP_MODES: Array<{
  key: GroupMode
  label: string
  short: string
  hint: string
}> = [
  {
    key: 'broadcast',
    label: '并发广播',
    short: '广播',
    hint: '所有目标成员同时响应，各自从自身角色视角给出结论。',
  },
  {
    key: 'relay',
    label: '接力圆桌',
    short: '接力',
    hint: '按成员顺序依次发言，后一位会读到前序成员的产出并继续推进。',
  },
]

export const ROLE_PRESETS: Array<{ name: string; icon: string; roles: string[] }> = [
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

export const ROLE_OPTIONS = [
  '调研专家',
  '数据分析',
  '产品经理',
  '设计师',
  '主笔文案',
  '编辑评审',
  '调研编辑',
  '全栈开发',
  '架构师',
  '后端开发',
  '前端开发',
  '测试红队',
  '红队评审',
  '质量审查',
  '协作者',
]

export const GROUP_MEMBERS_MIN = 2
export const GROUP_MEMBERS_MAX = 12
export const GROUP_RULES_MAX = 2000
export const GROUP_HISTORY_DEFAULT = 8
export const GROUP_HISTORY_MIN = 0
export const GROUP_HISTORY_MAX = 30
export const GROUP_NAME_MAX = 60
export const GROUP_DESCRIPTION_MAX = 240

export const EDGE_STATUS_META: Record<
  GroupPeerEdgeStatus,
  { label: string; tone: 'ok' | 'warn' | 'danger' | 'muted' }
> = {
  connected: { label: '已互联', tone: 'ok' },
  disconnected: { label: '未互联', tone: 'muted' },
  pending: { label: '待确认', tone: 'warn' },
  offline: { label: '离线', tone: 'muted' },
  unsupported: { label: '不支持', tone: 'muted' },
  error: { label: '异常', tone: 'danger' },
}

export const PAIR_STATUS_META: Record<
  PeerAutoMeshPairResult['status'],
  { label: string; tone: 'ok' | 'warn' | 'danger' }
> = {
  already_connected: { label: '已互联', tone: 'ok' },
  connected: { label: '已连通', tone: 'ok' },
  pending_confirmation: { label: '待确认', tone: 'warn' },
  pending_accept: { label: '待接受', tone: 'warn' },
  failed: { label: '失败', tone: 'danger' },
}

/* ---------------------------------------------------------------------------- *
 * Query keys — one source of truth shared by pages, admin panel and SSE.
 * ---------------------------------------------------------------------------- */

export const groupKeys = {
  all: ['groups'] as const,
  one: (id: string) => ['group', id] as const,
  messages: (id: string) => ['group-messages', id] as const,
  peers: (id: string) => ['group-peers', id] as const,
}

export const DEFAULT_ROOM_DRAFT: RoomDraft = Object.freeze({
  text: '',
  mentions: [],
  mode: 'auto',
  rounds: 0,
}) as RoomDraft

export function resetRoomDraft(): RoomDraft {
  return { text: '', mentions: [], mode: 'auto', rounds: 0 }
}

/* ---------------------------------------------------------------------------- *
 * Group list derivation (stats / filter / sort / roles)
 * ---------------------------------------------------------------------------- */

export function isGroupRunning(group: PhaseIGroup): boolean {
  return Boolean(group.activeRunId)
}

export function isGroupArchived(group: PhaseIGroup): boolean {
  return Boolean(group.archivedAt)
}

export function isGroupPinned(group: PhaseIGroup): boolean {
  return Boolean(group.pinned)
}

export function groupActivityAt(group: PhaseIGroup): string {
  return group.lastMessageAt ?? group.updatedAt ?? group.createdAt
}

export function sortedMembers(
  group: Pick<PhaseIGroup, 'members'> | { members: GroupMember[] },
): GroupMember[] {
  return [...group.members].sort((a, b) => a.orderIndex - b.orderIndex)
}

export interface GroupStats {
  active: number
  running: number
  seats: number
  messages: number
}

/** Flat stats strip figures. Archived groups are ALWAYS excluded from all figures. */
export function computeGroupStats(groups: PhaseIGroup[]): GroupStats {
  const live = groups.filter((group) => !isGroupArchived(group))
  return {
    active: live.length,
    running: live.filter(isGroupRunning).length,
    seats: live.reduce((sum, group) => sum + group.members.length, 0),
    messages: live.reduce((sum, group) => sum + (group.messageCount || 0), 0),
  }
}

export type GroupStatusFilter = 'all' | 'running' | 'archived'
export type GroupSort = 'pinned' | 'recent' | 'name' | 'messages'

export const GROUP_STATUS_FILTERS: Array<{ key: GroupStatusFilter; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'running', label: '运行中' },
  { key: 'archived', label: '已归档' },
]

export const GROUP_SORTS: Array<{ key: GroupSort; label: string }> = [
  { key: 'pinned', label: '置顶优先' },
  { key: 'recent', label: '最近活跃' },
  { key: 'name', label: '名称 A→Z' },
  { key: 'messages', label: '消息最多' },
]

export interface GroupFilterState {
  q: string
  status: GroupStatusFilter
  driver: 'all' | DriverKind
  sort: GroupSort
}

export const DEFAULT_GROUP_FILTER: GroupFilterState = {
  q: '',
  status: 'all',
  driver: 'all',
  sort: 'pinned',
}

export function groupSearchHaystack(group: PhaseIGroup): string {
  return [
    group.name,
    group.description,
    DRIVER_META[group.driver]?.label ?? group.driver,
    group.mode === 'relay' ? '接力 圆桌' : '广播 并发',
    ...group.members.flatMap((member) => [member.accountName, member.role]),
  ]
    .join(' ')
    .toLowerCase()
}

export function countByStatus(groups: PhaseIGroup[]): Record<GroupStatusFilter, number> {
  return {
    all: groups.length,
    running: groups.filter(isGroupRunning).length,
    archived: groups.filter(isGroupArchived).length,
  }
}

/** Filter + sort the group list (never mutates the input array). */
export function filterGroups(groups: PhaseIGroup[], filter: GroupFilterState): PhaseIGroup[] {
  const q = filter.q.trim().toLowerCase()
  const shown = groups.filter((group) => {
    if (filter.status === 'running' && !isGroupRunning(group)) return false
    if (filter.status === 'archived' && !isGroupArchived(group)) return false
    if (filter.driver !== 'all' && group.driver !== filter.driver) return false
    if (q && !groupSearchHaystack(group).includes(q)) return false
    return true
  })
  const byRecent = (a: PhaseIGroup, b: PhaseIGroup) => {
    const diff = Date.parse(groupActivityAt(b)) - Date.parse(groupActivityAt(a))
    return Number.isFinite(diff) && diff !== 0 ? diff : a.name.localeCompare(b.name, 'zh-CN')
  }
  return shown.sort((a, b) => {
    if (filter.sort === 'pinned') {
      const pinDiff = Number(isGroupPinned(b)) - Number(isGroupPinned(a))
      if (pinDiff !== 0) return pinDiff
      return byRecent(a, b)
    }
    if (filter.sort === 'recent') return byRecent(a, b)
    if (filter.sort === 'name') return a.name.localeCompare(b.name, 'zh-CN')
    return b.messageCount - a.messageCount || byRecent(a, b)
  })
}

/** Role flow string: relay uses `→`, broadcast uses `·`. */
export function roleFlow(
  members: Array<Pick<GroupMember, 'accountName' | 'role' | 'orderIndex'>>,
  mode: GroupMode,
): string {
  const ordered = [...members].sort((a, b) => a.orderIndex - b.orderIndex)
  const sep = mode === 'relay' ? ' → ' : ' · '
  return ordered.map((member) => member.role || member.accountName).join(sep)
}

export function modeLabel(mode: GroupMode, maxRounds?: number): string {
  if (mode === 'relay') {
    return maxRounds ? `接力圆桌 · ${maxRounds} 轮` : '接力圆桌'
  }
  return '并发广播'
}

export function modeShort(mode: GroupMode, maxRounds?: number): string {
  if (mode === 'relay') return maxRounds ? `接力 · ${maxRounds} 轮` : '接力'
  return '广播'
}

/* ---------------------------------------------------------------------------- *
 * Form value models (shared between NewGroupModal & admin settings tab)
 * ---------------------------------------------------------------------------- */

export interface GroupFormValues {
  name: string
  description: string
  rules: string
  mode: GroupMode
  maxRounds: number
  historyLimit: number
}

export function clampHistoryLimit(value: unknown): number {
  const num = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(num)) return GROUP_HISTORY_DEFAULT
  return Math.max(GROUP_HISTORY_MIN, Math.min(GROUP_HISTORY_MAX, Math.trunc(num)))
}

export function emptyGroupForm(): GroupFormValues {
  return {
    name: '',
    description: '',
    rules: '',
    mode: 'broadcast',
    maxRounds: 2,
    historyLimit: GROUP_HISTORY_DEFAULT,
  }
}

export function settingsFromGroup(group: PhaseIGroup): GroupFormValues {
  return {
    name: group.name,
    description: group.description ?? '',
    rules: group.rules ?? '',
    mode: group.mode,
    maxRounds: Math.min(3, Math.max(1, group.maxRounds || 1)),
    historyLimit:
      typeof group.historyLimit === 'number'
        ? clampHistoryLimit(group.historyLimit)
        : GROUP_HISTORY_DEFAULT,
  }
}

/** Returns a human-readable validation message, or '' when valid. */
export function validateGroupForm(values: GroupFormValues): string {
  const name = values.name.trim()
  if (!name) return '请填写群聊名称'
  if (name.length > GROUP_NAME_MAX) return `群聊名称不能超过 ${GROUP_NAME_MAX} 个字符`
  if (values.description.trim().length > GROUP_DESCRIPTION_MAX) {
    return `群简介不能超过 ${GROUP_DESCRIPTION_MAX} 个字符`
  }
  if (values.rules.length > GROUP_RULES_MAX) return `群规不能超过 ${GROUP_RULES_MAX} 个字符`
  if (![1, 2, 3].includes(values.maxRounds)) return '接力轮次只能是 1–3 轮'
  if (
    !Number.isFinite(values.historyLimit) ||
    values.historyLimit < GROUP_HISTORY_MIN ||
    values.historyLimit > GROUP_HISTORY_MAX
  ) {
    return `上下文历史窗口需在 ${GROUP_HISTORY_MIN}–${GROUP_HISTORY_MAX} 之间`
  }
  return ''
}

/**
 * Build the minimal PATCH payload for the settings tab.
 * NEVER includes `members` — settings can be saved safely while a run is active.
 */
export function buildSettingsPatch(
  group: PhaseIGroup,
  values: GroupFormValues,
): PhaseIUpdateMuseGroupRequest {
  const patch: PhaseIUpdateMuseGroupRequest = {}
  const name = values.name.trim()
  if (name !== group.name) patch.name = name
  const description = values.description.trim()
  if (description !== (group.description ?? '')) patch.description = description
  const rules = values.rules.trim()
  if (rules !== (group.rules ?? '')) patch.rules = rules
  if (values.mode !== group.mode) patch.mode = values.mode
  const maxRounds = Math.min(3, Math.max(1, Math.trunc(values.maxRounds)))
  if (maxRounds !== group.maxRounds) patch.maxRounds = maxRounds
  const currentHistory =
    typeof group.historyLimit === 'number' ? group.historyLimit : GROUP_HISTORY_DEFAULT
  const historyLimit = clampHistoryLimit(values.historyLimit)
  if (historyLimit !== currentHistory) patch.historyLimit = historyLimit
  return patch
}

export function settingsDirty(group: PhaseIGroup, values: GroupFormValues): boolean {
  return Object.keys(buildSettingsPatch(group, values)).length > 0
}

/* ---------------------------------------------------------------------------- *
 * Member draft helpers (admin members tab & new group modal)
 * ---------------------------------------------------------------------------- */

export function membersToDraft(group: PhaseIGroup): GroupMemberDraft[] {
  return sortedMembers(group).map((member) => ({
    accountId: member.accountId,
    accountName: member.accountName,
    driver: member.driver,
    role: member.role || '协作者',
    remoteSessionId: member.remoteSessionId ?? null,
    museId: member.museId ?? null,
    status: member.status,
  }))
}

export function draftToMembersInput(
  drafts: GroupMemberDraft[],
): Array<{ accountId: string; role: string }> {
  return drafts.map((member) => ({
    accountId: member.accountId,
    role: (member.role || '协作者').trim().slice(0, 40) || '协作者',
  }))
}

/** True only when membership (ids, order or roles) actually changed. */
export function membersDirty(group: PhaseIGroup, drafts: GroupMemberDraft[]): boolean {
  const current = sortedMembers(group)
  if (current.length !== drafts.length) return true
  return current.some(
    (member, index) =>
      member.accountId !== drafts[index].accountId || (member.role || '') !== (drafts[index].role || ''),
  )
}

export function validateMemberDrafts(drafts: GroupMemberDraft[]): string {
  if (drafts.length < GROUP_MEMBERS_MIN) return `群聊至少需要 ${GROUP_MEMBERS_MIN} 名成员`
  if (drafts.length > GROUP_MEMBERS_MAX) return `群聊最多支持 ${GROUP_MEMBERS_MAX} 名成员`
  if (new Set(drafts.map((member) => member.accountId)).size !== drafts.length) {
    return '成员列表中存在重复账号'
  }
  return ''
}

export function moveInList<T>(list: T[], index: number, delta: number): T[] {
  const target = index + delta
  if (target < 0 || target >= list.length) return list
  const next = [...list]
  const [item] = next.splice(index, 1)
  next.splice(target, 0, item)
  return next
}

export function removeMemberDraft(drafts: GroupMemberDraft[], accountId: string): GroupMemberDraft[] {
  return drafts.filter((member) => member.accountId !== accountId)
}

export function setMemberRole(
  drafts: GroupMemberDraft[],
  accountId: string,
  role: string,
): GroupMemberDraft[] {
  return drafts.map((member) => (member.accountId === accountId ? { ...member, role } : member))
}

export function addMemberDraft(
  drafts: GroupMemberDraft[],
  account: Account,
  defaultRole = '协作者',
): GroupMemberDraft[] {
  if (drafts.some((member) => member.accountId === account.accountId)) return drafts
  if (drafts.length >= GROUP_MEMBERS_MAX) return drafts
  return [
    ...drafts,
    {
      accountId: account.accountId,
      accountName: account.name,
      driver: account.driver,
      role: defaultRole,
      remoteSessionId: null,
      museId: null,
    },
  ]
}

export function applyRolePreset(drafts: GroupMemberDraft[], roles: string[]): GroupMemberDraft[] {
  return drafts.map((member, index) => ({
    ...member,
    role: roles[index] ?? member.role ?? '协作者',
  }))
}

export function roleOptionsFor(role: string): string[] {
  const value = (role || '协作者').trim() || '协作者'
  return ROLE_OPTIONS.includes(value) ? ROLE_OPTIONS : [value, ...ROLE_OPTIONS]
}

/** Candidate accounts eligible to be added to a group (same driver, not yet inside). */
export function candidateAccounts(
  accounts: Account[],
  driver: DriverKind,
  drafts: Array<Pick<GroupMemberDraft, 'accountId'>>,
): Account[] {
  const taken = new Set(drafts.map((member) => member.accountId))
  return accounts.filter((account) => account.driver === driver && !taken.has(account.accountId))
}

export interface CreateGroupBuildResult {
  payload: PhaseICreateMuseGroupRequest | null
  error: string
}

/** Validate & assemble the POST /groups payload from form values + selected members. */
export function buildCreateGroupPayload(
  values: GroupFormValues,
  members: Array<Pick<GroupMemberDraft, 'accountId' | 'role'>>,
): CreateGroupBuildResult {
  const error = validateGroupForm(values)
  if (error) return { payload: null, error }
  if (members.length < GROUP_MEMBERS_MIN) {
    return { payload: null, error: `群聊至少需要 ${GROUP_MEMBERS_MIN} 名成员` }
  }
  if (members.length > GROUP_MEMBERS_MAX) {
    return { payload: null, error: `群聊最多支持 ${GROUP_MEMBERS_MAX} 名成员` }
  }
  const description = values.description.trim()
  const rules = values.rules.trim()
  return {
    error: '',
    payload: {
      name: values.name.trim(),
      ...(description ? { description } : {}),
      ...(rules ? { rules } : {}),
      mode: values.mode,
      maxRounds: values.mode === 'relay' ? Math.min(3, Math.max(1, values.maxRounds)) : 1,
      historyLimit: clampHistoryLimit(values.historyLimit),
      members: members.map((member) => ({
        accountId: member.accountId,
        role: (member.role || '协作者').trim().slice(0, 40) || '协作者',
      })),
    },
  }
}

/** Seed the member selection of the create modal from an account id list. */
export function seedMemberDrafts(
  accounts: Account[],
  driver: DriverKind,
  memberIds: string[] | undefined,
  roles?: Map<string, string>,
): GroupMemberDraft[] {
  if (!memberIds?.length) return []
  const byId = new Map(accounts.map((account) => [account.accountId, account]))
  const seen = new Set<string>()
  const drafts: GroupMemberDraft[] = []
  for (const accountId of memberIds) {
    if (seen.has(accountId)) continue
    const account = byId.get(accountId)
    if (!account || account.driver !== driver) continue
    seen.add(accountId)
    drafts.push({
      accountId: account.accountId,
      accountName: account.name,
      driver: account.driver,
      role: roles?.get(account.accountId) || '协作者',
      remoteSessionId: null,
      museId: null,
    })
    if (drafts.length >= GROUP_MEMBERS_MAX) break
  }
  return drafts
}

/** Default driver for a brand new group: honour the seed, otherwise prefer mock. */
export function pickDefaultDriver(accounts: Account[], preferred?: DriverKind): DriverKind {
  const drivers = new Set(accounts.map((account) => account.driver))
  if (preferred && drivers.has(preferred)) return preferred
  if (drivers.has('mock')) return 'mock'
  return accounts[0]?.driver ?? preferred ?? 'mock'
}

/* ---------------------------------------------------------------------------- *
 * Room: run progress, stream grouping, round focus, mentions, send payload
 * ---------------------------------------------------------------------------- */

export function runElapsedSeconds(progress: GroupRunProgress, now: number): number {
  const started = Date.parse(progress.startedAt)
  if (!Number.isFinite(started)) return 0
  return Math.max(0, (now - started) / 1000)
}

export function progressPercent(progress: GroupRunProgress): number {
  const total = progress.totalTurns || 0
  if (total <= 0) return 0
  const done = Math.max(0, progress.completed + progress.failed)
  return Math.max(0, Math.min(100, Math.round((done / total) * 100)))
}

/**
 * Resolve the live run progress: prefer the backend-provided `group.runProgress`
 * (Phase I), otherwise derive a best-effort snapshot from local member/message
 * state so Phase H servers still show meaningful progress.
 */
export function resolveRunProgress(
  group: PhaseIGroup,
  messages: PhaseIGroupMessage[],
): GroupRunProgress | null {
  if (group.runProgress) return group.runProgress
  if (!group.activeRunId) return null
  const runId = group.activeRunId
  const members = sortedMembers(group)
  const mode: GroupMode = group.mode
  const rounds = mode === 'relay' ? Math.min(3, Math.max(1, group.maxRounds || 1)) : 1
  const totalTurns = members.length * rounds
  const runMessages = messages.filter((message) => message.runId === runId)
  const museMessages = runMessages.filter(
    (message) => message.senderType === 'muse' && message.status !== 'pending',
  )
  const failed = museMessages.filter((message) => message.status === 'failed').length
  const completed = museMessages.filter((message) => message.status === 'completed').length
  const derivedCompleted = Math.min(
    totalTurns,
    Math.max(completed, members.filter((m) => m.status === 'done').length),
  )
  const derivedFailed = Math.min(
    totalTurns - derivedCompleted,
    Math.max(failed, members.filter((m) => m.status === 'error').length),
  )
  const roundFromMessages = runMessages.reduce((max, message) => Math.max(max, message.round || 0), 0)
  const lastUser = [...runMessages].reverse().find((message) => message.senderType === 'user')
  return {
    runId,
    mode,
    rounds,
    currentRound: Math.min(rounds, Math.max(1, roundFromMessages || 1)),
    targetAccountIds: members.map((member) => member.accountId),
    completed: derivedCompleted,
    failed: derivedFailed,
    totalTurns,
    startedAt: lastUser?.createdAt ?? group.updatedAt ?? new Date().toISOString(),
  }
}

export interface RoundBounds {
  rounds: number[]
  labels: string[]
}

/** Distinct positive rounds present in the message stream (for relay focus bar). */
export function distinctRounds(messages: PhaseIGroupMessage[]): number[] {
  const rounds = new Set<number>()
  for (const message of messages) {
    if (message.senderType === 'system') continue
    if (typeof message.round === 'number' && message.round > 0) rounds.add(message.round)
  }
  return [...rounds].sort((a, b) => a - b)
}

export function shouldShowRoundBar(group: PhaseIGroup, rounds: number[]): boolean {
  return group.mode === 'relay' && rounds.length >= 2
}

export interface RoomMessageFilter {
  q: string
  round: number | null
}

/**
 * Filter room messages. Round focus keeps the focused round plus round-0
 * anchors (user prompts & system notices); keywords match sender, role or text.
 */
export function filterRoomMessages(
  messages: PhaseIGroupMessage[],
  filter: RoomMessageFilter,
): PhaseIGroupMessage[] {
  const q = filter.q.trim().toLowerCase()
  return messages.filter((message) => {
    if (filter.round !== null && message.round !== 0 && message.round !== filter.round) {
      return false
    }
    if (filter.round !== null && message.round === 0 && message.senderType === 'muse') {
      return false
    }
    if (!q) return true
    return [message.senderName, message.senderRole ?? '', message.content]
      .join(' ')
      .toLowerCase()
      .includes(q)
  })
}

export type StreamItem =
  | { type: 'divider'; key: string; label: string; sub?: string }
  | { type: 'message'; key: string; message: PhaseIGroupMessage }

function shortRun(runId: string): string {
  return runId
    .replace(/[^a-zA-Z0-9]/g, '')
    .slice(0, 8)
    .toUpperCase()
}

/** Insert run / round dividers before the first message of each run or round. */
export function deriveStreamItems(messages: PhaseIGroupMessage[]): StreamItem[] {
  const items: StreamItem[] = []
  let lastRunId: string | null = null
  let lastRound = 0
  for (const message of messages) {
    if (message.senderType !== 'system') {
      const runId = message.runId ?? null
      const round = message.round || 0
      const runChanged = Boolean(runId) && runId !== lastRunId
      const roundChanged = round > 0 && round !== lastRound
      if (runChanged && round > 0) {
        items.push({
          type: 'divider',
          key: `divider:${message.id}`,
          label: `第 ${round} 轮`,
          sub: `RUN ${shortRun(runId as string)}`,
        })
      } else if (runChanged) {
        items.push({
          type: 'divider',
          key: `divider:${message.id}`,
          label: message.senderType === 'user' ? '新协作任务' : '协作开始',
          sub: `RUN ${shortRun(runId as string)}`,
        })
      } else if (roundChanged) {
        items.push({
          type: 'divider',
          key: `divider:${message.id}`,
          label: `第 ${round} 轮`,
          sub: runId ? `RUN ${shortRun(runId)}` : undefined,
        })
      }
      if (runId) lastRunId = runId
      if (round > 0) lastRound = round
    }
    items.push({ type: 'message', key: message.id, message })
  }
  return items
}

/** Members currently thinking (used for ghost placeholder rows at the stream bottom). */
export function thinkingMembers(group: PhaseIGroup): GroupMember[] {
  if (!group.activeRunId) return []
  return sortedMembers(group).filter((member) => member.status === 'thinking')
}

/* --- @ mention parsing & completion --- */

export interface MentionQuery {
  /** Index of the `@` character inside the full text. */
  start: number
  /** Text typed after `@` up to the caret. */
  query: string
  /** Caret index at detection time. */
  caret: number
}

/**
 * Detect an in-progress `@mention` token immediately before the caret.
 * Matches `@` at the start of the text or preceded by whitespace / opening bracket.
 */
export function detectMentionQuery(text: string, caret: number): MentionQuery | null {
  const pos = Math.max(0, Math.min(text.length, caret))
  const before = text.slice(0, pos)
  const match = /(^|[\s(（])@([^\s@]{0,24})$/.exec(before)
  if (!match) return null
  const start = match.index + match[1].length
  return { start, query: match[2], caret: pos }
}

export function mentionCandidates<T extends { accountName: string; role: string }>(
  members: T[],
  query: string,
): T[] {
  const q = query.trim().toLowerCase()
  if (!q) return members
  return members.filter((member) => `${member.accountName} ${member.role}`.toLowerCase().includes(q))
}

/** Replace the `@query` token with `@name ` and return the next text + caret. */
export function completeMention(
  text: string,
  mention: MentionQuery,
  accountName: string,
): { text: string; caret: number } {
  const before = text.slice(0, mention.start)
  const after = text.slice(mention.caret)
  const inserted = `@${accountName} `
  const nextBefore = before + inserted
  return { text: nextBefore + after, caret: nextBefore.length }
}

/** Remove `@name` tokens from text when the corresponding chip is toggled off. */
export function removeMentionToken(text: string, accountName: string): string {
  const escaped = accountName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(`(^|\\s)@${escaped}(?=\\s|$|[，。,.!?！？])`, 'g')
  return text
    .replace(pattern, (full, lead: string) => (lead ? ' ' : ''))
    .replace(/ {2,}/g, ' ')
    .replace(/^ +| +$/g, '')
}

export function effectiveDraftMode(group: PhaseIGroup, draft: RoomDraft): GroupMode {
  return draft.mode === 'auto' ? group.mode : draft.mode
}

export function effectiveDraftRounds(group: PhaseIGroup, draft: RoomDraft): number {
  if (effectiveDraftMode(group, draft) !== 'relay') return 1
  return draft.rounds === 0 ? Math.min(3, Math.max(1, group.maxRounds || 1)) : draft.rounds
}

/** Build the POST /groups/:id/messages body; omitted mode/rounds follow group defaults. */
export function buildSendPayload(
  group: PhaseIGroup,
  draft: RoomDraft,
  attachmentIds: string[],
): {
  content: string
  mentions?: string[]
  mode?: GroupMode
  rounds?: number
  attachmentIds?: string[]
} {
  const mode = effectiveDraftMode(group, draft)
  const payload: {
    content: string
    mentions?: string[]
    mode?: GroupMode
    rounds?: number
    attachmentIds?: string[]
  } = { content: draft.text.trim() }
  if (draft.mentions.length) payload.mentions = draft.mentions
  if (draft.mode !== 'auto') payload.mode = draft.mode
  if (mode === 'relay' && draft.rounds !== 0) payload.rounds = draft.rounds
  if (attachmentIds.length) payload.attachmentIds = attachmentIds
  return payload
}

/** Build a `listGroupMessages` query object (used when opts need to be explicit). */
export function messagesQuery(opts: GroupMessageQuery = {}): GroupMessageQuery {
  return { ...opts }
}

/* ---------------------------------------------------------------------------- *
 * Peer matrix helpers (admin network tab)
 * ---------------------------------------------------------------------------- */

export function edgeKey(edge: Pick<GroupPeerEdge, 'accountAId' | 'accountBId'>): string {
  return edge.accountAId < edge.accountBId
    ? `${edge.accountAId}:${edge.accountBId}`
    : `${edge.accountBId}:${edge.accountAId}`
}

export function edgeMap(matrix: GroupPeersMatrix): Map<string, GroupPeerEdge> {
  return new Map(matrix.edges.map((edge) => [edgeKey(edge), edge]))
}

export interface MatrixPairCell {
  key: string
  accountAId: string
  accountAName: string
  accountBId: string
  accountBName: string
  edge?: GroupPeerEdge
  status: GroupPeerEdgeStatus
}

/** Full pairwise grid derived from members + edges (missing edges default to disconnected). */
export function matrixPairs(matrix: GroupPeersMatrix): MatrixPairCell[] {
  const map = edgeMap(matrix)
  const members = matrix.members
  const cells: MatrixPairCell[] = []
  for (let i = 0; i < members.length; i += 1) {
    for (let j = i + 1; j < members.length; j += 1) {
      const a = members[i]
      const b = members[j]
      const key = edgeKey({ accountAId: a.accountId, accountBId: b.accountId })
      const edge = map.get(key)
      cells.push({
        key,
        accountAId: a.accountId,
        accountAName: a.accountName,
        accountBId: b.accountId,
        accountBName: b.accountName,
        edge,
        status: edge?.status ?? 'disconnected',
      })
    }
  }
  return cells
}
