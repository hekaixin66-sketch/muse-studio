import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import type { BatchPreview, BatchStatus, ConnectorTokenResponse, Schedule } from '@muse/shared'
import { createApp } from '../src/routes/app.js'
import { MemoryVault } from '../src/vault/index.js'
import { MockDriver } from '../src/drivers/mock.js'

const H = { host: '127.0.0.1:4317', 'content-type': 'application/json' }

async function withServer(fn: (ctx: { app: Awaited<ReturnType<typeof createApp>>['app']; dir: string; vault: MemoryVault }) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'muse-p23-'))
  const vault = new MemoryVault()
  const mock = new MockDriver(dir, 25)
  const { app } = await createApp({ dir, vault, mock, background: false, seed: false, jitter: 5 })
  try {
    await fn({ app, dir, vault })
  } finally {
    await app.close()
    await rm(dir, { recursive: true, force: true })
  }
}

test('sharded Map-Reduce dispatch and least-busy limited routing', async () => {
  await withServer(async ({ app }) => {
    for (let i = 1; i <= 4; i++) {
      const r = await app.inject({
        method: 'POST',
        url: '/api/accounts',
        headers: H,
        payload: { name: `Shard ${i}`, driver: 'mock', tags: ['调研组'] },
      })
      assert.equal(r.statusCode, 200)
    }

    // Preview sharded batch with 3 items -> freezes 3 accounts with distinct instructions
    const prevRes = await app.inject({
      method: 'POST',
      url: '/api/batches/preview',
      headers: H,
      payload: {
        instruction: '分析 {{item}} 的竞品优势',
        tag: '调研组',
        strategy: 'shard',
        items: ['产品A', '产品B', '产品C'],
      },
    })
    assert.equal(prevRes.statusCode, 200)
    const preview = prevRes.json<BatchPreview>()
    assert.equal(preview.targets.length, 3)
    assert.equal(preview.assignments?.length, 3)
    assert.ok(preview.assignments!.some((a) => a.instruction === '分析 产品A 的竞品优势'))
    assert.ok(preview.assignments!.some((a) => a.instruction === '分析 产品B 的竞品优势'))
    assert.ok(preview.assignments!.some((a) => a.instruction === '分析 产品C 的竞品优势'))

    const dispRes = await app.inject({
      method: 'POST',
      url: '/api/batches/dispatch',
      headers: H,
      payload: { batchId: preview.id, confirmed: true },
    })
    assert.equal(dispRes.statusCode, 200)

    const statusRes = await app.inject({
      method: 'GET',
      url: `/api/batches/${preview.id}`,
      headers: { host: H.host },
    })
    const status = statusRes.json<BatchStatus>()
    assert.equal(status.tasks.length, 3)
    const instructions = status.tasks.map((t) => t.instruction).sort()
    assert.deepEqual(instructions, [
      '分析 产品A 的竞品优势',
      '分析 产品B 的竞品优势',
      '分析 产品C 的竞品优势',
    ])

    // While 3 are busy, least_busy with limit 2 picks the 1 remaining idle account
    const lbRes = await app.inject({
      method: 'POST',
      url: '/api/batches/preview',
      headers: H,
      payload: {
        instruction: '均衡任务',
        tag: '调研组',
        strategy: 'least_busy',
        limit: 2,
      },
    })
    assert.equal(lbRes.statusCode, 200)
    const lb = lbRes.json<BatchPreview>()
    assert.equal(lb.targets.length, 1)
    assert.ok(!preview.targets.includes(lb.targets[0]))
  })
})

