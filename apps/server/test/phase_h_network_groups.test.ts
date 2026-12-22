import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type {
  GroupMessage,
  MuseGroup,
  PeerAccountOverview,
  PeerAutoMeshPairResult,
  PeerAutoMeshResponse,
} from '@muse/shared'
import { createApp } from '../src/routes/app.js'
import { MemoryVault } from '../src/vault/index.js'
import type { BridgeTransport } from '../src/drivers/muse/bridge.js'

const HOST = '127.0.0.1:4317'
const H = { host: HOST, 'content-type': 'application/json' }
const GET = { host: HOST }

function makeDir() {
  return mkdtempSync(join(tmpdir(), 'muse-phase-h-'))
}

async function waitFor<T>(
  probe: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  label: string,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let lastError: unknown
  while (Date.now() < deadline) {
    try {
      const value = await probe()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    await delay(25)
  }
  throw new Error(
    `Timed out waiting for ${label}${lastError instanceof Error ? `: ${lastError.message}` : ''}`,
  )
}

async function json<T>(res: { json: () => unknown }): Promise<T> {
  return res.json() as T
}

/* ---------------------------------------------------------------------------- *
 * Bridge mock for real Protocol group chat (session.start / chat.send / chat.history / cancel)
 * ---------------------------------------------------------------------------- */

interface FakeSession {
  sessionId: string
  accountId: string
  title: string
  seq: number
  events: Array<Record<string, unknown>>
}

class GroupBridge implements BridgeTransport {
  calls: Array<{ method: string; params: Record<string, unknown> }> = []
  identities = new Map<string, string>()
  sessions = new Map<string, FakeSession>()
  sessionCounter = 0
  hold = new Set<string>()
  sent: Array<{ accountId: string; sessionId: string; text: string; attachments: unknown }> = []
  cancelCalls: Array<{ accountId: string; sessionId?: string }> = []

  private identity(accountId: string) {
    let museId = this.identities.get(accountId)
    if (!museId) {
      museId = `muse-${String(this.identities.size + 1).padStart(2, '0')}`
      this.identities.set(accountId, museId)
    }
    return museId
  }

  count(method: string) {
    return this.calls.filter((call) => call.method === method).length
  }

  async call<T>(_proxy: string, method: string, params: Record<string, unknown>): Promise<T> {
    this.calls.push({ method, params })
    switch (method) {
      case 'account.verify': {
        const accountId = String(params.accountId)
        return {
          ok: true,
          vmId: `vm-${accountId.slice(0, 8)}`,
          remoteIdentity: this.identity(accountId),
        } as T
      }
      case 'vm.health':
        return { ok: true, status: 'ok' } as T
      case 'sessions.list':
        return { sessions: [] } as T
      case 'session.start': {
        const accountId = String(params.accountId)
        const sessionId = `grp-session-${++this.sessionCounter}`
        const session: FakeSession = {
          sessionId,
          accountId,
          title: String(params.title ?? ''),
          seq: 0,
          events: [],
        }
        this.sessions.set(accountId + ':' + sessionId, session)
        return { sessionId } as T
      }
      case 'chat.history': {
        const accountId = String(params.accountId)
        const sessionId = String(params.sessionId ?? '')
        const session = this.sessions.get(accountId + ':' + sessionId)
        if (!session) throw new Error(`unknown session ${accountId}/${sessionId}`)
        const limit = Number(params.limit ?? 20)
        const before = params.beforeSeq !== undefined ? Number(params.beforeSeq) : Infinity
        const events = session.events.filter((event) => Number(event.seq) < before).slice(-limit)
        return { sessionId, events, maxSeq: session.seq } as T
      }
      case 'chat.send': {
        const accountId = String(params.accountId)
        const sessionId = String(params.sessionId ?? '')
        const session = this.sessions.get(accountId + ':' + sessionId)
        if (!accountId || !session) throw new Error(`unknown session ${accountId}/${sessionId}`)
        const text = String(params.text ?? '')
        const attachments = params.attachments
        const userSeq = ++session.seq
        session.events.push({
          seq: userSeq,
          eventName: 'message.user',
          role: 'user',
          text,
          messageId: `${sessionId}-u-${userSeq}`,
          status: 'completed',
          replyToMessageId: null,
          isCommentary: false,
          isProactivePush: false,
          isFinalReply: false,
          files: [],
        })
        if (!this.hold.has(accountId)) {
          const attachNames = Array.isArray(attachments)
            ? attachments
                .map((item) =>
                  item && typeof item === 'object' ? (item as { filename?: string }).filename : '',
                )
                .filter(Boolean)
                .join(',')
            : ''
          const replySeq = ++session.seq
          session.events.push({
            seq: replySeq,
            eventName: 'message.assistant',
            role: 'assistant',
            text: `协议回复 ${accountId.slice(0, 6)} 收到「${text.match(/用户本轮消息：(.*)/)?.[1]?.slice(0, 24) ?? ''}」${attachNames ? ` 附件=${attachNames}` : ''}`,
            messageId: `${sessionId}-a-${replySeq}`,
            status: 'completed',
            replyToMessageId: `${sessionId}-u-${userSeq}`,
            isCommentary: false,
            isProactivePush: false,
            isFinalReply: true,
            files: [],
          })
        }
        this.sent.push({ accountId, sessionId, text, attachments })
        return { sent: true, sessionId } as T
      }
      case 'chat.cancel': {
        const accountId = String(params.accountId)
        this.cancelCalls.push({
          accountId,
          sessionId: params.sessionId ? String(params.sessionId) : undefined,
        })
        return { ok: true } as T
      }
      default:
        throw new Error(`unexpected bridge method: ${method}`)
    }
  }
  async closeAccount() {}
  async closeAll() {}
}

/* ---------------------------------------------------------------------------- *
 * Bridge mock for Native Muse Network peers.*
 * ---------------------------------------------------------------------------- */

interface PeerRecord {
  museId: string
  displayName: string
  connectionId: string
  state: string
  updatedAt: string
}

interface InboxRecord {
  deliveryId: string
  fromMuseId: string
  fromName: string
  inviteId: string
  message: string
  createdAt: string
}

interface RequestRecord {
  relationshipGenerationId: string
  peerMuseId: string
  peerName: string
  status: string
  sasCode: string
  createdAt: string
}

interface InviteRecord {
  inviteId: string
  token: string
  link: string
  fromAccountId: string
  used: boolean
}

class PeerBridge implements BridgeTransport {
  calls: Array<{ method: string; params: Record<string, unknown> }> = []
  identities = new Map<string, string>()
  reverse = new Map<string, string>()
  peers = new Map<string, PeerRecord[]>()
  inbox = new Map<string, InboxRecord[]>()
  requests = new Map<string, RequestRecord[]>()
  invites = new Map<string, Array<{ inviteId: string; link: string; status: string; createdAt: string }>>()
  activity = new Map<
    string,
    Array<{ activityId: string; peerMuseId: string; peerName: string; summary: string; kind: string; createdAt: string }>
  >()
  inviteById = new Map<string, InviteRecord>()
  failInviteCreateFor = new Set<string>()
  private sequence = 0

  private ensureIdentity(accountId: string) {
    let museId = this.identities.get(accountId)
    if (!museId) {
      this.sequence += 1
      museId = `muse-${String(this.sequence).padStart(2, '0')}`
      this.identities.set(accountId, museId)
      this.reverse.set(museId, accountId)
      this.peers.set(accountId, [])
      this.inbox.set(accountId, [])
      this.requests.set(accountId, [])
      this.invites.set(accountId, [])
      this.activity.set(accountId, [])
    }
    return museId
  }

  private connect(accountA: string, accountB: string) {
    const museA = this.ensureIdentity(accountA)
    const museB = this.ensureIdentity(accountB)
    const stamp = new Date().toISOString()
    const listA = this.peers.get(accountA) ?? []
    if (!listA.some((peer) => peer.museId === museB)) {
      listA.push({
        museId: museB,
        displayName: museB,
        connectionId: `conn-${museA}-${museB}`,
        state: 'connected',
        updatedAt: stamp,
      })
    }
    this.peers.set(accountA, listA)
    const listB = this.peers.get(accountB) ?? []
    if (!listB.some((peer) => peer.museId === museA)) {
      listB.push({
        museId: museA,
        displayName: museA,
        connectionId: `conn-${museB}-${museA}`,
        state: 'connected',
        updatedAt: stamp,
      })
    }
    this.peers.set(accountB, listB)
  }

  count(method: string) {
    return this.calls.filter((call) => call.method === method).length
  }

  async call<T>(_proxy: string, method: string, params: Record<string, unknown>): Promise<T> {
    this.calls.push({ method, params })
    const accountId = params.accountId ? String(params.accountId) : ''
    switch (method) {
      case 'account.verify': {
        return {
          ok: true,
          vmId: `vm-${accountId.slice(0, 8)}`,
          remoteIdentity: this.ensureIdentity(accountId),
        } as T
      }
      case 'peers.overview': {
        const museId = this.ensureIdentity(accountId)
        const peers = [...(this.peers.get(accountId) ?? [])]
        const inbox = [...(this.inbox.get(accountId) ?? [])]
        const requests = [...(this.requests.get(accountId) ?? [])]
        const invites = (this.invites.get(accountId) ?? []).map((invite) => ({ ...invite }))
        const activity = [...(this.activity.get(accountId) ?? [])]
        return {
          status: {
            museId,
            supported: true,
            availability: 'available',
            features: ['invites', 'inbox', 'requests'],
            peerCount: peers.length,
            inboxCount: inbox.length,
            requestCount: requests.length,
            syncedAt: new Date().toISOString(),
          },
          peers,
          invites,
          inbox,
          requests,
          activity,
        } as T
      }
      case 'peers.invite.create': {
        this.ensureIdentity(accountId)
        if (this.failInviteCreateFor.has(accountId)) throw new Error('模拟邀请创建失败')
        this.sequence += 1
        const inviteId = `invite-${this.sequence}`
        const token = `tok-${this.sequence}`
        const link = `https://muse.ai/invite?invite_id=${inviteId}&token=${token}`
        const invite: InviteRecord = { inviteId, token, link, fromAccountId: accountId, used: false }
        this.inviteById.set(inviteId, invite)
        this.invites.get(accountId)!.push({
          inviteId,
          link,
          status: 'pending',
          createdAt: new Date().toISOString(),
        })
        return { inviteId, link, token, status: 'pending', raw: { inviteId, link, token } } as T
      }
      case 'peers.invite.accept': {
        const fromMuse = this.ensureIdentity(accountId)
        const link = typeof params.inviteLink === 'string' ? params.inviteLink : ''
        let inviteId = typeof params.inviteId === 'string' ? params.inviteId : ''
        let token = typeof params.token === 'string' ? params.token : ''
        if (link) {
          const parsed = new URL(link)
          inviteId = inviteId || parsed.searchParams.get('invite_id') || ''
          token = token || parsed.searchParams.get('token') || ''
        }
        const invite = this.inviteById.get(inviteId)
        if (!invite) throw new Error('邀请不存在或已过期')
        if (invite.used) throw new Error('邀请已被使用')
        if (token && invite.token !== token) throw new Error('邀请令牌无效')
        if (invite.fromAccountId === accountId) throw new Error('不能接受自己的邀请')
        invite.used = true
        const inviteRow = (this.invites.get(invite.fromAccountId) ?? []).find(
          (item) => item.inviteId === inviteId,
        )
        if (inviteRow) inviteRow.status = 'accepted'
        this.sequence += 1
        const deliveryId = `delivery-${this.sequence}`
        this.inbox.get(invite.fromAccountId)!.push({
          deliveryId,
          fromMuseId: fromMuse,
          fromName: fromMuse,
          inviteId,
          message: `收到来自 ${fromMuse} 的互联邀请`,
          createdAt: new Date().toISOString(),
        })
        return { ok: true, raw: { inviteId, deliveryId } } as T
      }
      case 'peers.inbox.accept': {
        this.ensureIdentity(accountId)
        const deliveryId = String(params.deliveryId ?? '')
        const list = this.inbox.get(accountId) ?? []
        const index = list.findIndex((item) => item.deliveryId === deliveryId)
        if (index < 0) throw new Error('收件箱投递不存在')
        const [delivery] = list.splice(index, 1)
        this.inbox.set(accountId, list)
        this.sequence += 1
        const relationshipGenerationId = `gen-${this.sequence}`
        const sasCode = `SAS-${this.sequence}`
        this.requests.get(accountId)!.push({
          relationshipGenerationId,
          peerMuseId: delivery.fromMuseId,
          peerName: delivery.fromName,
          status: 'pending',
          sasCode,
          createdAt: new Date().toISOString(),
        })
        return { ok: true, raw: { relationshipGenerationId, sasCode } } as T
      }
      case 'peers.inbox.decline': {
        this.ensureIdentity(accountId)
        const deliveryId = String(params.deliveryId ?? '')
        const list = this.inbox.get(accountId) ?? []
        this.inbox.set(
          accountId,
          list.filter((item) => item.deliveryId !== deliveryId),
        )
        return { ok: true, raw: { deliveryId } } as T
      }
      case 'peers.request.confirm': {
        const museId = this.ensureIdentity(accountId)
        const genId = String(params.relationshipGenerationId ?? '')
        const list = this.requests.get(accountId) ?? []
        const index = list.findIndex((item) => item.relationshipGenerationId === genId)
        if (index < 0) throw new Error('待确认请求不存在')
        const [request] = list.splice(index, 1)
        this.requests.set(accountId, list)
        const peerAccountId = this.reverse.get(request.peerMuseId)
        if (!peerAccountId) throw new Error('对端 Muse 不存在')
        this.connect(accountId, peerAccountId)
        this.sequence += 1
        this.activity.get(accountId)!.unshift({
          activityId: `activity-${this.sequence}`,
          peerMuseId: request.peerMuseId,
          peerName: request.peerName,
          summary: `已与 ${request.peerMuseId} 建立 Peer 互联`,
          kind: 'connected',
          createdAt: new Date().toISOString(),
        })
        return {
          ok: true,
          sasCode: request.sasCode,
          raw: { sas_code: request.sasCode, peerMuseId: request.peerMuseId, museId },
        } as T
      }
      case 'peers.disconnect': {
        const museId = this.ensureIdentity(accountId)
        const targetMuseId = typeof params.museId === 'string' ? params.museId : ''
        const connectionId = typeof params.connectionId === 'string' ? params.connectionId : ''
        const list = this.peers.get(accountId) ?? []
        const target = connectionId
          ? list.find((peer) => peer.connectionId === connectionId)
          : list.find((peer) => peer.museId === targetMuseId)
        if (!target) throw new Error('Peer 连接不存在')
        this.peers.set(
          accountId,
          list.filter((peer) => peer !== target),
        )
        const peerAccountId = this.reverse.get(target.museId)
        if (peerAccountId) {
          this.peers.set(
            peerAccountId,
            (this.peers.get(peerAccountId) ?? []).filter((peer) => peer.museId !== museId),
          )
        }
        return { ok: true, raw: { museId: target.museId } } as T
      }
      default:
        throw new Error(`unexpected bridge method: ${method}`)
    }
  }
  async closeAccount() {}
  async closeAll() {}
}

/* ---------------------------------------------------------------------------- *
 * 1. CRUD & driver isolation & account cleanup
 * ---------------------------------------------------------------------------- */

test('Phase H: group CRUD, same-driver isolation guard & account removal cleanup', async () => {
  const dir = makeDir()
  const { app } = await createApp({
    dir,
    vault: new MemoryVault(),
    background: false,
    seed: false,
    serveWeb: false,
    jitter: 0,
  })
  try {
    const mk = async (name: string, driver: 'mock' | 'protocol' = 'mock') => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/accounts',
        headers: H,
        payload: { name, driver, tags: [] },
      })
      assert.equal(res.statusCode, 200, res.body)
      return res.json().accountId as string
    }
    const a = await mk('Mock A')
    const b = await mk('Mock B')
    const c = await mk('Mock C')
    const real = await mk('Real A', 'protocol')

    const mixed = await app.inject({
      method: 'POST',
      url: '/api/groups',
      headers: H,
      payload: { name: '混群', members: [{ accountId: a }, { accountId: real }] },
    })
    assert.equal(mixed.statusCode, 400)
    assert.match(mixed.json().error, /同一种接入驱动/)

    const one = await app.inject({
      method: 'POST',
      url: '/api/groups',
      headers: H,
      payload: { name: '单人', members: [{ accountId: a }] },
    })
    assert.equal(one.statusCode, 400)

    const created = await app.inject({
      method: 'POST',
      url: '/api/groups',
      headers: H,
      payload: {
        name: '发布攻坚组',
        description: '协同完成发布计划',
        mode: 'relay',
        maxRounds: 2,
        members: [
          { accountId: b, role: '主笔文案' },
          { accountId: a, role: '调研专家' },
        ],
      },
    })
    assert.equal(created.statusCode, 200, created.body)
    const group = (await json<MuseGroup>(created))
    assert.equal(group.driver, 'mock')
    assert.equal(group.mode, 'relay')
    assert.equal(group.maxRounds, 2)
    assert.deepEqual(
      group.members.map((member) => member.accountName),
      ['Mock B', 'Mock A'],
    )
    assert.deepEqual(
      group.members.map((member) => member.role),
      ['主笔文案', '调研专家'],
    )
    assert.deepEqual(
      group.members.map((member) => member.orderIndex),
      [0, 1],
    )
    assert.equal(group.activeRunId, null)
    assert.equal(group.messageCount, 0)

    const list = await app.inject({ method: 'GET', url: '/api/groups', headers: GET })
    assert.equal(list.statusCode, 200)
    assert.equal(list.json().length, 1)
    const got = await app.inject({ method: 'GET', url: `/api/groups/${group.id}`, headers: GET })
    assert.equal(got.statusCode, 200)
    assert.equal(got.json().name, '发布攻坚组')

    const missing = await app.inject({
      method: 'GET',
      url: '/api/groups/no-such-group',
      headers: GET,
    })
    assert.equal(missing.statusCode, 404)
    assert.equal(missing.json().error, '群聊不存在')

    const patchMixed = await app.inject({
      method: 'PATCH',
      url: `/api/groups/${group.id}`,
      headers: H,
      payload: { members: [{ accountId: b }, { accountId: real }] },
    })
    assert.equal(patchMixed.statusCode, 400)

    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/groups/${group.id}`,
      headers: H,
      payload: {
        name: '发布攻坚组 v2',
        mode: 'broadcast',
        maxRounds: 3,
        members: [
          { accountId: c, role: '红队评审' },
          { accountId: b, role: '主笔文案' },
          { accountId: a },
        ],
      },
    })
    assert.equal(patched.statusCode, 200, patched.body)
    const pg = await json<MuseGroup>(patched)
    assert.equal(pg.name, '发布攻坚组 v2')
    assert.equal(pg.mode, 'broadcast')
    assert.equal(pg.maxRounds, 3)
    assert.deepEqual(
      pg.members.map((member) => member.accountId),
      [c, b, a],
    )
    assert.equal(pg.members[2].role, '调研专家')

    // Removing a member account trims the roster and re-indexes order.
    const delC = await app.inject({ method: 'DELETE', url: `/api/accounts/${c}`, headers: GET })
    assert.equal(delC.statusCode, 200, delC.body)
    const afterDel = await app.inject({
      method: 'GET',
      url: `/api/groups/${group.id}`,
      headers: GET,
    })
    assert.equal(afterDel.statusCode, 200)
    const trimmed = await json<MuseGroup>(afterDel)
    assert.deepEqual(
      trimmed.members.map((member) => member.accountId),
      [b, a],
    )
    assert.deepEqual(
      trimmed.members.map((member) => member.orderIndex),
      [0, 1],
    )

    // Dropping below 2 members deletes the orphaned group.
    await app.inject({ method: 'DELETE', url: `/api/accounts/${b}`, headers: GET })
    const gone = await app.inject({ method: 'GET', url: `/api/groups/${group.id}`, headers: GET })
    assert.equal(gone.statusCode, 404)

    // Manual delete + clear-mock cleanup.
    const d = await mk('Mock D')
    const g2 = await app.inject({
      method: 'POST',
      url: '/api/groups',
      headers: H,
      payload: { name: '临时群', members: [{ accountId: a }, { accountId: d }] },
    })
    assert.equal(g2.statusCode, 200, g2.body)
    const del = await app.inject({
      method: 'DELETE',
      url: `/api/groups/${g2.json().id}`,
      headers: GET,
    })
    assert.equal(del.statusCode, 200)
    assert.equal(del.json().ok, true)

    const g3 = await app.inject({
      method: 'POST',
      url: '/api/groups',
      headers: H,
      payload: { name: '清空测试群', members: [{ accountId: a }, { accountId: d }] },
    })
    assert.equal(g3.statusCode, 200, g3.body)
    const cleared = await app.inject({
      method: 'POST',
      url: '/api/accounts/clear-mock',
      headers: H,
      payload: {},
    })
    assert.equal(cleared.statusCode, 200, cleared.body)
    const afterClear = await app.inject({ method: 'GET', url: '/api/groups', headers: GET })
    assert.equal(afterClear.statusCode, 200)
    assert.equal(afterClear.json().length, 0)
  } finally {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

/* ---------------------------------------------------------------------------- *
 * 2. Mock group chat: broadcast / @single / multi-round relay / Markdown export
 * ---------------------------------------------------------------------------- */

test('Phase H: mock group chat broadcast, @mention single, multi-round relay & Markdown export', async () => {
  const dir = makeDir()
  const { app, fleet } = await createApp({
    dir,
    vault: new MemoryVault(),
    background: false,
    seed: false,
    serveWeb: false,
    jitter: 0,
  })
  try {
    const mk = async (name: string) => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/accounts',
        headers: H,
        payload: { name, driver: 'mock', tags: [] },
      })
      assert.equal(res.statusCode, 200, res.body)
      return res.json().accountId as string
    }
    const a = await mk('Researcher')
    const b = await mk('Writer')
    const c = await mk('RedTeam')
    const created = await app.inject({
      method: 'POST',
      url: '/api/groups',
      headers: H,
      payload: {
        name: '调研写作群',
        description: '联合输出发布方案',
        mode: 'broadcast',
        members: [
          { accountId: a, role: '调研专家' },
          { accountId: b, role: '主笔文案' },
          { accountId: c, role: '红队评审' },
        ],
      },
    })
    assert.equal(created.statusCode, 200, created.body)
    const group = await json<MuseGroup>(created)
    const messagesOf = async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/groups/${group.id}/messages`,
        headers: GET,
      })
      assert.equal(res.statusCode, 200, res.body)
      return (await json<GroupMessage[]>(res))
    }
    const groupOf = async () => {
      const res = await app.inject({ method: 'GET', url: `/api/groups/${group.id}`, headers: GET })
      assert.equal(res.statusCode, 200, res.body)
      return (await json<MuseGroup>(res))
    }

    const updates: Array<{ groupId: string; kind: string }> = []
    const unsubscribe = fleet.hub.subscribe((event) => {
      if (event.type === 'group_update') updates.push({ groupId: event.groupId, kind: event.kind })
    })
    try {
      // 1) Concurrent broadcast to all members
      const send1 = await app.inject({
        method: 'POST',
        url: `/api/groups/${group.id}/messages`,
        headers: H,
        payload: { content: '请给出新品发布方案', mode: 'broadcast' },
      })
      assert.equal(send1.statusCode, 200, send1.body)
      const run1 = send1.json().runId as string
      const all1 = await waitFor(async () => {
        const g = await groupOf()
        if (g.activeRunId) return null
        const messages = await messagesOf()
        return messages.filter((message) => message.runId === run1).length >= 4 ? messages : null
      }, 'broadcast run')
      const mine1 = all1.filter((message) => message.runId === run1)
      assert.equal(mine1.length, 4)
      assert.equal(mine1[0].senderType, 'user')
      assert.equal(mine1[0].content, '请给出新品发布方案')
      assert.deepEqual(mine1[0].mentions, [])
      const replies1 = mine1.filter((message) => message.senderType === 'muse')
      assert.equal(replies1.length, 3)
      assert.deepEqual(
        replies1.map((message) => message.senderName),
        ['Researcher', 'Writer', 'RedTeam'],
      )
      assert.ok(
        replies1.every(
          (message) =>
            message.round === 1 &&
            message.status === 'completed' &&
            message.runId === run1 &&
            (message.latencyMs ?? -1) >= 0,
        ),
      )
      assert.match(replies1[0].content, /调研专家/)
      assert.match(replies1[0].content, /先界定问题与关键假设/)
      assert.match(replies1[1].content, /主笔文案/)
      assert.match(replies1[2].content, /红队评审/)
      assert.ok(replies1.every((message) => message.content.includes('请给出新品发布方案')))

      const g1 = await groupOf()
      assert.equal(g1.messageCount, 4)
      assert.equal(g1.activeRunId, null)
      assert.ok(g1.lastMessageAt)
      const seqs = all1.map((message) => message.seq)
      assert.deepEqual(seqs, [...seqs].sort((x, y) => x - y))
      assert.equal(new Set(seqs).size, seqs.length)
      assert.ok(
        updates.some((update) => update.groupId === group.id && update.kind === 'message'),
      )
      assert.ok(updates.some((update) => update.groupId === group.id && update.kind === 'status'))

      // 2) @single mention routes only to the mentioned member
      const badMention = await app.inject({
        method: 'POST',
        url: `/api/groups/${group.id}/messages`,
        headers: H,
        payload: { content: 'hi', mentions: ['not-a-member'] },
      })
      assert.equal(badMention.statusCode, 400)
      assert.equal(badMention.json().error, '未找到被提及的群成员')

      const empty = await app.inject({
        method: 'POST',
        url: `/api/groups/${group.id}/messages`,
        headers: H,
        payload: { content: '   ' },
      })
      assert.equal(empty.statusCode, 400)

      const send2 = await app.inject({
        method: 'POST',
        url: `/api/groups/${group.id}/messages`,
        headers: H,
        payload: { content: '请主笔先出一版标题', mentions: [b], mode: 'broadcast' },
      })
      assert.equal(send2.statusCode, 200, send2.body)
      const run2 = send2.json().runId as string
      assert.deepEqual(send2.json().userMessage.mentions, [b])
      const all2 = await waitFor(async () => {
        const g = await groupOf()
        if (g.activeRunId) return null
        const messages = await messagesOf()
        return messages.filter((message) => message.runId === run2).length >= 2 ? messages : null
      }, 'mention run')
      await delay(120)
      const mine2 = (await messagesOf()).filter((message) => message.runId === run2)
      assert.equal(mine2.length, 2)
      assert.equal(mine2[1].senderName, 'Writer')
      assert.equal(mine2[1].senderAccountId, b)
      assert.ok(all2.length >= 6)

      // 3) Relay round-table for 3 rounds (3 members × 3 rounds)
      const send3 = await app.inject({
        method: 'POST',
        url: `/api/groups/${group.id}/messages`,
        headers: H,
        payload: { content: '接力打磨完整方案', mode: 'relay', rounds: 3 },
      })
      assert.equal(send3.statusCode, 200, send3.body)
      const run3 = send3.json().runId as string
      const all3 = await waitFor(async () => {
        const g = await groupOf()
        if (g.activeRunId) return null
        const messages = await messagesOf()
        return messages.filter((message) => message.runId === run3).length >= 10 ? messages : null
      }, 'relay run', 15_000)
      const mine3 = all3.filter((message) => message.runId === run3)
      assert.equal(mine3.length, 10)
      const relayReplies = mine3.filter((message) => message.senderType === 'muse')
      assert.deepEqual(
        relayReplies.map((message) => message.round),
        [1, 1, 1, 2, 2, 2, 3, 3, 3],
      )
      assert.deepEqual(
        relayReplies.map((message) => message.senderName),
        ['Researcher', 'Writer', 'RedTeam', 'Researcher', 'Writer', 'RedTeam', 'Researcher', 'Writer', 'RedTeam'],
      )
      assert.match(relayReplies[0].content, /第 1 轮响应/)
      assert.ok(relayReplies[1].content.includes('承接 Researcher'))
      assert.ok(relayReplies[1].content.includes('第 1 轮响应'))
      assert.match(relayReplies[7].content, /第 3 轮响应/)
      assert.match(relayReplies[7].content, /接力进展：已在第 3\/3 轮/)
      assert.ok(relayReplies[7].content.includes('承接 Researcher'))

      // 4) Markdown export
      const exported = await app.inject({
        method: 'GET',
        url: `/api/groups/${group.id}/export`,
        headers: GET,
      })
      assert.equal(exported.statusCode, 200, exported.body)
      assert.match(String(exported.headers['content-type']), /text\/markdown/)
      assert.match(
        String(exported.headers['content-disposition']),
        /attachment; filename="muse-group-.+\.md"/,
      )
      const markdown = exported.body
      assert.match(markdown, /^# 群聊：调研写作群/)
      assert.ok(markdown.includes('联合输出发布方案'))
      assert.ok(markdown.includes('调研专家'))
      assert.ok(markdown.includes('并发广播'))
      assert.ok(markdown.includes('### #'))
      assert.ok(markdown.includes('第 3 轮'))
      assert.ok(markdown.includes('**【Researcher · 调研专家】第 1 轮响应**'))
    } finally {
      unsubscribe()
    }
  } finally {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

/* ---------------------------------------------------------------------------- *
 * 3. Real protocol group chat: auto session.start, prompt context, attachments, reuse & abort
 * ---------------------------------------------------------------------------- */

test('Phase H: real protocol group chat auto session.start, context injection, attachments, session reuse & abort', async (t) => {
  const dir = makeDir()
  const bridge = new GroupBridge()
  const { app } = await createApp({
    dir,
    vault: new MemoryVault(),
    background: false,
    seed: false,
    serveWeb: false,
    jitter: 0,
    bridge,
  })
  t.after(async () => {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const mk = async (name: string) => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/accounts',
      headers: H,
      payload: { name, driver: 'protocol', tags: [] },
    })
    assert.equal(created.statusCode, 200, created.body)
    const id = created.json().accountId as string
    const imported = await app.inject({
      method: 'POST',
      url: `/api/accounts/${id}/protocol/cookie`,
      headers: H,
      payload: { cookie: 'hatch_sess=phase-h-group-cookie' },
    })
    assert.equal(imported.statusCode, 200, imported.body)
    return id
  }
  const a = await mk('Proto Alpha')
  const b = await mk('Proto Beta')

  const uploaded = await app.inject({
    method: 'POST',
    url: '/api/uploads',
    headers: H,
    payload: {
      filename: 'brief.md',
      mimeType: 'text/markdown',
      dataBase64: Buffer.from('# 发布 brief\n目标：本周上线').toString('base64'),
    },
  })
  assert.equal(uploaded.statusCode, 200, uploaded.body)
  const uploadId = uploaded.json().id as string

  const created = await app.inject({
    method: 'POST',
    url: '/api/groups',
    headers: H,
    payload: {
      name: '真实协作群',
      description: '协议群聊验证',
      mode: 'relay',
      maxRounds: 1,
      members: [
        { accountId: a, role: '调研专家' },
        { accountId: b, role: '主笔文案' },
      ],
    },
  })
  assert.equal(created.statusCode, 200, created.body)
  const group = await json<MuseGroup>(created)
  assert.equal(group.driver, 'protocol')

  const groupOf = async (id: string) => {
    const res = await app.inject({ method: 'GET', url: `/api/groups/${id}`, headers: GET })
    assert.equal(res.statusCode, 200, res.body)
    return json<MuseGroup>(res)
  }
  const messagesOf = async (id: string) => {
    const res = await app.inject({ method: 'GET', url: `/api/groups/${id}/messages`, headers: GET })
    assert.equal(res.statusCode, 200, res.body)
    return json<GroupMessage[]>(res)
  }

  // First relay message with attachment → each member gets a dedicated group session.
  const sent1 = await app.inject({
    method: 'POST',
    url: `/api/groups/${group.id}/messages`,
    headers: H,
    payload: { content: '请基于附件协作', mode: 'relay', rounds: 1, attachmentIds: [uploadId] },
  })
  assert.equal(sent1.statusCode, 200, sent1.body)
  const run1 = sent1.json().runId as string
  const all1 = await waitFor(async () => {
    const g = await groupOf(group.id)
    if (g.activeRunId) return null
    const messages = await messagesOf(group.id)
    return messages.filter((m) => m.runId === run1 && m.senderType === 'muse').length >= 2
      ? messages
      : null
  }, 'protocol relay run', 12_000)

  const startCalls = bridge.calls.filter((call) => call.method === 'session.start')
  assert.equal(startCalls.length, 2)
  assert.ok(
    startCalls.every(
      (call) =>
        call.params.title === 'Muse 群聊 · 真实协作群' &&
        (call.params.cookies === 'hatch_sess=phase-h-group-cookie' ||
          String(call.params.cookies).includes('hatch_sess=phase-h-group-cookie')),
    ),
  )
  const titleCalls = bridge.calls.filter((call) => call.method === 'session.start')
  const sessionA = bridge.sessions.get(a + ':grp-session-1')?.sessionId ?? ''
  const sessionB = bridge.sessions.get(b + ':grp-session-2')?.sessionId ?? ''
  assert.ok(sessionA && sessionB, 'both members should have isolated group sessions')
  assert.notEqual(sessionA, sessionB)
  assert.equal(titleCalls.length, 2)

  const sends = bridge.sent.filter((item) => item.sessionId === sessionA || item.sessionId === sessionB)
  assert.equal(sends.length, 2)
  assert.equal(sends[0].accountId, a)
  assert.equal(sends[0].sessionId, sessionA)
  assert.equal(sends[1].accountId, b)
  assert.equal(sends[1].sessionId, sessionB)

  const promptA = sends[0].text
  assert.ok(promptA.includes('真实协作群'))
  assert.ok(promptA.includes('你的群内角色：调研专家'))
  assert.ok(promptA.includes('你的接力顺序：第 1 位 / 共 2 位成员'))
  assert.ok(promptA.includes('接力圆桌（第 1/1 轮）'))
  assert.ok(promptA.includes('用户本轮消息：请基于附件协作'))
  assert.ok(promptA.includes('用户附带附件：brief.md（text/markdown）'))
  assert.ok(Array.isArray(sends[0].attachments))
  assert.equal(
    (sends[0].attachments as Array<{ filename: string }>)[0].filename,
    'brief.md',
  )

  const promptB = sends[1].text
  assert.ok(promptB.includes('你的群内角色：主笔文案'))
  assert.ok(promptB.includes('你的接力顺序：第 2 位 / 共 2 位成员'))
  assert.ok(promptB.includes('前序成员刚刚的产出'))
  assert.ok(promptB.includes('Proto Alpha（调研专家）'))
  assert.ok(promptB.includes('协议回复'))
  assert.ok(Array.isArray(sends[1].attachments))

  const mine1 = all1.filter((message) => message.runId === run1)
  assert.equal(mine1.length, 3)
  assert.equal(mine1[0].senderType, 'user')
  assert.deepEqual(mine1[0].attachments?.map((item) => item.filename), ['brief.md'])
  const replies1 = mine1.filter((message) => message.senderType === 'muse')
  assert.deepEqual(
    replies1.map((message) => message.senderName),
    ['Proto Alpha', 'Proto Beta'],
  )
  assert.ok(replies1.every((message) => message.round === 1 && message.status === 'completed'))
  assert.match(replies1[0].content, /^协议回复/)
  assert.ok(replies1[0].content.includes('附件=brief.md'))
  assert.ok(replies1[1].content.includes('附件=brief.md'))

  const detail1 = await groupOf(group.id)
  const memberA = detail1.members.find((member) => member.accountId === a)!
  const memberB = detail1.members.find((member) => member.accountId === b)!
  assert.equal(memberA.remoteSessionId, sessionA)
  assert.equal(memberB.remoteSessionId, sessionB)
  assert.equal(memberA.museId, bridge.identities.get(a))
  assert.equal(memberB.museId, bridge.identities.get(b))

  // Second message reuses the persisted group sessions (no new session.start).
  const sent2 = await app.inject({
    method: 'POST',
    url: `/api/groups/${group.id}/messages`,
    headers: H,
    payload: { content: '再补充一版收尾建议', mode: 'broadcast' },
  })
  assert.equal(sent2.statusCode, 200, sent2.body)
  const run2 = sent2.json().runId as string
  await waitFor(async () => {
    const g = await groupOf(group.id)
    if (g.activeRunId) return null
    const messages = await messagesOf(group.id)
    return messages.filter((m) => m.runId === run2 && m.senderType === 'muse').length >= 2
      ? messages
      : null
  }, 'protocol broadcast run', 12_000)
  assert.equal(bridge.count('session.start'), 2)
  const sendsAfter = bridge.sent.filter((item) => item.sessionId === sessionA || item.sessionId === sessionB)
  assert.equal(sendsAfter.length, 4)
  assert.deepEqual(
    sendsAfter.slice(2).map((item) => item.sessionId),
    [sessionA, sessionB],
  )

  // Abort: hold replies so the run stays active, then stop collaboration.
  bridge.hold.add(a)
  bridge.hold.add(b)
  const abortGroupRes = await app.inject({
    method: 'POST',
    url: '/api/groups',
    headers: H,
    payload: {
      name: '中止验证群',
      mode: 'relay',
      maxRounds: 3,
      members: [
        { accountId: a, role: '调研专家' },
        { accountId: b, role: '主笔文案' },
      ],
    },
  })
  assert.equal(abortGroupRes.statusCode, 200, abortGroupRes.body)
  const abortGroup = await json<MuseGroup>(abortGroupRes)
  const sentAbort = await app.inject({
    method: 'POST',
    url: `/api/groups/${abortGroup.id}/messages`,
    headers: H,
    payload: { content: '长任务请勿完成', mode: 'relay', rounds: 3 },
  })
  assert.equal(sentAbort.statusCode, 200, sentAbort.body)
  const runAbort = sentAbort.json().runId as string
  await waitFor(
    () => bridge.sent.some((item) => item.sessionId.startsWith('grp-session-') && item.accountId === a && item.text.includes('长任务请勿完成')),
    'held protocol chat.send',
    6000,
  )
  const heldSend = bridge.sent.find((item) => item.text.includes('长任务请勿完成'))!
  assert.equal(heldSend.sessionId, 'grp-session-3')

  const abortRes = await app.inject({
    method: 'POST',
    url: `/api/groups/${abortGroup.id}/abort`,
    headers: GET,
  })
  assert.equal(abortRes.statusCode, 200, abortRes.body)
  assert.equal(abortRes.json().aborted, true)

  await waitFor(
    async () => {
      const g = await groupOf(abortGroup.id)
      const messages = await messagesOf(abortGroup.id)
      return g.activeRunId === null && messages.some((m) => m.senderType === 'system')
        ? messages
        : null
    },
    'aborted group settled',
    6000,
  )
  const cancelForAbort = bridge.cancelCalls.filter(
    (item) => item.accountId === a && item.sessionId === heldSend.sessionId,
  )
  assert.ok(cancelForAbort.length >= 1)
  const abortMessages = await messagesOf(abortGroup.id)
  const abortRunMessages = abortMessages.filter((m) => m.runId === runAbort)
  assert.equal(abortRunMessages.filter((m) => m.senderType === 'muse').length, 0)
  const systemStop = abortRunMessages.find((m) => m.senderType === 'system')
  assert.ok(systemStop)
  assert.match(systemStop.content, /已停止本次协作/)
  const abortDetail = await groupOf(abortGroup.id)
  assert.equal(abortDetail.activeRunId, null)
  assert.ok(abortDetail.members.every((member) => member.status === 'idle'))
  assert.equal(
    bridge.sent.filter((item) => item.text.includes('长任务请勿完成')).length,
    1,
    'relay should stop before the second member sends after abort',
  )
})

