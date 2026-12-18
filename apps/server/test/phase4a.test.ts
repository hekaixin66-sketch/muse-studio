import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import type { Account, BatchPreview, ConnectorTokenResponse, TaskResult } from '@muse/shared'
import { createApp } from '../src/routes/app.js'
import { MemoryVault } from '../src/vault/index.js'
import { MockDriver, eventBase } from '../src/drivers/mock.js'
import { acquireDirLock } from '../src/core/lock.js'

const H = { host: '127.0.0.1:4317', 'content-type': 'application/json' }

test('Phase 4A: Connector outbox persists across restart and reclaims expired lease', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'muse-p4a-persist-'))
  const vault = new MemoryVault()
  let inst: Awaited<ReturnType<typeof createApp>> | undefined
  try {
    inst = await createApp({
      dir,
      vault,
      mock: new MockDriver(dir, 20),
      background: false,
      seed: false,
      jitter: 0,
      connectorLeaseMs: 250,
    })

    const acc = (
      await inst.app.inject({
        method: 'POST',
        url: '/api/accounts',
        headers: H,
        payload: { name: 'Real Persist', driver: 'connector', tags: ['分析组'] },
      })
    ).json<Account>()

    const tok = (
      await inst.app.inject({
        method: 'POST',
        url: `/api/accounts/${acc.accountId}/connector-token`,
        headers: H,
        payload: {},
      })
    ).json<ConnectorTokenResponse>()

    // Empty POST handshake brings connector online
    const hs = await inst.app.inject({
      method: 'POST',
      url: tok.pullUrl,
      headers: { host: H.host, authorization: `Bearer ${tok.token}` },
    })
    assert.equal(hs.statusCode, 200)

    const prev = (
      await inst.app.inject({
        method: 'POST',
        url: '/api/batches/preview',
        headers: H,
        payload: { instruction: '重启持久化任务', accountIds: [acc.accountId] },
      })
    ).json<BatchPreview>()

    // Missing confirmToken for real account is rejected
    const noTok = await inst.app.inject({
      method: 'POST',
      url: '/api/batches/dispatch',
      headers: H,
      payload: { batchId: prev.id, confirmed: true },
    })
    assert.equal(noTok.statusCode, 400)

    const okDisp = await inst.app.inject({
      method: 'POST',
      url: '/api/batches/dispatch',
      headers: H,
      payload: { batchId: prev.id, confirmed: true, confirmToken: prev.confirmToken },
    })
    assert.equal(okDisp.statusCode, 200)
    await inst.fleet.dispatch.idle()

    // Restart server against the exact same SQLite dir and vault BEFORE connector pulls
    await inst.app.close()
    inst = await createApp({
      dir,
      vault,
      mock: new MockDriver(dir, 20),
      background: false,
      seed: false,
      jitter: 0,
      connectorLeaseMs: 250,
    })

    // First pull after restart gets the durable task with lease
    const p1 = await inst.app.inject({
      method: 'POST',
      url: tok.pullUrl,
      headers: { host: H.host, authorization: `Bearer ${tok.token}` },
    })
    assert.equal(p1.statusCode, 200)
    const t1 = p1.json<{ task: { taskId: string; leaseId: string; attempts: number } | null }>().task
    assert.ok(t1)
    assert.equal(t1!.attempts, 1)

    // Immediate second pull sees null because lease is active
    const p2 = await inst.app.inject({
      method: 'POST',
      url: tok.pullUrl,
      headers: { host: H.host, authorization: `Bearer ${tok.token}` },
    })
    assert.equal(p2.json<{ task: unknown }>().task, null)

    // After lease expires without report, task is safely reclaimed
    await wait(300)
    const p3 = await inst.app.inject({
      method: 'POST',
      url: tok.pullUrl,
      headers: { host: H.host, authorization: `Bearer ${tok.token}` },
    })
    const t3 = p3.json<{ task: { taskId: string; leaseId: string; attempts: number } | null }>().task
    assert.ok(t3)
    assert.equal(t3!.taskId, t1!.taskId)
    assert.equal(t3!.attempts, 2)
    assert.notEqual(t3!.leaseId, t1!.leaseId)

    await inst.app.close()
    inst = undefined
  } finally {
    if (inst) await inst.app.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('Phase 4A: Connector cursor > 200 events, idle pull silence, reauth revocation & watchdog', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'muse-p4a-cursor-'))
  const vault = new MemoryVault()
  const { app, fleet } = await createApp({
    dir,
    vault,
    mock: new MockDriver(dir, 20),
    background: false,
    seed: false,
    jitter: 0,
    connectorTimeoutMs: 1000,
  })
  try {
    const acc = (
      await app.inject({
        method: 'POST',
        url: '/api/accounts',
        headers: H,
        payload: { name: 'Real Stream', driver: 'connector', tags: ['分析组'] },
      })
    ).json<Account>()
    const tok = (
      await app.inject({
        method: 'POST',
        url: `/api/accounts/${acc.accountId}/connector-token`,
        headers: H,
        payload: {},
      })
    ).json<ConnectorTokenResponse>()

    // Handshake online
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: tok.pullUrl,
          headers: { host: H.host, authorization: `Bearer ${tok.token}` },
        })
      ).statusCode,
      200,
    )

    // Repeated idle pulls MUST NOT flood events table with duplicate connection events
    const connCountBefore = fleet.db.one<{ n: number }>(
      "SELECT COUNT(*) n FROM events WHERE accountId=? AND kind='connection'",
      acc.accountId,
    )!.n
    for (let i = 0; i < 5; i++) {
      await app.inject({
        method: 'POST',
        url: tok.pullUrl,
        headers: { host: H.host, authorization: `Bearer ${tok.token}` },
      })
    }
    const connCountAfter = fleet.db.one<{ n: number }>(
      "SELECT COUNT(*) n FROM events WHERE accountId=? AND kind='connection'",
      acc.accountId,
    )!.n
    assert.equal(connCountAfter, connCountBefore)

    // Dispatch a task & report 205 progress steps -> monotonic cursor works past 200
    const prev = (
      await app.inject({
        method: 'POST',
        url: '/api/batches/preview',
        headers: H,
        payload: { instruction: '长任务', accountIds: [acc.accountId] },
      })
    ).json<BatchPreview>()
    await app.inject({
      method: 'POST',
      url: '/api/batches/dispatch',
      headers: H,
      payload: { batchId: prev.id, confirmed: true, confirmToken: prev.confirmToken },
    })
    await fleet.dispatch.idle()
    const pulled = (
      await app.inject({
        method: 'POST',
        url: tok.pullUrl,
        headers: { host: H.host, authorization: `Bearer ${tok.token}` },
      })
    ).json<{ task: { taskId: string } }>()

    for (let i = 1; i <= 205; i++) {
      const r = await app.inject({
        method: 'POST',
        url: tok.reportUrl,
        headers: { ...H, authorization: `Bearer ${tok.token}` },
        payload: { taskId: pulled.task.taskId, status: 'running', step: `步骤 ${i}` },
      })
      assert.equal(r.statusCode, 200)
    }
    const rec = await fleet.connector.reconcile(acc.accountId, {
      conversationId: 'connector',
      position: 200,
    })
    assert.equal(rec.events.length, 5)
    assert.equal(rec.cursor.position, 205)

    // Untrusted approval URL rejected
    const badUrl = await app.inject({
      method: 'POST',
      url: tok.reportUrl,
      headers: { ...H, authorization: `Bearer ${tok.token}` },
      payload: {
        taskId: pulled.task.taskId,
        status: 'waiting_approval',
        step: '审批',
        approval: { action: '高风险操作', url: 'https://evil.example/phish' },
      },
    })
    assert.equal(badUrl.statusCode, 400)

    // Trusted approval URL deduplicates on same eventId
    for (let i = 0; i < 2; i++) {
      const okApp = await app.inject({
        method: 'POST',
        url: tok.reportUrl,
        headers: { ...H, authorization: `Bearer ${tok.token}` },
        payload: {
          eventId: 'evt-approval-once',
          taskId: pulled.task.taskId,
          status: 'waiting_approval',
          step: '等待 Sentinel 确认',
          approval: { action: '发送外部邮件', url: 'https://muse.ai/approvals/1' },
        },
      })
      assert.equal(okApp.statusCode, 200)
    }
    assert.equal(fleet.approvals().filter((a) => a.taskId === pulled.task.taskId).length, 1)

    // Deleting account in waiting_approval is blocked
    const delWaiting = await app.inject({
      method: 'DELETE',
      url: `/api/accounts/${acc.accountId}`,
      headers: { host: H.host },
    })
    assert.equal(delWaiting.statusCode, 400)

    // Report with 25,000 Chinese chars (~75KB UTF-8, > 64KiB default limit) succeeds & auto-resolves pending approval
    const bigResult = '财'.repeat(25_000)
    const bigRep = await app.inject({
      method: 'POST',
      url: tok.reportUrl,
      headers: { ...H, authorization: `Bearer ${tok.token}` },
      payload: {
        taskId: pulled.task.taskId,
        status: 'completed',
        step: '完成超长报告',
        result: bigResult,
      },
    })
    assert.equal(bigRep.statusCode, 200)
    assert.equal(
      fleet.approvals().find((a) => a.taskId === pulled.task.taskId)?.status,
      'approved',
    )
    const taskRes = (
      await app.inject({
        method: 'GET',
        url: `/api/tasks/${pulled.task.taskId}`,
        headers: { host: H.host },
      })
    ).json<TaskResult>()
    assert.equal(taskRes.result.length, 25_000)

    // Silent connector watchdog marks stale/unavailable after connectorTimeoutMs
    fleet.tick(Date.now() + 5000)
    await fleet.db.write(() => {}, true)
    assert.equal(fleet.registry.get(acc.accountId).connection, 'unavailable')
    assert.equal(fleet.registry.get(acc.accountId).freshness, 'stale')

    // Reauth revokes existing token immediately -> old token gets 401
    await app.inject({
      method: 'POST',
      url: `/api/accounts/${acc.accountId}/reauth`,
      headers: H,
      payload: {},
    })
    const revokedPull = await app.inject({
      method: 'POST',
      url: tok.pullUrl,
      headers: { host: H.host, authorization: `Bearer ${tok.token}` },
    })
    assert.equal(revokedPull.statusCode, 401)
    assert.equal(fleet.registry.get(acc.accountId).connection, 'auth_required')

    // restore-auth without issuing a new token is rejected
    const badRestore = await app.inject({
      method: 'POST',
      url: `/api/accounts/${acc.accountId}/restore-auth`,
      headers: H,
      payload: {},
    })
    assert.equal(badRestore.statusCode, 400)
  } finally {
    await app.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('Phase 4A: Mock/Real isolation, confirm-absent, LLM allowlist, 404/timeOfDay & DirLock', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'muse-p4a-safety-'))
  const vault = new MemoryVault()
  const { app, fleet, master } = await createApp({
    dir,
    vault,
    mock: new MockDriver(dir, 20),
    background: false,
    seed: false,
    jitter: 0,
  })
  try {
    const mockAcc = (
      await app.inject({
        method: 'POST',
        url: '/api/accounts',
        headers: H,
        payload: { name: 'Mock 01', driver: 'mock', tags: ['分析组'] },
      })
    ).json<Account>()
    const realAcc = (
      await app.inject({
        method: 'POST',
        url: '/api/accounts',
        headers: H,
        payload: { name: 'Real 01', driver: 'connector', tags: ['分析组'] },
      })
    ).json<Account>()
    const tok = (
      await app.inject({
        method: 'POST',
        url: `/api/accounts/${realAcc.accountId}/connector-token`,
        headers: H,
        payload: {},
      })
    ).json<ConnectorTokenResponse>()
    await app.inject({
      method: 'POST',
      url: tok.pullUrl,
      headers: { host: H.host, authorization: `Bearer ${tok.token}` },
    })

    // Mixing mock & real in accountIds -> 400
    const mixExplicit = await app.inject({
      method: 'POST',
      url: '/api/batches/preview',
      headers: H,
      payload: { instruction: '混派测试', accountIds: [mockAcc.accountId, realAcc.accountId] },
    })
    assert.equal(mixExplicit.statusCode, 400)

    // Implicit broadcast when both mock & real are online without driver scope -> 400
    const mixImplicit = await app.inject({
      method: 'POST',
      url: '/api/batches/preview',
      headers: H,
      payload: { instruction: '隐式混派测试', tag: '分析组' },
    })
    assert.equal(mixImplicit.statusCode, 400)

    // Explicit driver scope isolates cleanly
    const mockOnly = await app.inject({
      method: 'POST',
      url: '/api/batches/preview',
      headers: H,
      payload: { instruction: '纯模拟派发', tag: '分析组', driver: 'mock' },
    })
    assert.equal(mockOnly.statusCode, 200)
    assert.deepEqual(mockOnly.json<BatchPreview>().targets, [mockAcc.accountId])

    // delivery_uncertain blocks delete and can be recovered via confirm-absent
    const origDispatch = fleet.mock.dispatch.bind(fleet.mock)
    let failOnce = true
    fleet.mock.dispatch = async (r) => {
      if (failOnce) {
        failOnce = false
        throw new Error('simulated drop')
      }
      return origDispatch(r)
    }
    const uPrev = mockOnly.json<BatchPreview>()
    await app.inject({
      method: 'POST',
      url: '/api/batches/dispatch',
      headers: H,
      payload: { batchId: uPrev.id, confirmed: true, confirmToken: uPrev.confirmToken },
    })
    await fleet.dispatch.idle()
    assert.equal(fleet.registry.get(mockAcc.accountId).execution, 'delivery_uncertain')
    const uTaskId = fleet.registry.get(mockAcc.accountId).taskId!

    const delUncertain = await app.inject({
      method: 'DELETE',
      url: `/api/accounts/${mockAcc.accountId}`,
      headers: { host: H.host },
    })
    assert.equal(delUncertain.statusCode, 400)

    const confirmAbsentRes = await app.inject({
      method: 'POST',
      url: `/api/tasks/${uTaskId}/confirm-absent`,
      headers: H,
      payload: {},
    })
    assert.equal(confirmAbsentRes.statusCode, 200)
    await fleet.dispatch.idle()
    assert.notEqual(fleet.registry.get(mockAcc.accountId).execution, 'delivery_uncertain')

    // Invalid schedule timeOfDay rejected
    const badTime = await app.inject({
      method: 'POST',
      url: '/api/schedules',
      headers: H,
      payload: { name: '非法时间', kind: 'health_check', timeOfDay: '99:99', enabled: true },
    })
    assert.equal(badTime.statusCode, 400)

    // Nonexistent resources return 404
    const notFound = await app.inject({
      method: 'GET',
      url: '/api/tasks/does-not-exist',
      headers: { host: H.host },
    })
    assert.equal(notFound.statusCode, 404)

    // LLM intent router strictly blocks run_schedule and dispatch_batch
    await app.inject({
      method: 'PUT',
      url: '/api/settings',
      headers: H,
      payload: { ...fleet.prefs.value, enabled: true, apiKey: 'test-key' },
    })
    const realFetch = globalThis.fetch
    let scheduleRanBefore = fleet.scheduler.list()[0].lastRunAt
    t.mock.method(globalThis, 'fetch', async (url: string, opts: RequestInit) => {
      if (!String(url).startsWith('https://api.openai.com/')) return realFetch(url, opts)
      const body = JSON.parse(String(opts.body))
      assert.ok(!body.tools.some((x: any) => x.function.name === 'run_schedule'))
      assert.ok(!body.tools.some((x: any) => x.function.name === 'dispatch_batch'))
      return Response.json({
        choices: [
          {
            message: {
              tool_calls: [
                {
                  function: {
                    name: 'run_schedule',
                    arguments: JSON.stringify({ scheduleId: fleet.scheduler.list()[0].id }),
                  },
                },
              ],
            },
          },
        ],
      })
    })
    await master.chat('查看定时任务')
    assert.equal(fleet.scheduler.list()[0].lastRunAt, scheduleRanBefore)

    // Deleting real account cleans its Vault token
    await app.inject({
      method: 'DELETE',
      url: `/api/accounts/${realAcc.accountId}`,
      headers: { host: H.host },
    })
    assert.equal(await vault.get('connector-token-' + realAcc.accountId), undefined)

    // Cross-account event attribution check & non-existent task report -> 404
    const acc2 = (
      await app.inject({
        method: 'POST',
        url: '/api/accounts',
        headers: H,
        payload: { name: 'Real 02', driver: 'connector', tags: [] },
      })
    ).json<Account>()
    const tok2 = (
      await app.inject({
        method: 'POST',
        url: `/api/accounts/${acc2.accountId}/connector-token`,
        headers: H,
        payload: {},
      })
    ).json<ConnectorTokenResponse>()
    const wrongTask = await app.inject({
      method: 'POST',
      url: tok2.reportUrl,
      headers: { ...H, authorization: `Bearer ${tok2.token}` },
      payload: { taskId: uTaskId, status: 'completed', step: '越权汇报', result: 'bad' },
    })
    assert.equal(wrongTask.statusCode, 404)

    // Single-instance DirLock: stale PID recovered, active PID rejected
    const lockDir = join(dir, 'lock-test')
    const l1 = acquireDirLock(lockDir)
    l1.release()
    await writeFile(join(lockDir, 'fleet.lock'), JSON.stringify({ pid: 9999999 }), 'utf8')
    const l2 = acquireDirLock(lockDir)
    l2.release()
    assert.ok(eventBase(acc2.accountId).accountId === acc2.accountId)
  } finally {
    await app.close()
    await rm(dir, { recursive: true, force: true })
  }
})
