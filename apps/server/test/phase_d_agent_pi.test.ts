import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import {
  AgentSession,
  AgentSkill,
  AgentTreeResponse,
  BatchPreview,
  ChatResponse,
  CompactSessionResponse,
  PromptTemplate,
} from '@muse/shared'
import { tools } from '../src/agent/contracts.js'
import type { AgentStepMessage, AgentStepResult } from '../src/agent/llm.js'
import { LLM_ALLOWED_TOOLS } from '../src/agent/master.js'
import { dateAt } from '../src/core/activity.js'
import { renderPromptContent } from '../src/core/prompts.js'
import type { BridgeTransport } from '../src/drivers/muse/bridge.js'
import { createApp } from '../src/routes/app.js'
import { MemoryVault } from '../src/vault/index.js'

class ChatBridge implements BridgeTransport {
  calls: { method: string; params: Record<string, unknown> }[] = []
  async call<T>(_proxy: string, method: string, params: Record<string, unknown>): Promise<T> {
    this.calls.push({ method, params })
    switch (method) {
      case 'account.verify':
      case 'vm.health':
      case 'chat.cancel':
        return { ok: true } as T
      case 'session.start':
        return { sessionId: 'live' } as T
      case 'chat.send':
        return { sent: true, sessionId: params.sessionId ?? 'live' } as T
      case 'chat.history':
        return { events: [], maxSeq: 0, sessionId: params.sessionId } as T
      case 'approvals.list':
        return { approvals: [] } as T
      default:
        throw new Error(method)
    }
  }
  async closeAccount() {}
  async closeAll() {}
}

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'muse-phase-d-'))
  const bridge = new ChatBridge()
  const options = { dir, bridge, vault: new MemoryVault(), background: false, seed: false, jitter: 0 }
  let instance = await createApp(options)
  t.after(async () => {
    await instance.app.close()
    await rm(dir, { recursive: true, force: true })
  })
  async function restart() {
    await instance.app.close()
    instance = await createApp(options)
    return instance
  }
  const request = (
    url: string,
    payload?: object,
    method: 'POST' | 'GET' | 'PATCH' | 'DELETE' | 'PUT' = payload ? 'POST' : 'GET',
  ) => instance.app.inject({ method, url: '/api/' + url, payload })
  async function json(url: string, payload?: object, method?: 'PATCH' | 'DELETE' | 'PUT') {
    const res = await request(url, payload, method)
    assert.equal(res.statusCode, 200, res.body)
    return res.json()
  }
  const chat = async (message: string, opts = {}) =>
    ChatResponse.parse(await json('agent/chat', { message, ...opts }))
  const tree = async (id: string) => AgentTreeResponse.parse(await json(`agent/sessions/${id}/tree`))
  const enable = () =>
    json('settings', { ...instance.fleet.prefs.value, enabled: true, apiKey: 'test-only' }, 'PUT')
  async function protocol() {
    const { accountId } = await instance.fleet.create({
      driver: 'protocol',
      name: 'Muse A',
      tags: ['研究'],
    })
    await instance.fleet.importMuseCookie(accountId, { cookie: 'fixture_token' })
    return accountId
  }
  const mock = () => instance.fleet.create({ driver: 'mock', name: 'Mock A', tags: ['研究'] })
  return { ...instance, bridge, request, json, chat, tree, restart, enable, protocol, mock }
}

