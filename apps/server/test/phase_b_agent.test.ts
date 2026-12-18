import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Responses } from '@muse/shared'
import type {
  Account,
  BatchPreview,
  ChatResponse,
  ConnectorTokenResponse,
  PlanBatchResult,
} from '@muse/shared'
import { createApp } from '../src/routes/app.js'
import { MemoryVault } from '../src/vault/index.js'
import { MockDriver, eventBase } from '../src/drivers/mock.js'
import type { AgentStepMessage, AgentStepResult } from '../src/agent/llm.js'
import type { FleetSummary as MasterFleetSummary, ReconcileResult as MasterReconcileResult } from '../src/agent/master.js'

const H = { host: '127.0.0.1:4317', 'content-type': 'application/json' }

async function createFixture() {
  const dir = await mkdtemp(join(tmpdir(), 'muse-pb-'))
  const vault = new MemoryVault()
  const inst = await createApp({
    dir,
    vault,
    mock: new MockDriver(dir, 30),
    background: false,
    seed: false,
    jitter: 0,
  })
  const { app, fleet, master } = inst
  const mockAcc = (
    await app.inject({
      method: 'POST',
      url: '/api/accounts',
      headers: H,
      payload: { name: 'Mock 01', driver: 'mock', tags: ['调研组'] },
    })
  ).json<Account>()
  const connAcc = (
    await app.inject({
      method: 'POST',
      url: '/api/accounts',
      headers: H,
      payload: { name: 'Connector 01', driver: 'connector', tags: ['调研组'] },
    })
  ).json<Account>()
  const tok = (
    await app.inject({
      method: 'POST',
      url: `/api/accounts/${connAcc.accountId}/connector-token`,
      headers: H,
      payload: {},
    })
  ).json<ConnectorTokenResponse>()
  const handshake = await app.inject({
    method: 'POST',
    url: tok.pullUrl,
    headers: { host: H.host, authorization: `Bearer ${tok.token}` },
  })
  assert.equal(handshake.statusCode, 200)
  const protoAcc = (
    await app.inject({
      method: 'POST',
      url: '/api/accounts',
      headers: H,
      payload: { name: 'Real Proto 01', driver: 'protocol', tags: ['调研组'] },
    })
  ).json<Account>()
  const cleanup = async () => {
    await app.close()
    await rm(dir, { recursive: true, force: true })
  }
  return { app, fleet, master, dir, vault, mockAcc, connAcc, protoAcc, cleanup }
}

async function enableLlm(
  app: Awaited<ReturnType<typeof createApp>>['app'],
  fleet: Awaited<ReturnType<typeof createApp>>['fleet'],
) {
  const res = await app.inject({
    method: 'PUT',
    url: '/api/settings',
    headers: H,
    payload: { ...fleet.prefs.value, enabled: true, apiKey: 'test-key' },
  })
  assert.equal(res.statusCode, 200, res.body)
}