test('Connector Hub token issuance, pull-task, and report ingestion end-to-end', async () => {
  await withServer(async ({ app }) => {
    const accRes = await app.inject({
      method: 'POST',
      url: '/api/accounts',
      headers: H,
      payload: { name: 'Real Muse 01', driver: 'connector', tags: ['分析组'] },
    })
    assert.equal(accRes.statusCode, 200)
    const acc = accRes.json<{ accountId: string }>()

    // Issue DPAPI-backed Bearer token -> waits for first authenticated client handshake
    const tokRes = await app.inject({
      method: 'POST',
      url: `/api/accounts/${acc.accountId}/connector-token`,
      headers: H,
      payload: {},
    })
    assert.equal(tokRes.statusCode, 200)
    const tok = tokRes.json<ConnectorTokenResponse>()
    assert.ok(tok.token.startsWith('mc_'))

    // Preview before client handshake is rejected (not online yet)
    const preHandshake = await app.inject({
      method: 'POST',
      url: '/api/batches/preview',
      headers: H,
      payload: { instruction: '握手前派发应被拒', accountIds: [acc.accountId] },
    })
    assert.equal(preHandshake.statusCode, 400)

    // Unauthorized pull rejected with 401
    const badPull = await app.inject({
      method: 'POST',
      url: tok.pullUrl,
      headers: { ...H, authorization: 'Bearer wrong' },
      payload: {},
    })
    assert.equal(badPull.statusCode, 401)

    // First authenticated pull-task handshake (even with empty POST & no Content-Type) brings account online
    const handshake = await app.inject({
      method: 'POST',
      url: tok.pullUrl,
      headers: { host: H.host, authorization: `Bearer ${tok.token}` },
    })
    assert.equal(handshake.statusCode, 200)
    assert.equal(handshake.json<{ task: unknown }>().task, null)

    // Preview & dispatch task directly to the online connector account with confirmToken
    const prev = (
      await app.inject({
        method: 'POST',
        url: '/api/batches/preview',
        headers: H,
        payload: { instruction: '同步本周财报', accountIds: [acc.accountId] },
      })
    ).json<BatchPreview>()
    assert.ok(prev.confirmToken)
    const dispRes = await app.inject({
      method: 'POST',
      url: '/api/batches/dispatch',
      headers: H,
      payload: { batchId: prev.id, confirmed: true, confirmToken: prev.confirmToken },
    })
    assert.equal(dispRes.statusCode, 200)
    await wait(60)

    // Authorized pull returns queued task
    const pullRes = await app.inject({
      method: 'POST',
      url: tok.pullUrl,
      headers: { ...H, authorization: `Bearer ${tok.token}` },
      payload: {},
    })
    assert.equal(pullRes.statusCode, 200)
    const pulled = pullRes.json<{ task: { taskId: string; instruction: string } | null }>()
    assert.ok(pulled.task)
    assert.equal(pulled.task!.instruction, '同步本周财报')

    // Connector reports completion back into local SQLite & SSE
    const repRes = await app.inject({
      method: 'POST',
      url: tok.reportUrl,
      headers: { ...H, authorization: `Bearer ${tok.token}` },
      payload: {
        taskId: pulled.task!.taskId,
        status: 'completed',
        step: '已完成财报摘要',
        result: 'Q4 营收增长 18%，现金流健康。',
      },
    })
    assert.equal(repRes.statusCode, 200)

    const batchStatus = (
      await app.inject({
        method: 'GET',
        url: `/api/batches/${prev.id}`,
        headers: { host: H.host },
      })
    ).json<BatchStatus>()
    assert.equal(batchStatus.progress.completed, 1)
    assert.equal(batchStatus.tasks[0].result, 'Q4 营收增长 18%，现金流健康。')
  })
})