test('editable prompt defaults, deduplicated variables, restart and CRUD refresh', async (t) => {
  const { json, request, fleet, restart } = await fixture(t)
  const builtins = PromptTemplate.array().parse(await json('prompts'))
  assert.equal(builtins.length, 4)
  assert.ok(builtins.every((p) => p.builtin))
  const slot = fleet.prompts.get('linuxdo-277')
  assert.equal(slot.id, 'tpl-linuxdo-3354626-277')
  assert.equal(slot.sourceUrl, 'https://linux.do/t/topic/3354626/277')
  assert.ok(slot.pinned)
  assert.match(slot.content, /^【提示：可在提示词中心/)
  assert.deepEqual(fleet.prompts.get('role-init').variables, ['role', 'style'])
  assert.deepEqual(fleet.prompts.get('deep-research').variables, ['topic', 'focus'])
  assert.deepEqual(fleet.prompts.get('data-extract').variables, ['target', 'fields'])
  const refresh: string[] = []
  fleet.hub.subscribe((event) => {
    if (event.type === 'refresh') refresh.push(event.resource)
  })
  await json('prompts/' + slot.id, { content: '自定义永久规则' }, 'PATCH')
  const input = { name: '自定义', slug: 'custom', content: '{{ a.b-c }} {{a.b-c}} {{item}} {{missing}}' }
  const p = PromptTemplate.parse(await json('prompts', input))
  assert.deepEqual(p.variables, ['a.b-c', 'missing'])
  assert.equal(renderPromptContent(p.content, { 'a.b-c': '$&' }), '$& $& {{item}} {{missing}}')
  assert.equal(renderPromptContent('{{constructor}} {{x}}', { x: '' }), '{{constructor}} ')
  assert.equal((await request('prompts', input)).statusCode, 400)
  const edited = await json('prompts/' + p.id, { content: '{{new}}', pinned: true }, 'PATCH')
  assert.deepEqual(edited.variables, ['new'])
  assert.equal(edited.pinned, true)
  await json('prompts/' + p.id, undefined, 'DELETE')
  assert.throws(() => fleet.prompts.get('custom'), /不存在/)
  assert.deepEqual(refresh, Array(4).fill('prompts'))
  const reopened = await restart()
  assert.equal(reopened.fleet.prompts.get(slot.id).content, '自定义永久规则')
  assert.equal(reopened.fleet.prompts.list().length, 4)
})

test('Protocol injection renders account, local date and overrides, read/cancel stay scoped', async (t) => {
  const { json, request, fleet, protocol, mock, master, bridge } = await fixture(t)
  const accountId = await protocol()
  const tpl = fleet.prompts.create({ name: '欢迎', content: '{{accountName}} {{date}} {{role}}' })
  const endpoint = `accounts/${accountId}/protocol/inject`
  const result = await json(endpoint, {
    slug: tpl.slug,
    variables: { role: '审计' },
    sessionId: 'live-1',
  })
  const rendered = `Muse A ${dateAt(fleet.prefs.value.timezone)} 审计`
  assert.deepEqual(result, {
    ok: true,
    accountId,
    templateId: tpl.id,
    templateName: tpl.name,
    renderedLength: rendered.length,
    sessionId: 'live-1',
  })
  assert.equal(bridge.calls.at(-1)?.params.text, rendered)
  await json(endpoint, {
    customInstruction: '{{accountName}} {{date}}',
    variables: { accountName: '别名', date: '昨天' },
  })
  assert.equal(bridge.calls.at(-1)?.params.text, '别名 昨天')
  assert.equal((await request(endpoint, {})).statusCode, 400)
  assert.equal(
    (await request(`accounts/${(await mock()).accountId}/protocol/inject`, { templateId: tpl.id }))
      .statusCode,
    400,
  )
  const args = { accountId, sessionId: 'live-1' }
  await master.call('read_muse_chat', { ...args, limit: 7 })
  assert.equal(bridge.calls.at(-1)?.method, 'chat.history')
  assert.equal(bridge.calls.at(-1)?.params.limit, 7)
  await assert.rejects(master.call('read_muse_chat', { ...args, limit: 31 }))
  await master.call('cancel_muse_chat', args)
  assert.equal(bridge.calls.at(-1)?.method, 'chat.cancel')
  assert.equal(bridge.calls.at(-1)?.params.sessionId, 'live-1')
})

test('prompt preview isolates drivers, freezes targets and requires real dispatch confirmation', async (t) => {
  const { json, request, protocol, mock, fleet, chat } = await fixture(t)
  const accountId = await protocol()
  const mockAccount = await mock()
  const path = 'prompts/tpl-fleet-role-init/preview-inject'
  const payload = { driver: 'protocol', tag: '研究', variables: { role: '调研', style: '精炼' } }
  assert.equal((await request(path, { accountIds: [mockAccount.accountId, accountId] })).statusCode, 400)
  assert.match((await chat('/inject linuxdo-277')).message, /明确选择派发范围/)
  const toolCard = await json('tools/preview_prompt_injection', { ...payload, slug: 'role-init' })
  assert.equal(toolCard.confirmToken, undefined)
  const card = BatchPreview.parse(await json(path, payload))
  assert.deepEqual(card.targets, [accountId])
  assert.equal(card.strategy, 'broadcast')
  assert.match(card.route, /^\[提示词注入\] 研究/)
  assert.match(card.instruction, /调研.*精炼/)
  assert.ok(card.confirmToken)
  const confirmation = { batchId: card.id, confirmed: true }
  assert.equal((await request('batches/dispatch', confirmation)).statusCode, 400)
  assert.equal(fleet.dispatch.batch(card.id).status, 'preview')
  await json('batches/dispatch', { ...confirmation, confirmToken: card.confirmToken })
  await fleet.dispatch.idle()
  assert.equal(fleet.dispatch.batch(card.id).status, 'dispatched')
})