test('Phase B: get_fleet_summary and driver-filtered list_muses with driver labels', async () => {
  const fx = await createFixture()
  try {
    const { master, mockAcc, connAcc } = fx

    const summary = (await master.call('get_fleet_summary', {})) as MasterFleetSummary
    assert.equal(summary.total, 3)
    assert.deepEqual(summary.drivers, { protocol: 1, connector: 1, mock: 1 })
    assert.equal(summary.connections.online, 2)
    assert.equal(summary.connections.auth_required, 1)
    assert.equal(summary.executions.idle, 3)
    assert.equal(summary.pendingApprovals, 0)
    assert.ok(summary.tags.includes('调研组'))
    assert.equal(summary.online, 2)
    assert.equal(summary.idle, 2)

    const protoOnly = (await master.call('list_muses', { driver: 'protocol' })) as Account[]
    assert.equal(protoOnly.length, 1)
    assert.equal(protoOnly[0].driver, 'protocol')
    assert.equal(protoOnly[0].accountId, fx.protoAcc.accountId)

    const connOnly = (await master.call('list_muses', { driver: 'connector' })) as Account[]
    assert.deepEqual(
      connOnly.map((a) => a.accountId),
      [connAcc.accountId],
    )
    const mockOnly = (await master.call('list_muses', { driver: 'mock', tag: '调研组' })) as Account[]
    assert.deepEqual(
      mockOnly.map((a) => a.accountId),
      [mockAcc.accountId],
    )

    const idleOnly = (await master.call('list_muses', { onlyIdle: true })) as Account[]
    assert.equal(idleOnly.length, 2)
    assert.ok(idleOnly.every((a) => a.connection === 'online'))
    assert.ok(!idleOnly.some((a) => a.driver === 'protocol'))

    // Presentations ALWAYS include driver labels + connection/execution/freshness/tags
    const overview = await master.chat('舰队概览')
    assert.match(overview.message, /\[真实协议\]/)
    assert.match(overview.message, /\[Connector\]/)
    assert.match(overview.message, /\[模拟\]/)
    assert.match(overview.message, /待审批/)
    assert.match(overview.message, /调研组/)

    const protoMsg = await master.chat('真实协议账号')
    assert.match(protoMsg.message, /\[真实协议\]/)
    assert.ok(!protoMsg.message.includes('[模拟]'))
    assert.match(protoMsg.message, /connection=auth_required/)
    assert.match(protoMsg.message, /execution=idle/)
    assert.match(protoMsg.message, /freshness=unknown/)
    assert.match(protoMsg.message, /调研组/)

    const connMsg = await master.chat('connector 账号')
    assert.match(connMsg.message, /\[Connector\]/)

    const mockMsg = await master.chat('模拟账号')
    assert.match(mockMsg.message, /\[模拟\]/)

    const status = await (
      master as unknown as {
        present: (name: string, args: unknown) => Promise<ChatResponse>
      }
    ).present('get_muse_status', { accountId: mockAcc.accountId })
    assert.match(status.message, /\[模拟\]/)
    assert.match(status.message, /connection=online/)
    assert.match(status.message, /execution=idle/)
    assert.match(status.message, /freshness=live/)
    assert.match(status.message, /调研组/)
  } finally {
    await fx.cleanup()
  }
})