test('account reauth restore, manual reconcile, delete, and durable schedules', async () => {
  await withServer(async ({ app }) => {
    const acc = (
      await app.inject({
        method: 'POST',
        url: '/api/accounts',
        headers: H,
        payload: { name: 'Lifecycle 01', driver: 'mock', tags: ['运营组'] },
      })
    ).json<{ accountId: string }>()

    // Mark auth_required then restore online
    const r1 = await app.inject({
      method: 'POST',
      url: `/api/accounts/${acc.accountId}/reauth`,
      headers: H,
      payload: {},
    })
    assert.equal(r1.json<{ connection: string }>().connection, 'auth_required')

    const r2 = await app.inject({
      method: 'POST',
      url: `/api/accounts/${acc.accountId}/restore-auth`,
      headers: H,
      payload: {},
    })
    assert.equal(r2.statusCode, 200)
    assert.equal(r2.json<{ connection: string }>().connection, 'online')

    // Manual reconcile
    const rec = await app.inject({
      method: 'POST',
      url: `/api/accounts/${acc.accountId}/reconcile`,
      headers: H,
      payload: {},
    })
    assert.equal(rec.statusCode, 200)

    // Delete idle account (no JSON body required on DELETE)
    const del = await app.inject({
      method: 'DELETE',
      url: `/api/accounts/${acc.accountId}`,
      headers: { host: H.host },
    })
    assert.equal(del.statusCode, 200)

    // Schedules: defaults seeded, run now, create, toggle, delete
    const listRes = await app.inject({
      method: 'GET',
      url: '/api/schedules',
      headers: { host: H.host },
    })
    const schedules = listRes.json<Schedule[]>()
    assert.equal(schedules.length, 2)

    const runRes = await app.inject({
      method: 'POST',
      url: `/api/schedules/${schedules[1].id}/run`,
      headers: H,
      payload: {},
    })
    assert.equal(runRes.statusCode, 200)
    const ran = runRes.json<Schedule>()
    assert.ok(ran.lastRunAt)
    assert.match(ran.lastSummary, /巡检/)

    const created = (
      await app.inject({
        method: 'POST',
        url: '/api/schedules',
        headers: H,
        payload: { name: '午间日报', kind: 'daily_digest', timeOfDay: '12:30', enabled: true },
      })
    ).json<Schedule>()
    assert.equal(created.name, '午间日报')

    const toggled = (
      await app.inject({
        method: 'PATCH',
        url: `/api/schedules/${created.id}`,
        headers: H,
        payload: { enabled: false },
      })
    ).json<Schedule>()
    assert.equal(toggled.enabled, false)

    const delSched = await app.inject({
      method: 'DELETE',
      url: `/api/schedules/${created.id}`,
      headers: { host: H.host },
    })
    assert.equal(delSched.statusCode, 200)
  })
})

test('human-reviewed follow-up plan suggestions never auto-dispatch', async () => {
  await withServer(async ({ app }) => {
    const a1 = (
      await app.inject({
        method: 'POST',
        url: '/api/accounts',
        headers: H,
        payload: { name: 'FollowUp 01', driver: 'mock', tags: ['分析组'] },
      })
    ).json<{ accountId: string }>()
    const prev = (
      await app.inject({
        method: 'POST',
        url: '/api/batches/preview',
        headers: H,
        payload: { instruction: '生成季度分析', accountIds: [a1.accountId] },
      })
    ).json<BatchPreview>()
    await app.inject({
      method: 'POST',
      url: '/api/batches/dispatch',
      headers: H,
      payload: { batchId: prev.id, confirmed: true },
    })
    await wait(200)

    const beforeCount = (
      await app.inject({ method: 'GET', url: '/api/batches', headers: { host: H.host } })
    ).json<BatchPreview[]>().length

    const fuRes = await app.inject({
      method: 'POST',
      url: `/api/batches/${prev.id}/followup`,
      headers: H,
      payload: {},
    })
    assert.equal(fuRes.statusCode, 200)
    const plan = fuRes.json<{ recommendations: { title: string; draft?: { instruction: string } }[] }>()
    assert.ok(plan.recommendations.length >= 1)

    // Suggesting follow-up plans MUST NOT auto-create or auto-dispatch batches
    const afterCount = (
      await app.inject({ method: 'GET', url: '/api/batches', headers: { host: H.host } })
    ).json<BatchPreview[]>().length
    assert.equal(afterCount, beforeCount)
  })
})