test('skills CRUD, lean enabled-only catalog and opt-in loading preserve twelve core tools', async (t) => {
  const { json, fleet, master, restart } = await fixture(t)
  assert.equal(Object.entries(tools).length, 12)
  for (const name of [
    'list_prompt_templates',
    'preview_prompt_injection',
    'list_skills',
    'load_skill',
    'read_muse_chat',
    'cancel_muse_chat',
  ] as const) {
    assert.ok(LLM_ALLOWED_TOOLS.has(name))
    assert.equal(Object.prototype.propertyIsEnumerable.call(tools, name), false)
  }
  const builtins = AgentSkill.array().parse(await json('skills'))
  assert.equal(builtins.length, 4)
  const skill = AgentSkill.parse(
    await json('skills', {
      name: '审阅',
      slug: 'review',
      description: '审阅\n报告',
      instructions: '只加载时展示',
      triggers: ['审阅'],
    }),
  )
  const catalog = fleet.skills.buildSkillCatalogText()
  assert.equal(catalog.split('\n').length, 5)
  assert.match(catalog, /review/)
  assert.doesNotMatch(catalog, /只加载时展示/)
  assert.doesNotMatch(JSON.stringify(await master.call('list_skills', {})), /只加载时展示/)
  assert.equal((await json('tools/load_skill', { slug: 'review' })).instructions, skill.instructions)
  await json('skills/' + skill.id, { enabled: false }, 'PATCH')
  assert.doesNotMatch(fleet.skills.buildSkillCatalogText(), /review\b/)
  await assert.rejects(master.call('load_skill', { slug: 'review' }), /停用/)
  await json('skills/' + skill.id, undefined, 'DELETE')
  assert.throws(() => fleet.skills.get(skill.id), /不存在/)
  await json('skills/' + builtins[0].id, { instructions: '持久化的技能' }, 'PATCH')
  assert.equal((await restart()).fleet.skills.get(builtins[0].id).instructions, '持久化的技能')
})