test('Phase B: multi-turn agentStep loop uses history, fleet summary and returns toolTrace + preview', async (t) => {
  const fx = await createFixture()
  try {
    const { app, fleet, master, mockAcc } = fx
    await enableLlm(app, fleet)

    let scenario: 'multi' | 'content' = 'multi'
    let steps = 0
    const seen: Array<{
      messages: AgentStepMessage[]
      tools: Array<{ type: string; function: { name: string } }>
      fleetSummaryText: string
    }> = []

    t.mock.method(
      master.reports.llm,
      'agentStep',
      async (
        messages: AgentStepMessage[],
        tools: unknown[],
        fleetSummaryText: string,
      ): Promise<AgentStepResult> => {
        steps++
        seen.push({
          messages: JSON.parse(JSON.stringify(messages)),
          tools: tools as Array<{ type: string; function: { name: string } }>,
          fleetSummaryText,
        })
        if (scenario === 'content') {
          if (steps === 1) {
            return {
              toolCalls: [{ id: 'call_ctx', name: 'get_fleet_summary', args: {} }],
              content: null,
            }
          }
          return { toolCalls: [], content: '当前舰队共有 3 个节点，其中 2 个在线。' }
        }
        if (steps === 1) {
          return {
            toolCalls: [{ id: 'call_summary', name: 'get_fleet_summary', args: {} }],
            content: null,
          }
        }
        return {
          toolCalls: [
            {
              id: 'call_preview',
              name: 'preview_batch',
              args: { instruction: '竞品调研', driver: 'mock', tag: '调研组' },
            },
          ],
          content: null,
        }
      },
    )

    const history = [
      { role: 'user' as const, content: '你好' },
      { role: 'assistant' as const, content: '你好，我是主控智能体。' },
    ]
    const res = await master.chat('帮我给调研组派发竞品调研', undefined, history)

    assert.equal(steps, 2)
    // Round 1 receives history + current user message + fleet summary text
    assert.deepEqual(seen[0].messages.slice(0, 2), history)
    assert.equal(seen[0].messages.at(-1)?.content, '帮我给调研组派发竞品调研')
    assert.match(seen[0].fleetSummaryText, /protocol=1/)
    assert.match(seen[0].fleetSummaryText, /connector=1/)
    assert.match(seen[0].fleetSummaryText, /mock=1/)
    assert.match(seen[0].fleetSummaryText, /调研组/)

    const toolNames = seen[0].tools.map((x) => x.function.name)
    assert.ok(toolNames.includes('get_fleet_summary'))
    assert.ok(toolNames.includes('plan_batch'))
    assert.ok(toolNames.includes('reconcile_muse'))
    assert.ok(toolNames.includes('restore_muse_auth'))
    assert.ok(toolNames.includes('tag_muse'))
    assert.ok(toolNames.includes('list_muses'))
    assert.ok(!toolNames.includes('dispatch_batch'))
    assert.ok(!toolNames.includes('run_schedule'))

    // Round 2 receives the assistant tool_call + compact tool JSON from get_fleet_summary
    const toolMsg = seen[1].messages.find(
      (m) => m.role === 'tool' && m.tool_call_id === 'call_summary',
    )
    assert.ok(toolMsg)
    assert.match(toolMsg!.content ?? '', /"protocol":1/)
    assert.ok(
      seen[1].messages.some(
        (m) => m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length === 1,
      ),
    )

    // Result contains preview + toolTrace, and stays in preview (no auto dispatch)
    assert.ok(res.preview)
    assert.deepEqual(res.preview!.targets, [mockAcc.accountId])
    assert.equal(res.preview!.driver, 'mock')
    assert.equal(res.toolTrace?.length, 2)
    assert.deepEqual(
      res.toolTrace!.map((x) => [x.name, x.ok]),
      [
        ['get_fleet_summary', true],
        ['preview_batch', true],
      ],
    )
    assert.ok(res.toolTrace![0].summary.includes('3'))
    assert.equal(Responses.chat.parse(res).preview?.id, res.preview!.id)
    assert.equal(fleet.dispatch.batch(res.preview!.id).status, 'preview')

    // Query-tool-only conversation returns the LLM's final content plus toolTrace
    scenario = 'content'
    steps = 0
    seen.length = 0
    const reply = await master.chat('舰队里有哪些驱动？')
    assert.equal(steps, 2)
    assert.equal(reply.message, '当前舰队共有 3 个节点，其中 2 个在线。')
    assert.equal(reply.toolTrace?.length, 1)
    assert.equal(reply.toolTrace![0].name, 'get_fleet_summary')
    assert.equal(reply.toolTrace![0].ok, true)
    assert.ok(
      seen[1].messages.some((m) => m.role === 'tool' && m.tool_call_id === 'call_ctx'),
    )
  } finally {
    await fx.cleanup()
  }
})

