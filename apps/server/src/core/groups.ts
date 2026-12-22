import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import {
  GroupMessage,
  MuseGroup,
  type CreateMuseGroupRequest,
  type DriverKind,
  type GroupMember,
  type GroupMessage as GroupMessageType,
  type GroupMode,
  type ProtocolChatEvent,
  type SendGroupMessageRequest,
  type UpdateMuseGroupRequest,
  type UploadedAttachment,
} from '@muse/shared'
import { now } from '../drivers/mock.js'
import type { Fleet } from './fleet.js'

type MemberStatus = NonNullable<GroupMember['status']>

class GroupAbortedError extends Error {
  constructor() {
    super('协作已停止')
    this.name = 'GroupAbortedError'
  }
}

function isAbortError(error: unknown, signal: AbortSignal): boolean {
  return (
    signal.aborted ||
    error instanceof GroupAbortedError ||
    (error instanceof Error && error.name === 'AbortError')
  )
}

function truncate(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length <= max) return clean
  return clean.slice(0, max) + '…'
}

interface RoleLane {
  pattern: RegExp
  idea: string
  points: string[]
}

const ROLE_LANES: RoleLane[] = [
  {
    pattern: /调研|研究|分析|洞察|情报|检索|资料/,
    idea: '先界定问题与关键假设，梳理事实证据并标注不确定性',
    points: ['列出可核实的信息来源与时间', '给出核心发现与证据缺口', '提出下一轮需要验证的问题'],
  },
  {
    pattern: /写作|文案|撰稿|编辑|内容|运营/,
    idea: '把零散结论组织成清晰叙事与可发布结构',
    points: ['提炼一句话核心主张', '按受众阅读路径分段展开', '补全标题、摘要与行动号召'],
  },
  {
    pattern: /红队|蓝队|评审|审查|质检|对抗|安全|风险/,
    idea: '站在反方视角挑战假设、暴露风险与漏洞',
    points: ['指出前提中最脆弱的环节', '列出高影响风险与触发条件', '给出可执行的修正与兜底方案'],
  },
  {
    pattern: /开发|全栈|后端|前端|架构|工程|代码|程序/,
    idea: '把方案拆成可落地的工程实现与验证步骤',
    points: ['明确模块边界与接口契约', '给出最小可行实现与测试点', '标注迁移、回滚与性能风险'],
  },
  {
    pattern: /产品|设计|体验|交互|规划|项目/,
    idea: '从用户价值与交付节奏角度收敛方案',
    points: ['明确目标用户与核心场景', '给出优先级与里程碑', '定义验收标准与成功指标'],
  },
]

function roleLane(role: string): RoleLane {
  return (
    ROLE_LANES.find((lane) => lane.pattern.test(role)) ?? {
      pattern: /$^/,
      idea: '结合群目标给出独立判断并推动下一步产出',
      points: ['复述关键目标与约束', '给出本角色的可执行建议', '标注需要其他成员接力的事项'],
    }
  )
}

interface GroupRow {
  id: string
  name: string
  description: string
  driver: DriverKind
  mode: GroupMode
  maxRounds: number
  activeRunId: string | null
  createdAt: string
  updatedAt: string
}

interface MemberRow {
  groupId: string
  accountId: string
  accountName: string
  driver: DriverKind
  role: string
  orderIndex: number
  remoteSessionId: string | null
  museId: string | null
}

interface MessageRow {
  id: string
  groupId: string
  seq: number
  senderType: 'user' | 'muse' | 'system'
  senderAccountId: string | null
  senderName: string
  senderRole: string | null
  content: string
  mentionsJson: string
  round: number
  runId: string | null
  attachmentsJson: string | null
  status: 'completed' | 'pending' | 'failed'
  latencyMs: number | null
  createdAt: string
}

interface RunState {
  runId: string
  groupId: string
  controller: AbortController
  startedAt: number
  targetAccountIds: string[]
  activeProtocol: Set<string>
  activeProtocolSessions: Map<string, string | null>
  completed: number
  failed: number
}

interface GroupRunContext {
  group: GroupRow
  mode: GroupMode
  rounds: number
  run: RunState
  userContent: string
  attachments?: UploadedAttachment[]
  attachmentIds: string[]
  history: GroupMessageType[]
  targets: MemberRow[]
  memberCount: number
}

interface PriorOutput {
  name: string
  role: string
  round: number
  content: string
}

interface MemberTurnResult {
  text: string
  latencyMs: number
}

export class Groups {
  private readonly runs = new Map<string, RunState>()
  private readonly statuses = new Map<string, Map<string, MemberStatus>>()
  private readonly museIds = new Map<string, string>()