test('session tree survives restart, forks, switches, compacts and exports only the active path', async (t) => {
  const { json, request, chat, tree, mock, restart } = await fixture(t)
  await mock()
  const session = AgentSession.parse(await json('agent/sessions', { title: '分支测试' }))
  const sessionId = session.id
  const url = 'agent/sessions/' + sessionId
  const first = await chat('/fleet', { sessionId })
  const preview = await chat('/inject linuxdo-277 mock tag=研究 第一分支', { sessionId })
  assert.match(preview.preview!.instruction, /第一分支/)
  const fork = await chat('/help', { sessionId, parentNodeId: first.nodeId })
  const before = await tree(sessionId)
  assert.equal(before.session.nodeCount, 6)
  assert.equal(before.session.branchCount, 2)
  assert.equal(before.activePath.at(-1)?.id, fork.nodeId)
  assert.equal(before.activePath[2].parentId, first.nodeId)
  assert.equal(before.activePath[2].id, fork.parentNodeId)
  assert.ok(before.nodes.some((n) => n.id === preview.nodeId))
  const other = await chat('/fleet')
  assert.ok(other.sessionId)
  assert.equal((await request(url, { activeNodeId: other.nodeId }, 'PATCH')).statusCode, 400)
  assert.equal(
    (await request('agent/chat', { sessionId, message: '越界', parentNodeId: other.nodeId })).statusCode,
    400,
  )
  assert.equal((await tree(sessionId)).session.nodeCount, 6)
  await json(url, { activeNodeId: preview.nodeId, title: '复盘' }, 'PATCH')
  const { fleet } = await restart()
  const restored = await tree(sessionId)
  assert.equal(restored.session.title, '复盘')
  assert.equal(restored.activePath.at(-1)?.id, preview.nodeId)
  assert.equal(restored.session.branchCount, 2)
  const summary = await chat('/compact', { sessionId })
  assert.ok(summary.message.length <= 800)
  assert.match(summary.message, /会话记忆/)
  const after = await tree(sessionId)
  assert.equal(after.activePath.length, 5)
  assert.equal(after.activePath.at(-1)?.role, 'compact')
  assert.equal(after.session.activeNodeId, summary.nodeId)
  assert.equal(fleet.agentSessions.getContextHistory(sessionId, summary.nodeId!, 20).length, 1)
  const exported = await request(url + '/export')
  assert.match(exported.headers['content-type']!, /text\/markdown; charset=utf-8/)
  assert.match(String(exported.headers['content-disposition']), /attachment/)
  assert.match(exported.body, /^# 复盘/)
  assert.match(exported.body, /## 用户 · \d{4}-/)
  assert.match(exported.body, /工具 get_fleet_summary/)
  assert.match(exported.body, /批次预览/)
  assert.ok(exported.body.includes('第一分支'))
  assert.ok(!exported.body.includes(preview.preview!.confirmToken!))
  assert.doesNotMatch(exported.body, /模板快捷命令/)
  const compact = CompactSessionResponse.parse(await json(url + '/compact', {}))
  assert.equal(compact.compactedCount, 1)
  assert.equal(compact.compactNode.parentId, summary.nodeId)
  assert.equal(compact.compactNode.content, summary.message)
  await chat('/reconcile', { sessionId, parentNodeId: null })
  assert.equal((await tree(sessionId)).activePath.length, 2)
  assert.equal((await json('agent/sessions')).length, 2)
  await json(url, undefined, 'DELETE')
  assert.equal((await request(url + '/tree')).statusCode, 404)
  assert.equal(fleet.db.one('SELECT 1 FROM agent_nodes WHERE sessionId=?', sessionId), undefined)
})

test('steering is bounded, isolated by session and drained between steps with dynamic skill loading', async (t) => {
  const { fleet, master, json, chat, tree, enable, mock } = await fixture(t)
  await mock()
  await enable()
  const sessions = fleet.agentSessions
  const sessionId = sessions.createSession().id
  const other = sessions.createSession().id
  for (let i = 0; i < 11; i++) sessions.pushSteering(other, String(i))
  assert.deepEqual(
    sessions.peekSteering(other),
    Array.from({ length: 10 }, (_, i) => String(i + 1)),
  )
  const steer = (note: string) => json(`agent/sessions/${sessionId}/steer`, { note })
  assert.deepEqual(await steer('开始前'), { ok: true, pendingSteering: ['开始前'] })
  const rounds: Parameters<typeof master.reports.llm.agentStep>[] = []
  t.mock.method(
    master.reports.llm,
    'agentStep',
    async (...params: Parameters<typeof master.reports.llm.agentStep>): Promise<AgentStepResult> => {
      rounds.push(structuredClone(params))
      if (rounds.length === 1) await steer('改用模拟组')
      const calls = [
        { name: 'load_skill', args: { slug: 'prompt-rollout' } },
        { name: 'list_prompt_templates', args: {} },
        { name: 'get_fleet_summary', args: {} },
        { name: 'list_muses', args: { driver: 'mock' } },
        { name: 'preview_prompt_injection', args: { slug: 'linuxdo-277', driver: 'mock' } },
      ]
      return { content: null, toolCalls: [{ id: 'r' + rounds.length, ...calls[rounds.length - 1] }] }
    },
  )
  const response = await chat('/skill fleet-diagnostics 检查并预览', {
    sessionId,
    activeSkills: ['quality-audit'],
    steeringNote: '只读检查',
  })
  assert.equal(rounds.length, 5)
  assert.equal(rounds[0][0].at(-1)?.content, '检查并预览')
  assert.match(rounds[0][3]!, /prompt-rollout/)
  const guide = fleet.skills.get('prompt-rollout').instructions
  assert.ok(!rounds[0][3]!.includes(guide))
  assert.equal(rounds[0][4]?.length, 2)
  assert.ok(rounds[1][4]?.includes(guide))
  assert.ok(rounds[1][0].some((m) => m.role === 'tool' && m.content?.includes('list_prompt_templates')))
  assert.deepEqual(rounds[0][5], ['开始前', '只读检查'])
  assert.deepEqual(rounds[1][5], ['开始前', '只读检查', '改用模拟组'])
  assert.deepEqual(response.appliedSteering, rounds[1][5])
  assert.deepEqual(response.loadedSkills, ['quality-audit', 'fleet-diagnostics', 'prompt-rollout'])
  assert.equal(response.preview?.driver, 'mock')
  assert.equal(response.toolTrace?.length, 5)
  const persisted = await tree(sessionId)
  assert.deepEqual(persisted.pendingSteering, [])
  assert.deepEqual(persisted.activePath.at(-1)?.loadedSkills, response.loadedSkills)
  assert.deepEqual(persisted.activePath.at(-1)?.appliedSteering, response.appliedSteering)
  assert.equal(sessions.peekSteering(other).length, 10)
})

test('model requests carry only selected instructions, user steering and capped Chinese checkpoints', async (t) => {
  const { enable, chat, fleet, json } = await fixture(t)
  await enable()
  const requests: { messages: Array<{ role: string; content: string }> }[] = []
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)))
    const content = requests.length === 1 ? '已完成检查' : '记忆'.repeat(450)
    return Response.json({ choices: [{ message: { content } }] })
  })
  const reply = await chat('健康检查', {
    activeSkills: ['fleet-diagnostics'],
    steeringNote: '先看协议账号',
  })
  assert.equal(reply.message, '已完成检查')
  const system = requests[0].messages[0].content
  assert.ok(system.includes(fleet.skills.get('fleet-diagnostics').instructions))
  assert.match(system, /shard-orchestrator/)
  assert.ok(!system.includes(fleet.skills.get('shard-orchestrator').instructions))
  assert.equal(requests[0].messages.at(-1)?.role, 'user')
  assert.match(requests[0].messages.at(-1)!.content, /先看协议账号/)
  const result = CompactSessionResponse.parse(
    await json(`agent/sessions/${reply.sessionId}/compact`, {}),
  )
  assert.equal(result.compactNode.content.length, 800)
  assert.match(requests[1].messages[0].content, /800/)
  assert.match(requests[1].messages[1].content, /健康检查.*已完成检查/)
})