test('Phase B: LLM attempt to call disallowed dispatch_batch/run_schedule is explicitly refused', async (t) => {
  const fx = await createFixture()
  try {
    const { app, fleet, master } = fx
    const preview = (await master.call('preview_batch', {
      instruction: '需要人工确认的批次',
      driver: 'mock',
    })) as BatchPreview
    assert.equal(preview.status, 'preview')
    await enableLlm(app, fleet)

    let nextCall: { id: string; name: string; args: Record<string, unknown> } = {
      id: 'bad_dispatch',
      name: 'dispatch_batch',
      args: { batchId: preview.id, confirmed: true, confirmToken: preview.confirmToken },
    }
    const seen: AgentStepMessage[][] = []
    t.mock.method(
      master.reports.llm,
      'agentStep',
      async (messages: AgentStepMessage[]): Promise<AgentStepResult> => {
        seen.push(JSON.parse(JSON.stringify(messages)))
        return { toolCalls: [nextCall], content: null }
      },
    )

    const refused = await master.chat('直接派发这个批次')
    assert.equal(seen.length, 1)
    assert.equal(fleet.dispatch.batch(preview.id).status, 'preview')
    assert.equal(
      fleet.db.one<{ n: number }>('SELECT count(*) n FROM tasks')?.n,
      0,
    )
    assert.equal(refused.preview, undefined)
    assert.match(refused.message, /人工确认/)
    assert.match(refused.message, /dispatch_batch/)
    assert.equal(refused.toolTrace?.length, 1)
    assert.equal(refused.toolTrace![0].name, 'dispatch_batch')
    assert.equal(refused.toolTrace![0].ok, false)
    assert.match(refused.toolTrace![0].summary, /人工确认/)

    // run_schedule is also strictly refused and never executed
    const schedule = fleet.scheduler.list()[0]
    const before = schedule.lastRunAt
    nextCall = {
      id: 'bad_schedule',
      name: 'run_schedule',
      args: { scheduleId: schedule.id },
    }
    const refusedSchedule = await master.chat('立即执行这个巡检任务')
    assert.equal(fleet.scheduler.list()[0].lastRunAt, before)
    assert.match(refusedSchedule.message, /人工确认/)
    assert.match(refusedSchedule.message, /run_schedule/)
    assert.equal(refusedSchedule.toolTrace?.[0].ok, false)
    assert.equal(refusedSchedule.preview, undefined)
  } finally {
    await fx.cleanup()
  }
})

test('Phase B: reconcile_muse, restore_muse_auth, tag_muse and plan_batch via Master.call', async () => {
  const fx = await createFixture()
  try {
    const { fleet, master, mockAcc } = fx

    // tag_muse updates account tags and enforces limits
    const tagged = (await master.call('tag_muse', {
      accountId: mockAcc.accountId,
      tags: ['调研组', '夜间组'],
    })) as Account
    assert.deepEqual(tagged.tags, ['调研组', '夜间组'])
    assert.deepEqual(fleet.registry.get(mockAcc.accountId).tags, ['调研组', '夜间组'])
    await assert.rejects(() =>
      master.call('tag_muse', {
        accountId: mockAcc.accountId,
        tags: Array.from({ length: 13 }, (_, i) => `tag${i}`),
      }),
    )

    // plan_batch supports up to 50 shards via llm.planBatch (local deterministic fallback)
    const goal = Array.from({ length: 60 }, (_, i) => `主题 ${i + 1}`).join('\n')
    const plan = (await master.call('plan_batch', { goal, maxShards: 50 })) as PlanBatchResult
    assert.equal(plan.strategy, 'shard')
    assert.equal(plan.items.length, 50)
    assert.equal(plan.usedLlm, false)
    const smaller = (await master.call('plan_batch', { goal: 'A\nB\nC\nD', maxShards: 3 })) as PlanBatchResult
    assert.equal(smaller.items.length, 3)
    await assert.rejects(() => master.call('plan_batch', { goal: 'x', maxShards: 51 }))

    // restore_muse_auth brings an auth_required account back online
    await fleet.reauth(mockAcc.accountId)
    assert.equal(fleet.registry.get(mockAcc.accountId).connection, 'auth_required')
    const restored = (await master.call('restore_muse_auth', {
      accountId: mockAcc.accountId,
    })) as Account
    assert.equal(restored.connection, 'online')

    // reconcile_muse: single account
    const single = (await master.call('reconcile_muse', {
      accountId: mockAcc.accountId,
    })) as MasterReconcileResult
    assert.equal(single.mode, 'single')
    assert.deepEqual(single.reconciled, [mockAcc.accountId])
    assert.equal(single.accounts.length, 1)
    assert.equal(single.count, 1)

    // reconcile_muse: batch mode caps at 10 stale/uncertain accounts
    const extraIds: string[] = []
    for (let i = 0; i < 11; i++) {
      const acc = await fleet.create({
        name: `Stale ${i + 1}`,
        driver: 'mock',
        tags: ['巡检组'],
      })
      extraIds.push(acc.accountId)
    }
    const outlier = (await fleet.create({
      name: 'Stale Target',
      driver: 'mock',
      tags: ['巡检组'],
    })).accountId
    for (const id of [...extraIds, outlier]) {
      await fleet.journal.ingest({
        ...eventBase(id),
        kind: 'connection',
        connection: 'online',
        freshness: 'stale',
      })
    }
    const batch = (await master.call('reconcile_muse', {})) as MasterReconcileResult
    assert.equal(batch.mode, 'batch')
    assert.equal(batch.total, 12)
    assert.equal(batch.count, 10)
    assert.equal(batch.reconciled.length, 10)
    assert.equal(batch.accounts.length, 10)
    assert.equal(batch.errors.length, 0)

    const staleOnly = (await master.call('reconcile_muse', {
      staleOnly: true,
    })) as MasterReconcileResult
    assert.equal(staleOnly.count, 10)
  } finally {
    await fx.cleanup()
  }
})