  constructor(private readonly fleet: Fleet) {
    const db = fleet.db
    db.db.exec(`
      CREATE TABLE IF NOT EXISTS muse_groups (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        driver TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'broadcast',
        maxRounds INTEGER NOT NULL DEFAULT 2,
        activeRunId TEXT,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS muse_group_members (
        groupId TEXT NOT NULL REFERENCES muse_groups(id) ON DELETE CASCADE,
        accountId TEXT NOT NULL,
        accountName TEXT NOT NULL,
        driver TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT '协作者',
        orderIndex INTEGER NOT NULL DEFAULT 0,
        remoteSessionId TEXT,
        museId TEXT,
        PRIMARY KEY (groupId, accountId)
      );
      CREATE TABLE IF NOT EXISTS muse_group_messages (
        id TEXT PRIMARY KEY,
        groupId TEXT NOT NULL REFERENCES muse_groups(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        senderType TEXT NOT NULL,
        senderAccountId TEXT,
        senderName TEXT NOT NULL,
        senderRole TEXT,
        content TEXT NOT NULL,
        mentionsJson TEXT NOT NULL DEFAULT '[]',
        round INTEGER NOT NULL DEFAULT 0,
        runId TEXT,
        attachmentsJson TEXT,
        status TEXT NOT NULL DEFAULT 'completed',
        latencyMs INTEGER,
        createdAt TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS muse_group_members_order
        ON muse_group_members(groupId, orderIndex);
      CREATE INDEX IF NOT EXISTS muse_group_messages_seq
        ON muse_group_messages(groupId, seq);
    `)
    // No in-memory run survives a process restart.
    db.run('UPDATE muse_groups SET activeRunId=NULL WHERE activeRunId IS NOT NULL')
  }

  private get db() {
    return this.fleet.db
  }

  private get hub() {
    return this.fleet.hub
  }

  /* -------------------------------------------------------------------------- *
   * Persistence helpers
   * -------------------------------------------------------------------------- */

  private requireGroupRow(id: string): GroupRow {
    const row = this.db.one<GroupRow>('SELECT * FROM muse_groups WHERE id=?', id)
    if (!row) throw new Error('群聊不存在')
    return row
  }

  private memberRows(groupId: string): MemberRow[] {
    return this.db.all<MemberRow>(
      'SELECT * FROM muse_group_members WHERE groupId=? ORDER BY orderIndex ASC, rowid ASC',
      groupId,
    )
  }

  private decodeGroup(row: GroupRow): MuseGroup {
    const statusMap = this.statuses.get(row.id)
    const members = this.memberRows(row.id).map((member) => ({
      accountId: member.accountId,
      accountName: member.accountName,
      driver: member.driver,
      role: member.role,
      orderIndex: member.orderIndex,
      remoteSessionId: member.remoteSessionId ?? null,
      museId: member.museId ?? null,
      status: statusMap?.get(member.accountId) ?? ('idle' as const),
    }))
    const stats = this.db.one<{ messageCount: number; lastMessageAt: string | null }>(
      'SELECT COUNT(*) AS messageCount, MAX(createdAt) AS lastMessageAt FROM muse_group_messages WHERE groupId=?',
      row.id,
    )
    return MuseGroup.parse({
      id: row.id,
      name: row.name,
      description: row.description,
      driver: row.driver,
      mode: row.mode,
      maxRounds: row.maxRounds,
      activeRunId: row.activeRunId ?? null,
      members,
      messageCount: stats?.messageCount ?? 0,
      lastMessageAt: stats?.lastMessageAt ?? null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    })
  }

  private decodeMessage(row: MessageRow): GroupMessageType {
    let mentions: string[] = []
    let attachments: UploadedAttachment[] = []
    try {
      const parsed = JSON.parse(row.mentionsJson)
      if (Array.isArray(parsed)) mentions = parsed.map(String)
    } catch {
      mentions = []
    }
    try {
      if (row.attachmentsJson) {
        const parsed = JSON.parse(row.attachmentsJson)
        if (Array.isArray(parsed)) attachments = parsed as UploadedAttachment[]
      }
    } catch {
      attachments = []
    }
    return GroupMessage.parse({
      id: row.id,
      groupId: row.groupId,
      seq: row.seq,
      senderType: row.senderType,
      senderAccountId: row.senderAccountId,
      senderName: row.senderName,
      senderRole: row.senderRole,
      content: row.content,
      mentions,
      round: row.round,
      runId: row.runId,
      ...(attachments.length ? { attachments } : {}),
      status: row.status,
      latencyMs: row.latencyMs ?? null,
      createdAt: row.createdAt,
    })
  }

  private writeMember(groupId: string, member: Omit<MemberRow, 'groupId'>) {
    this.db.run(
      `INSERT INTO muse_group_members(
        groupId, accountId, accountName, driver, role, orderIndex, remoteSessionId, museId
      ) VALUES(?,?,?,?,?,?,?,?)`,
      groupId,
      member.accountId,
      member.accountName,
      member.driver,
      member.role,
      member.orderIndex,
      member.remoteSessionId,
      member.museId,
    )
  }

  private resolveMembers(
    input: Array<{ accountId: string; role?: string }>,
    existing?: Map<string, MemberRow>,
  ): Array<Omit<MemberRow, 'groupId'>> {
    const seen = new Set<string>()
    const items: Array<Omit<MemberRow, 'groupId'>> = []
    for (const raw of input) {
      const accountId = raw.accountId?.trim()
      if (!accountId || seen.has(accountId)) continue
      seen.add(accountId)
      const account = this.fleet.registry.get(accountId)
      const previous = existing?.get(accountId)
      const role = raw.role?.trim() || previous?.role || '协作者'
      items.push({
        accountId: account.accountId,
        accountName: account.name,
        driver: account.driver,
        role: role.slice(0, 40),
        orderIndex: items.length,
        remoteSessionId: previous?.remoteSessionId ?? null,
        museId: previous?.museId ?? null,
      })
    }
    if (items.length < 2) throw new Error('群聊至少需要 2 名成员')
    if (items.length > 12) throw new Error('群聊最多支持 12 名成员')
    const drivers = new Set(items.map((item) => item.driver))
    if (drivers.size > 1) {
      throw new Error('群聊成员必须来自同一种接入驱动，不能混拉 mock / protocol / connector')
    }
    return items
  }