/* ---------------------------------------------------------------------------- *
 * 4. Native peers.* manual flow & fleet auto-mesh closed loop
 * ---------------------------------------------------------------------------- */

test('Phase H: native peers.* manual flow & fleet auto-mesh closed loop', async (t) => {
  const dir = makeDir()
  const bridge = new PeerBridge()
  const { app } = await createApp({
    dir,
    vault: new MemoryVault(),
    background: false,
    seed: false,
    serveWeb: false,
    jitter: 0,
    bridge,
  })
  t.after(async () => {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const mk = async (name: string, driver: 'protocol' | 'mock' = 'protocol') => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/accounts',
      headers: H,
      payload: { name, driver, tags: [] },
    })
    assert.equal(created.statusCode, 200, created.body)
    const id = created.json().accountId as string
    if (driver === 'protocol') {
      const imported = await app.inject({
        method: 'POST',
        url: `/api/accounts/${id}/protocol/cookie`,
        headers: H,
        payload: { cookie: 'hatch_sess=phase-h-peers-cookie' },
      })
      assert.equal(imported.statusCode, 200, imported.body)
    }
    return id
  }
  const a = await mk('Proto A')
  const b = await mk('Proto B')
  const c = await mk('Proto C')
  const mockId = await mk('Mock One', 'mock')
  const museA = bridge.identities.get(a)!
  const museB = bridge.identities.get(b)!
  const museC = bridge.identities.get(c)!

  const overviewOf = async (id: string) => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/accounts/${id}/protocol/peers`,
      headers: GET,
    })
    assert.equal(res.statusCode, 200, res.body)
    return json<PeerAccountOverview>(res)
  }

  // Driver guard on network RPCs
  const blocked = await app.inject({
    method: 'GET',
    url: `/api/accounts/${mockId}/protocol/peers`,
    headers: GET,
  })
  assert.equal(blocked.statusCode, 400)
  assert.equal(blocked.json().error, '仅 Protocol 驱动支持此操作')
  const meshBlocked = await app.inject({
    method: 'POST',
    url: '/api/protocol/peers/auto-mesh',
    headers: H,
    payload: { accountIds: [a, mockId] },
  })
  assert.equal(meshBlocked.statusCode, 400)
  assert.equal(meshBlocked.json().error, '仅 Protocol 驱动支持此操作')

  // 1) Initial overview
  const initial = await overviewOf(a)
  assert.equal(initial.status.museId, museA)
  assert.equal(initial.status.supported, true)
  assert.equal(initial.status.availability, 'available')
  assert.deepEqual(initial.status.features, ['invites', 'inbox', 'requests'])
  assert.equal(initial.peers.length, 0)
  assert.equal(initial.inbox.length, 0)
  assert.equal(initial.requests.length, 0)

  // 2) Manual invite: empty-body POST is allowed by allowEmptyPost
  const invite1Res = await app.inject({
    method: 'POST',
    url: `/api/accounts/${a}/protocol/peers/invite`,
    headers: GET,
  })
  assert.equal(invite1Res.statusCode, 200, invite1Res.body)
  const invite1 = invite1Res.json() as { inviteId: string; link: string; status?: string }
  assert.ok(invite1.inviteId)
  assert.match(invite1.link, /invite_id=/)

  const accept1 = await app.inject({
    method: 'POST',
    url: `/api/accounts/${b}/protocol/peers/accept-invite`,
    headers: H,
    payload: { inviteLink: invite1.link },
  })
  assert.equal(accept1.statusCode, 200, accept1.body)
  assert.equal(accept1.json().ok, true)

  const afterAccept = await overviewOf(a)
  assert.equal(afterAccept.inbox.length, 1)
  assert.equal(afterAccept.inbox[0].fromMuseId, museB)
  assert.equal(afterAccept.inbox[0].inviteId, invite1.inviteId)
  const delivery1 = afterAccept.inbox[0].deliveryId

  // Decline removes the inbox delivery without creating a request
  const declined = await app.inject({
    method: 'POST',
    url: `/api/accounts/${a}/protocol/peers/inbox/${encodeURIComponent(delivery1)}/decline`,
    headers: GET,
  })
  assert.equal(declined.statusCode, 200, declined.body)
  const afterDecline = await overviewOf(a)
  assert.equal(afterDecline.inbox.length, 0)
  assert.equal(afterDecline.requests.length, 0)
  assert.equal(afterDecline.peers.length, 0)

  // 3) Second manual invite with note → accept by inviteId → inbox accept → request confirm
  const invite2Res = await app.inject({
    method: 'POST',
    url: `/api/accounts/${a}/protocol/peers/invite`,
    headers: H,
    payload: { note: '合作共赢' },
  })
  assert.equal(invite2Res.statusCode, 200, invite2Res.body)
  const invite2 = invite2Res.json() as { inviteId: string; link: string }
  assert.equal(
    bridge.calls.filter((call) => call.method === 'peers.invite.create').at(-1)?.params.note,
    '合作共赢',
  )
  const accept2 = await app.inject({
    method: 'POST',
    url: `/api/accounts/${b}/protocol/peers/accept-invite`,
    headers: H,
    payload: { inviteId: invite2.inviteId },
  })
  assert.equal(accept2.statusCode, 200, accept2.body)
  const inboxA = await overviewOf(a)
  assert.equal(inboxA.inbox.length, 1)
  const delivery2 = inboxA.inbox[0].deliveryId

  const acceptedInbox = await app.inject({
    method: 'POST',
    url: `/api/accounts/${a}/protocol/peers/inbox/${encodeURIComponent(delivery2)}/accept`,
    headers: GET,
  })
  assert.equal(acceptedInbox.statusCode, 200, acceptedInbox.body)
  const pendingA = await overviewOf(a)
  assert.equal(pendingA.inbox.length, 0)
  assert.equal(pendingA.requests.length, 1)
  const request = pendingA.requests[0]
  assert.equal(request.peerMuseId, museB)
  assert.ok(request.sasCode)

  const confirmed = await app.inject({
    method: 'POST',
    url: `/api/accounts/${a}/protocol/peers/requests/${encodeURIComponent(request.relationshipGenerationId)}/confirm`,
    headers: GET,
  })
  assert.equal(confirmed.statusCode, 200, confirmed.body)
  assert.equal(confirmed.json().ok, true)
  assert.equal(confirmed.json().sasCode, request.sasCode)

  const connectedA = await overviewOf(a)
  const connectedB = await overviewOf(b)
  assert.deepEqual(
    connectedA.peers.map((peer) => peer.museId),
    [museB],
  )
  assert.deepEqual(
    connectedB.peers.map((peer) => peer.museId),
    [museA],
  )
  assert.ok(connectedA.peers[0].connectionId)
  assert.ok(connectedA.activity.length >= 1)
  assert.match(connectedA.activity[0].summary ?? '', /建立 Peer 互联/)

  // Disconnect clears both sides
  const disconnected = await app.inject({
    method: 'POST',
    url: `/api/accounts/${a}/protocol/peers/disconnect`,
    headers: H,
    payload: { museId: museB },
  })
  assert.equal(disconnected.statusCode, 200, disconnected.body)
  assert.equal((await overviewOf(a)).peers.length, 0)
  assert.equal((await overviewOf(b)).peers.length, 0)

  // 4) Fleet Auto-Mesh on 3 connected candidates
  const invitesBeforeMesh = bridge.count('peers.invite.create')
  const inboxBeforeMesh = bridge.count('peers.inbox.accept')
  const confirmBeforeMesh = bridge.count('peers.request.confirm')
  const meshRes = await app.inject({
    method: 'POST',
    url: '/api/protocol/peers/auto-mesh',
    headers: H,
    payload: { accountIds: [a, b, c] },
  })
  assert.equal(meshRes.statusCode, 200, meshRes.body)
  const mesh = await json<PeerAutoMeshResponse>(meshRes)
  assert.equal(mesh.ok, true)
  assert.equal(mesh.totalPairs, 3)
  assert.equal(mesh.connected, 3)
  assert.equal(mesh.pending, 0)
  assert.equal(mesh.failed, 0)
  assert.equal(mesh.pairs.length, 3)
  assert.ok(mesh.pairs.every((pair) => pair.status === 'connected'))
  const pairKey = (pair: PeerAutoMeshPairResult) => `${pair.accountAId}:${pair.accountBId}`
  const pairMap = new Map(mesh.pairs.map((pair) => [pairKey(pair), pair]))
  assert.ok(pairMap.has(`${a}:${b}`))
  assert.ok(pairMap.has(`${a}:${c}`))
  assert.ok(pairMap.has(`${b}:${c}`))
  for (const pair of mesh.pairs) {
    assert.ok(pair.inviteId)
    assert.ok(pair.inviteLink)
    assert.ok(pair.inviteToken)
    assert.ok(pair.sasCode)
    assert.ok(pair.message.includes('互联已生效'))
  }
  assert.equal(bridge.count('peers.invite.create') - invitesBeforeMesh, 3)
  assert.equal(bridge.count('peers.inbox.accept') - inboxBeforeMesh, 3)
  assert.equal(bridge.count('peers.request.confirm') - confirmBeforeMesh, 3)
  assert.equal((await overviewOf(a)).peers.length, 2)
  assert.deepEqual(
    (await overviewOf(b)).peers.map((peer) => peer.museId).sort(),
    [museA, museC].sort(),
  )
  assert.deepEqual(
    (await overviewOf(c)).peers.map((peer) => peer.museId).sort(),
    [museA, museB].sort(),
  )

  // Idempotent re-run: all pairs already connected, no new invites
  const rerunRes = await app.inject({
    method: 'POST',
    url: '/api/protocol/peers/auto-mesh',
    headers: H,
    payload: { accountIds: [a, b, c] },
  })
  assert.equal(rerunRes.statusCode, 200, rerunRes.body)
  const rerun = await json<PeerAutoMeshResponse>(rerunRes)
  assert.equal(rerun.ok, true)
  assert.equal(rerun.totalPairs, 3)
  assert.equal(rerun.connected, 3)
  assert.equal(rerun.failed, 0)
  assert.ok(rerun.pairs.every((pair) => pair.status === 'already_connected'))
  assert.equal(bridge.count('peers.invite.create') - invitesBeforeMesh, 3)

  // 5) Reset mesh & verify partial failure isolation (A fails to create, B↔C still succeeds)
  for (const [from, to] of [
    [a, b],
    [a, c],
    [b, c],
  ] as const) {
    const res = await app.inject({
      method: 'POST',
      url: `/api/accounts/${from}/protocol/peers/disconnect`,
      headers: H,
      payload: { museId: to === a ? museA : to === b ? museB : museC },
    })
    assert.equal(res.statusCode, 200, res.body)
  }
  assert.equal((await overviewOf(a)).peers.length, 0)
  assert.equal((await overviewOf(b)).peers.length, 0)
  assert.equal((await overviewOf(c)).peers.length, 0)

  bridge.failInviteCreateFor.add(a)
  const partialRes = await app.inject({
    method: 'POST',
    url: '/api/protocol/peers/auto-mesh',
    headers: H,
    payload: { accountIds: [a, b, c] },
  })
  assert.equal(partialRes.statusCode, 200, partialRes.body)
  const partial = await json<PeerAutoMeshResponse>(partialRes)
  assert.equal(partial.ok, false)
  assert.equal(partial.totalPairs, 3)
  assert.equal(partial.connected, 1)
  assert.equal(partial.pending, 0)
  assert.equal(partial.failed, 2)
  const partialMap = new Map(partial.pairs.map((pair) => [pairKey(pair), pair]))
  assert.equal(partialMap.get(`${a}:${b}`)?.status, 'failed')
  assert.match(partialMap.get(`${a}:${b}`)?.message ?? '', /模拟邀请创建失败/)
  assert.equal(partialMap.get(`${a}:${c}`)?.status, 'failed')
  assert.equal(partialMap.get(`${b}:${c}`)?.status, 'connected')
  assert.equal((await overviewOf(a)).peers.length, 0)
  assert.deepEqual(
    (await overviewOf(b)).peers.map((peer) => peer.museId),
    [museC],
  )
  assert.deepEqual(
    (await overviewOf(c)).peers.map((peer) => peer.museId),
    [museB],
  )

  // Repair: clearing the fault lets the remaining pairs converge
  bridge.failInviteCreateFor.clear()
  const repairRes = await app.inject({
    method: 'POST',
    url: '/api/protocol/peers/auto-mesh',
    headers: H,
    payload: { accountIds: [a, b, c] },
  })
  assert.equal(repairRes.statusCode, 200, repairRes.body)
  const repair = await json<PeerAutoMeshResponse>(repairRes)
  assert.equal(repair.ok, true)
  assert.equal(repair.totalPairs, 3)
  assert.equal(repair.connected, 3)
  assert.equal(repair.failed, 0)
  const repairMap = new Map(repair.pairs.map((pair) => [pairKey(pair), pair]))
  assert.equal(repairMap.get(`${a}:${b}`)?.status, 'connected')
  assert.equal(repairMap.get(`${a}:${c}`)?.status, 'connected')
  assert.equal(repairMap.get(`${b}:${c}`)?.status, 'already_connected')
  assert.equal((await overviewOf(a)).peers.length, 2)
})