test('Phase B: POST /api/agent/chat accepts history, returns valid ChatResponse and friendly mixed-driver hint', async (t) => {
  const fx = await createFixture()
  try {
    const { app, master } = fx
    const origChat = master.chat.bind(master)
    let captured:
      | {
          message: string
          batchId?: string
          history?: Array<{ role: 'user' | 'assistant'; content: string }>
        }
      | undefined
    t.mock.method(
      master,
      'chat',
      async (
        message: string,
        batchId?: string,
        history?: Array<{ role: 'user' | 'assistant'; content: string }>,
      ) => {
        captured = { message, batchId, history }
        return origChat(message, batchId, history)
      },
    )

    const history = [
      { role: 'user' as const, content: '你好' },
      { role: 'assistant' as const, content: '你好，请问需要什么帮助？' },
    ]
    const res = await app.inject({
      method: 'POST',
      url: '/api/agent/chat',
      headers: H,
      payload: { message: '查待审批', history },
    })
    assert.equal(res.statusCode, 200, res.body)
    const parsed = Responses.chat.parse(res.json())
    assert.match(parsed.message, /待审批/)
    assert.deepEqual(captured, { message: '查待审批', batchId: undefined, history })

    // Invalid history entries are rejected by ChatRequest validation
    const badHistory = await app.inject({
      method: 'POST',
      url: '/api/agent/chat',
      headers: H,
      payload: { message: '查待审批', history: [{ role: 'system', content: 'x' }] },
    })
    assert.equal(badHistory.statusCode, 400)

    // Driver keyword routes preview_batch to the requested driver
    const driverChat = Responses.chat.parse(
      (
        await app.inject({
          method: 'POST',
          url: '/api/agent/chat',
          headers: H,
          payload: { message: '给模拟账号派发任务：整理资料' },
        })
      ).json(),
    )
    assert.equal(driverChat.preview?.driver, 'mock')

    // Mixed-driver fleet returns a friendly scope hint instead of a raw 400
    const mixed = Responses.chat.parse(
      (
        await app.inject({
          method: 'POST',
          url: '/api/agent/chat',
          headers: H,
          payload: { message: '给调研组派发任务：整理资料' },
        })
      ).json(),
    )
    assert.equal(mixed.preview, undefined)
    assert.match(mixed.message, /真实协议/)
    assert.match(mixed.message, /Connector/)
    assert.match(mixed.message, /模拟/)
    assert.match(mixed.message, /派发范围/)

    // Fleet summary chip works over HTTP
    const overview = Responses.chat.parse(
      (
        await app.inject({
          method: 'POST',
          url: '/api/agent/chat',
          headers: H,
          payload: { message: '舰队概览' },
        })
      ).json(),
    )
    assert.match(overview.message, /\[真实协议\]/)
    assert.match(overview.message, /\[Connector\]/)
    assert.match(overview.message, /\[模拟\]/)
  } finally {
    await fx.cleanup()
  }
})