  private async appendMessage(
    input: Omit<GroupMessageType, 'id' | 'seq' | 'createdAt' | 'mentions'> & {
      id?: string
      createdAt?: string
      mentions?: string[]
    },
  ): Promise<GroupMessageType> {
    const id = input.id ?? randomUUID()
    const createdAt = input.createdAt ?? now()
    const mentions = input.mentions ?? []
    const message = await this.db.write(() => {
      const seq =
        (this.db.one<{ m: number }>(
          'SELECT COALESCE(MAX(seq),0) AS m FROM muse_group_messages WHERE groupId=?',
          input.groupId,
        )?.m ?? 0) + 1
      const saved = GroupMessage.parse({
        ...input,
        id,
        seq,
        mentions,
        createdAt,
      })
      this.db.run(
        `INSERT INTO muse_group_messages(
          id, groupId, seq, senderType, senderAccountId, senderName, senderRole, content,
          mentionsJson, round, runId, attachmentsJson, status, latencyMs, createdAt
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        saved.id,
        saved.groupId,
        saved.seq,
        saved.senderType,
        saved.senderAccountId,
        saved.senderName,
        saved.senderRole,
        saved.content,
        JSON.stringify(saved.mentions ?? []),
        saved.round,
        saved.runId,
        saved.attachments?.length ? JSON.stringify(saved.attachments) : null,
        saved.status,
        saved.latencyMs ?? null,
        saved.createdAt,
      )
      this.db.run('UPDATE muse_groups SET updatedAt=? WHERE id=?', saved.createdAt, saved.groupId)
      this.db.afterCommit(() => this.hub.groupUpdate(saved.groupId, 'message'))
      return saved
    }, true)
    return message
  }

  private setStatus(groupId: string, accountId: string, status: MemberStatus) {
    let map = this.statuses.get(groupId)
    if (!map) {
      map = new Map()
      this.statuses.set(groupId, map)
    }
    if ((map.get(accountId) ?? 'idle') === status) return
    map.set(accountId, status)
    this.hub.groupUpdate(groupId, 'status')
  }

  private applyStatuses(groupId: string, next: Record<string, MemberStatus>) {
    let map = this.statuses.get(groupId)
    if (!map) {
      map = new Map()
      this.statuses.set(groupId, map)
    }
    let changed = false
    for (const [accountId, status] of Object.entries(next)) {
      if ((map.get(accountId) ?? 'idle') !== status) {
        map.set(accountId, status)
        changed = true
      }
    }
    if (changed) this.hub.groupUpdate(groupId, 'status')
  }

  private async saveMemberSession(
    groupId: string,
    accountId: string,
    patch: { remoteSessionId?: string; museId?: string },
  ) {
    await this.db.write(() => {
      if (patch.remoteSessionId !== undefined) {
        this.db.run(
          'UPDATE muse_group_members SET remoteSessionId=? WHERE groupId=? AND accountId=?',
          patch.remoteSessionId,
          groupId,
          accountId,
        )
      }
      if (patch.museId !== undefined) {
        this.db.run(
          'UPDATE muse_group_members SET museId=? WHERE groupId=? AND accountId=?',
          patch.museId,
          groupId,
          accountId,
        )
      }
    }, true)
  }

  /* -------------------------------------------------------------------------- *
   * CRUD
   * -------------------------------------------------------------------------- */

  listGroups(): MuseGroup[] {
    return this.db
      .all<GroupRow>('SELECT * FROM muse_groups ORDER BY updatedAt DESC, rowid DESC')
      .map((row) => this.decodeGroup(row))
  }

  getGroup(id: string): MuseGroup {
    return this.decodeGroup(this.requireGroupRow(id))
  }

  async createGroup(input: CreateMuseGroupRequest): Promise<MuseGroup> {
    const name = input.name.trim()
    if (!name) throw new Error('群聊名称不能为空')
    const members = this.resolveMembers(input.members)
    const driver = members[0].driver
    const mode: GroupMode = input.mode ?? 'broadcast'
    const maxRounds = Math.min(3, Math.max(1, Math.trunc(input.maxRounds ?? 2)))
    const id = randomUUID()
    const ts = now()
    await this.db.write(() => {
      this.db.run(
        `INSERT INTO muse_groups(
          id, name, description, driver, mode, maxRounds, activeRunId, createdAt, updatedAt
        ) VALUES(?,?,?,?,?,?,NULL,?,?)`,
        id,
        name,
        input.description?.trim() ?? '',
        driver,
        mode,
        maxRounds,
        ts,
        ts,
      )
      for (const member of members) this.writeMember(id, member)
    }, true)
    this.hub.groupUpdate(id, 'status')
    return this.getGroup(id)
  }

  async updateGroup(id: string, patch: UpdateMuseGroupRequest): Promise<MuseGroup> {
    const current = this.requireGroupRow(id)
    const existing = new Map(this.memberRows(id).map((row) => [row.accountId, row]))
    const members = patch.members ? this.resolveMembers(patch.members, existing) : null
    if (members) {
      const run = this.runs.get(id)
      if (run) await this.abortRun(id, { silent: true })
    }
    const ts = now()
    await this.db.write(() => {
      this.db.run(
        `UPDATE muse_groups SET name=?, description=?, driver=?, mode=?, maxRounds=?, updatedAt=? WHERE id=?`,
        patch.name?.trim() || current.name,
        patch.description !== undefined ? patch.description.trim() : current.description,
        members ? members[0].driver : current.driver,
        patch.mode ?? current.mode,
        patch.maxRounds !== undefined
          ? Math.min(3, Math.max(1, Math.trunc(patch.maxRounds)))
          : current.maxRounds,
        ts,
        id,
      )
      if (members) {
        const keep = new Set(members.map((member) => member.accountId))
        for (const row of existing.values()) {
          if (!keep.has(row.accountId)) {
            this.db.run(
              'DELETE FROM muse_group_members WHERE groupId=? AND accountId=?',
              id,
              row.accountId,
            )
          }
        }
        for (const member of members) {
          this.db.run(
            `INSERT INTO muse_group_members(
              groupId, accountId, accountName, driver, role, orderIndex, remoteSessionId, museId
            ) VALUES(?,?,?,?,?,?,?,?)
            ON CONFLICT(groupId, accountId) DO UPDATE SET
              accountName=excluded.accountName, driver=excluded.driver, role=excluded.role,
              orderIndex=excluded.orderIndex`,
            id,
            member.accountId,
            member.accountName,
            member.driver,
            member.role,
            member.orderIndex,
            member.remoteSessionId,
            member.museId,
          )
        }
        const currentStatuses = this.statuses.get(id)
        if (currentStatuses) {
          for (const accountId of [...currentStatuses.keys()]) {
            if (!keep.has(accountId)) currentStatuses.delete(accountId)
          }
        }
      }
    }, true)
    this.hub.groupUpdate(id, 'status')
    return this.getGroup(id)
  }

  async deleteGroup(id: string): Promise<{ ok: true; groupId: string }> {
    this.requireGroupRow(id)
    const run = this.runs.get(id)
    if (run) {
      run.controller.abort()
      for (const accountId of run.activeProtocol) {
        const sessionId = run.activeProtocolSessions.get(accountId) ?? undefined
        void this.fleet.protocol.cancelChat(accountId, sessionId).catch(() => {})
      }
      this.runs.delete(id)
    }
    this.statuses.delete(id)
    await this.db.write(() => {
      this.db.run('DELETE FROM muse_group_messages WHERE groupId=?', id)
      this.db.run('DELETE FROM muse_group_members WHERE groupId=?', id)
      this.db.run('DELETE FROM muse_groups WHERE id=?', id)
      this.db.afterCommit(() => this.hub.groupUpdate(id, 'deleted'))
    }, true)
    return { ok: true, groupId: id }
  }

  listMessages(groupId: string, limit?: number): GroupMessageType[] {
    this.requireGroupRow(groupId)
    const rows =
      limit !== undefined && limit > 0
        ? this.db.all<MessageRow>(
            `SELECT * FROM (
               SELECT * FROM muse_group_messages WHERE groupId=? ORDER BY seq DESC LIMIT ?
             ) ORDER BY seq ASC`,
            groupId,
            Math.max(1, Math.min(1000, Math.trunc(limit))),
          )
        : this.db.all<MessageRow>(
            'SELECT * FROM muse_group_messages WHERE groupId=? ORDER BY seq ASC',
            groupId,
          )
    return rows.map((row) => this.decodeMessage(row))
  }

  exportMarkdown(groupId: string): string {
    const group = this.getGroup(groupId)
    const messages = this.listMessages(groupId)
    const lines: string[] = []
    lines.push(`# 群聊：${group.name}`, '')
    if (group.description) lines.push(`> ${group.description}`, '')
    lines.push(`- 驱动：${group.driver}`)
    lines.push(`- 协同模式：${group.mode === 'relay' ? '接力圆桌' : '并发广播'}`)
    lines.push(`- 最大轮次：${group.maxRounds}`)
    lines.push(
      `- 成员：${group.members
        .map((member) => `${member.accountName}（${member.role}${member.museId ? ` · ${member.museId}` : ''}）`)
        .join('、')}`,
    )
    lines.push(`- 导出时间：${now()}`, '', '---', '')
    if (!messages.length) {
      lines.push('（暂无消息）', '')
    }
    for (const message of messages) {
      const who =
        message.senderType === 'user'
          ? '用户'
          : message.senderType === 'system'
            ? '系统'
            : `${message.senderName}${message.senderRole ? ` · ${message.senderRole}` : ''}`
      const round = message.round > 0 ? ` · 第 ${message.round} 轮` : ''
      const latency =
        message.latencyMs !== null && message.latencyMs !== undefined
          ? ` · ${(message.latencyMs / 1000).toFixed(1)}s`
          : ''
      const failed = message.status === 'failed' ? ' · 失败' : ''
      lines.push(`### #${message.seq} ${who}${round}${latency}${failed} · ${message.createdAt}`, '')
      lines.push(message.content, '')
      if (message.attachments?.length) {
        lines.push(`附件：${message.attachments.map((item) => item.filename).join('、')}`, '')
      }
    }
    return lines.join('\n')
  }

  /**
   * Synchronous cleanup invoked inside Fleet's own SQLite write transaction when
   * an account is deleted or all mock accounts are cleared.
   */
  removeAccountFromGroups(accountId: string): string[] {
    const groupIds = this.db
      .all<{ groupId: string }>('SELECT DISTINCT groupId FROM muse_group_members WHERE accountId=?', accountId)
      .map((row) => row.groupId)
    if (!groupIds.length) return []
    const affected: string[] = []
    for (const groupId of groupIds) {
      const remaining = this.db.all<MemberRow>(
        'SELECT * FROM muse_group_members WHERE groupId=? AND accountId!=? ORDER BY orderIndex ASC, rowid ASC',
        groupId,
        accountId,
      )
      const deletingGroup = remaining.length < 2
      const run = this.runs.get(groupId)
      if (run) {
        run.controller.abort()
        for (const activeId of run.activeProtocol) {
          if (deletingGroup || activeId === accountId) {
            const sessionId = run.activeProtocolSessions.get(activeId) ?? undefined
            void this.fleet.protocol.cancelChat(activeId, sessionId).catch(() => {})
          }
        }
      }
      if (deletingGroup) {
        this.runs.delete(groupId)
        this.statuses.delete(groupId)
        this.db.run('DELETE FROM muse_group_messages WHERE groupId=?', groupId)
        this.db.run('DELETE FROM muse_group_members WHERE groupId=?', groupId)
        this.db.run('DELETE FROM muse_groups WHERE id=?', groupId)
        this.db.afterCommit(() => this.hub.groupUpdate(groupId, 'deleted'))
      } else {
        this.db.run('DELETE FROM muse_group_members WHERE groupId=? AND accountId=?', groupId, accountId)
        remaining.forEach((member, index) => {
          if (member.orderIndex !== index) {
            this.db.run(
              'UPDATE muse_group_members SET orderIndex=? WHERE groupId=? AND accountId=?',
              index,
              groupId,
              member.accountId,
            )
          }
        })
        this.statuses.get(groupId)?.delete(accountId)
        this.db.run('UPDATE muse_groups SET updatedAt=? WHERE id=?', now(), groupId)
        this.db.afterCommit(() => this.hub.groupUpdate(groupId, 'status'))
      }
      affected.push(groupId)
    }
    return affected
  }

  /* -------------------------------------------------------------------------- *
   * Message sending & collaborative runs
   * -------------------------------------------------------------------------- */

  async sendMessage(
    groupId: string,
    input: SendGroupMessageRequest,
  ): Promise<{
    ok: true
    groupId: string
    runId: string
    userMessage: GroupMessageType
  }> {
    const row = this.requireGroupRow(groupId)
    if (this.runs.has(groupId)) {
      throw new Error('该群聊正在协同运行中，请稍候完成或先停止当前协作')
    }
    const memberRows = this.memberRows(groupId)
    if (memberRows.length < 2) throw new Error('群聊至少需要 2 名成员')
    const content = input.content.trim()
    const rawMentions = (input.mentions ?? []).map((item) => item.trim()).filter(Boolean)
    const mentionAll =
      rawMentions.length === 0 ||
      rawMentions.some((item) => ['all', '@all', 'all@', '所有人', '@所有人', '*'].includes(item.toLowerCase()))
    const normalizedMentions = rawMentions.map((item) => item.replace(/^@/, ''))
    const targets = mentionAll
      ? memberRows
      : memberRows.filter(
          (member) =>
            normalizedMentions.includes(member.accountId) ||
            normalizedMentions.includes(member.accountName),
        )
    if (!targets.length) throw new Error('未找到被提及的群成员')
    if (targets.length > 12) throw new Error('群聊最多支持 12 名成员')
    const mentionIds = mentionAll ? [] : targets.map((member) => member.accountId)

    const attachmentIds = [
      ...new Set((input.attachmentIds ?? []).map((id) => id.trim()).filter(Boolean)),
    ]
    if (attachmentIds.length > 6) throw new Error('最多添加 6 个附件')
    let attachments: UploadedAttachment[] | undefined
    if (attachmentIds.length) {
      attachments = this.fleet.uploads
        .resolveMany(attachmentIds)
        .map(({ localPath: _localPath, ...item }) => item)
    }

    const mode: GroupMode = input.mode && input.mode !== 'auto' ? input.mode : row.mode
    const rounds =
      mode === 'relay'
        ? Math.min(3, Math.max(1, Math.trunc(input.rounds ?? row.maxRounds ?? 1)))
        : 1
    const runId = randomUUID()
    const controller = new AbortController()
    const run: RunState = {
      runId,
      groupId,
      controller,
      startedAt: Date.now(),
      targetAccountIds: targets.map((member) => member.accountId),
      activeProtocol: new Set(),
      activeProtocolSessions: new Map(),
      completed: 0,
      failed: 0,
    }
    this.runs.set(groupId, run)
    const startedAt = now()
    try {
      await this.db.write(() => {
        this.db.run(
          'UPDATE muse_groups SET activeRunId=?, updatedAt=? WHERE id=?',
          runId,
          startedAt,
          groupId,
        )
      }, true)
      const userMessage = await this.appendMessage({
        groupId,
        senderType: 'user',
        senderAccountId: null,
        senderName: '用户',
        senderRole: null,
        content,
        mentions: mentionIds,
        round: 0,
        runId,
        ...(attachments?.length ? { attachments } : {}),
        status: 'completed',
        latencyMs: null,
        createdAt: startedAt,
      })
      const statusNext: Record<string, MemberStatus> = {}
      const targetIds = new Set(run.targetAccountIds)
      for (const member of memberRows) {
        if (!targetIds.has(member.accountId)) statusNext[member.accountId] = 'idle'
        else if (mode === 'broadcast') statusNext[member.accountId] = 'thinking'
        else statusNext[member.accountId] = member.accountId === targets[0].accountId ? 'thinking' : 'idle'
      }
      this.applyStatuses(groupId, statusNext)
      const history = this.listMessages(groupId, 30)
      const ctx: GroupRunContext = {
        group: row,
        mode,
        rounds,
        run,
        userContent: content,
        attachments,
        attachmentIds,
        history,
        targets,
        memberCount: memberRows.length,
      }
      void this.runGroup(ctx)
      return { ok: true as const, groupId, runId, userMessage }
    } catch (error) {
      if (this.runs.get(groupId) === run) this.runs.delete(groupId)
      this.statuses.delete(groupId)
      await this.db
        .write(() => {
          this.db.run(
            'UPDATE muse_groups SET activeRunId=NULL WHERE id=? AND activeRunId=?',
            groupId,
            runId,
          )
        }, true)
        .catch(() => {})
      throw error
    }
  }

  async abortRun(
    groupId: string,
    opts?: { silent?: boolean },
  ): Promise<{ ok: true; groupId: string; aborted: boolean }> {
    this.requireGroupRow(groupId)
    const run = this.runs.get(groupId)
    if (!run) return { ok: true, groupId, aborted: false }
    run.controller.abort()
    for (const accountId of run.activeProtocol) {
      const sessionId = run.activeProtocolSessions.get(accountId) ?? undefined
      void this.fleet.protocol.cancelChat(accountId, sessionId).catch(() => {})
    }
    this.runs.delete(groupId)
    const nextStatuses: Record<string, MemberStatus> = {}
    for (const accountId of run.targetAccountIds) nextStatuses[accountId] = 'idle'
    this.applyStatuses(groupId, nextStatuses)
    await this.db.write(() => {
      this.db.run(
        'UPDATE muse_groups SET activeRunId=NULL, updatedAt=? WHERE id=? AND activeRunId=?',
        now(),
        groupId,
        run.runId,
      )
    }, true)
    if (!opts?.silent) {
      await this.appendMessage({
        groupId,
        senderType: 'system',
        senderAccountId: null,
        senderName: '系统',
        senderRole: null,
        content: `已停止本次协作（已完成 ${run.completed} 条回复${run.failed ? `，失败 ${run.failed} 条` : ''}）`,
        mentions: [],
        round: 0,
        runId: run.runId,
        status: 'completed',
        latencyMs: null,
      }).catch(() => {})
      this.hub.groupUpdate(groupId, 'status')
    }
    return { ok: true, groupId, aborted: true }
  }

  private async runGroup(ctx: GroupRunContext) {
    const { group, run, targets } = ctx
    const signal = run.controller.signal
    const outputs: PriorOutput[] = []
    const executeOne = async (member: MemberRow, round: number, prior: PriorOutput[]) => {
      if (signal.aborted) return
      this.setStatus(group.id, member.accountId, 'thinking')
      try {
        const museId = await this.resolveMemberMuseId(group.id, member)
        if (signal.aborted) throw new GroupAbortedError()
        const prompt = this.buildPrompt(ctx, member, round, prior, museId)
        const result = await this.executeMember(ctx, member, round, prompt, prior, signal)
        if (signal.aborted) return
        const latencyMs = Math.max(0, Math.round(result.latencyMs))
        await this.appendMessage({
          groupId: group.id,
          senderType: 'muse',
          senderAccountId: member.accountId,
          senderName: member.accountName,
          senderRole: member.role,
          content: result.text,
          mentions: [],
          round,
          runId: run.runId,
          status: 'completed',
          latencyMs,
        })
        outputs.push({ name: member.accountName, role: member.role, round, content: result.text })
        run.completed++
        if (!signal.aborted) this.setStatus(group.id, member.accountId, 'done')
      } catch (error) {
        if (isAbortError(error, signal)) return
        const message = error instanceof Error ? error.message : '未知错误'
        run.failed++
        await this.appendMessage({
          groupId: group.id,
          senderType: 'muse',
          senderAccountId: member.accountId,
          senderName: member.accountName,
          senderRole: member.role,
          content: `协作执行失败：${message}`,
          mentions: [],
          round,
          runId: run.runId,
          status: 'failed',
          latencyMs: 0,
        }).catch(() => {})
        if (!signal.aborted) this.setStatus(group.id, member.accountId, 'error')
      }
    }
    try {
      if (ctx.mode === 'broadcast') {
        await Promise.all(targets.map((member) => executeOne(member, 1, [])))
      } else {
        for (let round = 1; round <= ctx.rounds; round++) {
          for (const member of targets) {
            if (signal.aborted) break
            await executeOne(member, round, outputs.slice(-8))
          }
          if (signal.aborted) break
        }
      }
    } catch (error) {
      if (!isAbortError(error, signal)) {
        const message = error instanceof Error ? error.message : '未知错误'
        await this.appendMessage({
          groupId: group.id,
          senderType: 'system',
          senderAccountId: null,
          senderName: '系统',
          senderRole: null,
          content: `协作运行异常：${message}`,
          mentions: [],
          round: 0,
          runId: run.runId,
          status: 'failed',
          latencyMs: null,
        }).catch(() => {})
      }
    } finally {
      if (this.runs.get(group.id) === run) {
        this.runs.delete(group.id)
        const leftovers: Record<string, MemberStatus> = {}
        for (const member of this.db.all<{ accountId: string }>(
          'SELECT accountId FROM muse_group_members WHERE groupId=?',
          group.id,
        )) {
          if ((this.statuses.get(group.id)?.get(member.accountId) ?? 'idle') === 'thinking') {
            leftovers[member.accountId] = 'idle'
          }
        }
        if (Object.keys(leftovers).length) this.applyStatuses(group.id, leftovers)
        await this.db
          .write(() => {
            this.db.run(
              'UPDATE muse_groups SET activeRunId=NULL, updatedAt=? WHERE id=? AND activeRunId=?',
              now(),
              group.id,
              run.runId,
            )
          }, true)
          .catch(() => {})
        this.hub.groupUpdate(group.id, 'status')
      }
    }
  }

  private async resolveMemberMuseId(groupId: string, member: MemberRow): Promise<string | null> {
    const direct = member.museId?.trim()
    if (direct) return direct
    if (member.driver !== 'protocol') return null
    const cached = this.museIds.get(member.accountId)
    if (cached) return cached
    const local = this.db.one<{ remoteIdentity: string | null }>(
      'SELECT remoteIdentity FROM protocol_accounts WHERE accountId=?',
      member.accountId,
    )
    const identity = local?.remoteIdentity?.trim()
    if (identity) {
      this.museIds.set(member.accountId, identity)
      member.museId = identity
      await this.saveMemberSession(groupId, member.accountId, { museId: identity })
      return identity
    }
    try {
      const overview = await this.fleet.protocol.getPeersOverview(member.accountId)
      const fromNetwork = overview.status.museId?.trim()
      if (fromNetwork) {
        this.museIds.set(member.accountId, fromNetwork)
        member.museId = fromNetwork
        await this.saveMemberSession(groupId, member.accountId, { museId: fromNetwork })
        return fromNetwork
      }
    } catch {
      // Trusted Network may be unavailable; fall back to account identity.
    }
    return null
  }

  private formatHistory(history: GroupMessageType[]): string {
    const lines = history.slice(-8).map((message) => {
      const who =
        message.senderType === 'user'
          ? '用户'
          : message.senderType === 'system'
            ? '系统'
            : `${message.senderName}（${message.senderRole ?? '成员'}）`
      const round = message.round > 0 ? ` · 第${message.round}轮` : ''
      const text = truncate(message.content, 600)
      return `[${who}${round}] ${text}`
    })
    return lines.join('\n') || '（暂无）'
  }

  private buildPrompt(
    ctx: GroupRunContext,
    member: MemberRow,
    round: number,
    prior: PriorOutput[],
    museId: string | null,
  ): string {
    const lines: string[] = [
      `你正在参与 Muse 多 Muse 群聊协作室「${ctx.group.name}」的协作任务。`,
      `群聊简介/目标：${ctx.group.description || '围绕用户本轮任务协同交付高质量结果'}`,
      `你的群内角色：${member.role}`,
      `你的 Muse 身份：${member.accountName}（muse_id: ${museId ?? member.accountId}）`,
      `你的接力顺序：第 ${member.orderIndex + 1} 位 / 共 ${ctx.memberCount} 位成员`,
      `协同模式：${ctx.mode === 'relay' ? `接力圆桌（第 ${round}/${ctx.rounds} 轮）` : '并发广播'}`,
      '',
      '最近群聊上下文：',
      this.formatHistory(ctx.history),
      '',
    ]
    if (ctx.mode === 'relay' && prior.length) {
      lines.push('前序成员刚刚的产出（请基于此继续推进、评审或补充，避免重复）：')
      for (const item of prior) {
        lines.push(`- [第${item.round}轮] ${item.name}（${item.role}）：${truncate(item.content, 800)}`)
      }
      lines.push('')
    }
    lines.push(`用户本轮消息：${ctx.userContent || '（见附件）'}`)
    if (ctx.attachments?.length) {
      lines.push(
        `用户附带附件：${ctx.attachments.map((item) => `${item.filename}（${item.mimeType}）`).join('、')}`,
      )
    }
    lines.push(
      '',
      '请直接以 Markdown 输出你在本群中的回复；不要重复寒暄或复述整个提示词，聚焦你的角色职责与可执行结论。',
    )
    return lines.join('\n')
  }

  private async executeMember(
    ctx: GroupRunContext,
    member: MemberRow,
    round: number,
    prompt: string,
    prior: PriorOutput[],
    signal: AbortSignal,
  ): Promise<MemberTurnResult> {
    if (member.driver === 'protocol') return this.executeProtocolMember(ctx, member, prompt, signal)
    if (member.driver === 'connector') return this.executeConnectorMember(ctx, member, round, prompt, signal)
    return this.executeMockMember(ctx, member, round, prior, signal)
  }

  private async executeProtocolMember(
    ctx: GroupRunContext,
    member: MemberRow,
    prompt: string,
    signal: AbortSignal,
  ): Promise<MemberTurnResult> {
    const { run } = ctx
    const started = Date.now()
    const accountId = member.accountId
    let sessionId = member.remoteSessionId ?? null
    if (!sessionId) {
      sessionId = await this.fleet.protocol.ensureGroupSession(accountId, ctx.group.name)
      member.remoteSessionId = sessionId
      await this.saveMemberSession(ctx.group.id, accountId, { remoteSessionId: sessionId })
      this.hub.groupUpdate(ctx.group.id, 'status')
    }
    if (signal.aborted) throw new GroupAbortedError()
    const baseline = await this.fleet.protocol.getChatHistory(accountId, sessionId, 20)
    const baselineSeq = baseline.maxSeq ?? 0
    if (signal.aborted) throw new GroupAbortedError()
    run.activeProtocol.add(accountId)
    run.activeProtocolSessions.set(accountId, sessionId)
    try {
      const sent = await this.fleet.protocol.sendChatMessage(accountId, {
        text: prompt,
        sessionId,
        ...(ctx.attachmentIds.length ? { attachmentIds: ctx.attachmentIds } : {}),
      })
      if (!sent.sent) throw new Error('协议未确认群聊消息发送成功')
      if (signal.aborted) throw new GroupAbortedError()
      const deadline = Date.now() + 90_000
      let finalEvent: ProtocolChatEvent | undefined
      while (!finalEvent) {
        if (signal.aborted) throw new GroupAbortedError()
        const page = await this.fleet.protocol.getChatHistory(accountId, sessionId, 50)
        if (signal.aborted) throw new GroupAbortedError()
        finalEvent = [...page.events]
          .reverse()
          .find((event) => event.seq > baselineSeq && event.isFinalReply && event.text.trim())
        if (finalEvent) break
        if (Date.now() >= deadline) throw new Error('等待 Muse 最终回复超时（90 秒）')
        try {
          await wait(1500, undefined, { signal })
        } catch (error) {
          if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
            throw new GroupAbortedError()
          }
          throw error
        }
      }
      return { text: finalEvent.text.trim(), latencyMs: Date.now() - started }
    } catch (error) {
      if (signal.aborted) {
        void this.fleet.protocol.cancelChat(accountId, sessionId ?? undefined).catch(() => {})
      }
      throw error
    } finally {
      run.activeProtocol.delete(accountId)
      run.activeProtocolSessions.delete(accountId)
    }
  }

  private mockDelay(): number {
    const jitter = this.fleet.options.jitter ?? 350
    if (jitter <= 0) return 5
    return 220 + Math.floor(Math.random() * Math.min(500, Math.max(1, jitter)))
  }

  private async executeMockMember(
    ctx: GroupRunContext,
    member: MemberRow,
    round: number,
    prior: PriorOutput[],
    signal: AbortSignal,
  ): Promise<MemberTurnResult> {
    const started = Date.now()
    try {
      await wait(this.mockDelay(), undefined, { signal })
    } catch (error) {
      if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
        throw new GroupAbortedError()
      }
      throw error
    }
    const lane = roleLane(member.role)
    const topic = ctx.userContent
      ? truncate(ctx.userContent, 60)
      : ctx.attachments?.length
        ? `（${ctx.attachments.length} 个附件）`
        : '群任务'
    const lines: string[] = [
      `**【${member.accountName} · ${member.role}】第 ${round} 轮响应**`,
      `- 群目标理解：${topic}`,
    ]
    const priorInRound = prior.filter((item) => item.round === round)
    const last =
      priorInRound[priorInRound.length - 1] ?? (prior.length ? prior[prior.length - 1] : undefined)
    if (last) {
      lines.push(
        `- 承接 ${last.name}（${last.role}）的上一棒：「${truncate(last.content, 48)}」`,
      )
    }
    if (ctx.group.description) lines.push(`- 协作背景：${truncate(ctx.group.description, 60)}`)
    lines.push(`- 我的推进：${lane.idea}`)
    lines.push(`- 交付要点：${lane.points.join('；')}`)
    if (ctx.attachments?.length) {
      lines.push(`- 已参考附件：${ctx.attachments.map((item) => item.filename).join('、')}`)
    }
    if (ctx.mode === 'relay' && round > 1) {
      lines.push(`- 接力进展：已在第 ${round}/${ctx.rounds} 轮吸收前序产出并继续收敛`)
    }
    return { text: lines.join('\n'), latencyMs: Date.now() - started }
  }

  private async executeConnectorMember(
    ctx: GroupRunContext,
    member: MemberRow,
    round: number,
    prompt: string,
    signal: AbortSignal,
  ): Promise<MemberTurnResult> {
    const started = Date.now()
    if (signal.aborted) throw new GroupAbortedError()
    const ts = now()
    const taskId = randomUUID()
    const batchId = randomUUID()
    const idempotencyKey = randomUUID()
    await this.db.write(() => {
      this.db.run(
        'INSERT INTO batches VALUES(?,?,?,?,?,?)',
        batchId,
        prompt,
        JSON.stringify([member.accountId]),
        `群聊协作 · ${ctx.group.name}`,
        ts,
        'dispatched',
      )
      this.db.run(
        `INSERT INTO tasks(id,batchId,accountId,execution,instruction,remoteTaskId,conversationId)
         VALUES(?,?,?,'queued',?,?,?)`,
        taskId,
        batchId,
        member.accountId,
        prompt,
        taskId,
        'connector',
      )
      this.db.afterCommit(this.hub.batches)
    }, true)
    await this.fleet.connector.dispatch({
      accountId: member.accountId,
      taskId,
      instruction: prompt,
      idempotencyKey,
      ...(ctx.attachments?.length ? { attachments: ctx.attachments } : {}),
    })
    return {
      text: `已向 Connector 账号「${member.accountName}」的 outbox 派发第 ${round} 轮群聊任务 #${taskId.slice(0, 8)}，等待 Connector Worker 拉取执行并回传结果。`,
      latencyMs: Date.now() - started,
    }
  }
}