test('slash commands precede model routing and high-risk calls remain explicitly refused', async (t) => {
  const { chat, enable, mock, master } = await fixture(t)
  await mock()
  await enable()
  let called = 0
  let name = 'dispatch_batch'
  const contexts: AgentStepMessage[][] = []
  t.mock.method(master.reports.llm, 'agentStep', async (messages: AgentStepMessage[]) => {
    called++
    contexts.push(messages)
    return { content: null, toolCalls: [{ id: 'bad', name, args: {} }] }
  })
  const help = await chat('/help')
  assert.match(help.message, /linuxdo-277/)
  assert.match(help.message, /fleet-diagnostics/)
  const sessionId = help.sessionId
  const fleet = await chat('/fleet', { sessionId })
  assert.match(fleet.message, /舰队概览/)
  assert.match((await chat('/reconcile')).message, /对账/)
  assert.deepEqual((await chat('/skill fleet-diagnostics')).loadedSkills, ['fleet-diagnostics'])
  for (const command of ['/inject linuxdo-277', '/linuxdo-277']) {
    const result = await chat(command)
    assert.equal(result.preview?.status, 'preview')
    assert.equal(result.slashCommand, command.split(' ')[0])
  }
  assert.equal(called, 0)
  for (const forbidden of ['dispatch_batch', 'run_schedule'] as const) {
    name = forbidden
    assert.ok(!LLM_ALLOWED_TOOLS.has(forbidden))
    const res = await chat('派发任务', { sessionId, parentNodeId: help.nodeId })
    assert.match(res.message, /人工确认/)
    assert.equal(res.toolTrace?.[0].ok, false)
    assert.equal(res.toolTrace?.[0].name, name)
    assert.deepEqual(
      contexts.at(-1)?.map((m) => m.content),
      ['/help', help.message, '派发任务'],
    )
  }
})
