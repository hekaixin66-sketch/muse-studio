import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { Fleet } from '../src/core/fleet.js'
import { Hub } from '../src/core/events.js'
import { BridgeError, BridgePool, type BridgeTransport } from '../src/drivers/muse/bridge.js'
import { MemoryVault } from '../src/vault/index.js'

class TestBridge implements BridgeTransport {
  calls: string[] = []
  errors = new Map<string, string[]>()
  events: Record<string, unknown>[] = []
  approvals: string[] = []
  session = ''
  echo = true

  count(method: string) {
    return this.calls.filter((m) => m === method).length
  }

  async call<T>(_proxy: string, method: string, params: Record<string, unknown>): Promise<T> {
    this.calls.push(method)
    const code = this.errors.get(method)?.shift()
    // Even a transport claiming that a failed chat.send is safe must never trigger a resend.
    if (code) throw new BridgeError(code, method, method === 'chat.send')
    switch (method) {
      case 'account.verify':
      case 'vm.health':
        return { ok: true } as T
      case 'session.start':
        this.session = 'session_' + this.count(method)
        this.events = []
        return { sessionId: this.session } as T
      case 'chat.send':
        if (this.echo) this.events.push({ seq: 1, role: 'user', messageId: 'u1', text: params.text })
        return { sent: true } as T
      case 'chat.history':
        return { events: this.events, maxSeq: this.events.length } as T
      case 'approvals.list':
        return {
          approvals: this.approvals.map((id) => ({ id, sessionId: this.session, action: 'read' })),
        } as T
      default:
        throw new Error(method)
    }
  }

  async closeAccount() {}
  async closeAll() {}
}

async function directory(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'muse-scale-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function setup(t: TestContext, background = false) {
  const dir = await mkdtemp(join(tmpdir(), 'muse-scale-'))
  const bridge = new TestBridge()
  const vault = new MemoryVault()
  const options = { dir, vault, bridge, background, jitter: 0, seed: false }
  let fleet = await new Fleet(options).start()
  t.after(async () => {
    await fleet.close()
    await rm(dir, { recursive: true, force: true })
  })
  const { accountId: id } = await fleet.create({ driver: 'protocol', name: 'scale', tags: [] })
  await fleet.importMuseCookie(id, { cookie: 'test_session_token' })
  const restart = async () => {
    await fleet.close()
    fleet = await new Fleet(options).start()
    return fleet
  }
  return { fleet, bridge, id, restart }
}

async function dispatch(fleet: Fleet, id: string) {
  const plan = await fleet.dispatch.previewBatch({ accountIds: [id], instruction: 'task' })
  await fleet.dispatch.dispatchBatch(plan.id, plan.confirmToken)
  await fleet.dispatch.idle()
  return fleet.registry.get(id)
}

async function until(ready: () => boolean) {
  for (let i = 0; i < 250; i++) {
    if (ready()) return
    await wait(20)
  }
  assert.fail('timed out waiting for fleet')
}

test('50 dedicated buckets fit by default, and the environment limit is bounded', async () => {
  const saved = process.env.MUSE_BRIDGE_MAX_BUCKETS
  try {
    delete process.env.MUSE_BRIDGE_MAX_BUCKETS
    const pool = new BridgePool()
    // Workers are lazy, so this verifies capacity without launching 50 processes.
    for (let i = 0; i < 50; i++) pool['getWorker']('http://proxy-' + i)
    assert.equal(pool['workers'].size, 50)
    assert.equal(pool['maxBuckets'], 64)
    await pool.closeAll()
    for (const [input, expected] of [
      ['1', 4],
      ['80', 80],
      ['200', 128],
      ['bad', 64],
    ] as const) {
      process.env.MUSE_BRIDGE_MAX_BUCKETS = input
      const configured = new BridgePool()
      assert.equal(configured['maxBuckets'], expected)
      await configured.closeAll()
    }
  } finally {
    if (saved === undefined) delete process.env.MUSE_BRIDGE_MAX_BUCKETS
    else process.env.MUSE_BRIDGE_MAX_BUCKETS = saved
  }
})

test('busy workers survive overflow and account.close reaches only serving buckets', async (t) => {
  const dir = await directory(t)
  const scriptPath = join(dir, 'stub.cjs')
  await writeFile(
    scriptPath,
    `
    let held, closed = []
    const reply = id => console.log(JSON.stringify({id, ok:true, result:{closed,pid:process.pid}}))
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const {id,method,params} = JSON.parse(line)
      if (method === 'hold') { held = id; return }
      if (method === 'release') reply(held)
      if (method === 'account.close') closed.push(params.accountId)
      reply(id)
    })
  `,
  )
  const pool = new BridgePool({ pythonBin: process.execPath, scriptPath, maxBuckets: 2 })
  const probe = (proxy: string, accountId: string) =>
    pool.call<{ pid: number; closed: string[] }>(proxy, 'probe', { accountId })
  try {
    const a = await probe('', 'a')
    await probe('proxy-b', 'b')
    await pool.closeAccount('a')
    assert.deepEqual((await probe('', 'a')).closed, ['a'])
    assert.deepEqual((await probe('proxy-b', 'b')).closed, [])

    const held = pool.call<{ pid: number }>('', 'hold', { accountId: 'a' })
    const heldB = pool.call('proxy-b', 'hold', { accountId: 'b' })
    const overflow = probe('proxy-c', 'c')
    assert.equal(pool['workers'].size, 3)
    await overflow
    assert.equal(pool['workers'].size, 2)
    await Promise.all([pool.call('', 'release', {}), pool.call('proxy-b', 'release', {})])
    assert.equal((await held).pid, a.pid)
    await heldB
  } finally {
    await pool.closeAll()
  }
})

test('session and baseline failures retry before sending exactly once', async (t) => {
  const { fleet, bridge, id } = await setup(t)
  bridge.errors.set('session.start', ['VM_UNAVAILABLE'])
  bridge.errors.set('chat.history', ['TIMEOUT'])
  const account = await dispatch(fleet, id)
  assert.equal(account.execution, 'running')
  assert.equal(bridge.count('session.start'), 3)
  assert.equal(bridge.count('chat.send'), 1)
  assert.ok(
    !fleet.recentEvents().some((e) => e.kind === 'execution' && e.execution === 'delivery_uncertain'),
  )
})

test('pre-send retries stop after three, and expired credentials fail without a send', async (t) => {
  const { fleet, bridge, id } = await setup(t)
  bridge.errors.set('session.start', Array(4).fill('RATE_LIMITED'))
  const account = await dispatch(fleet, id)
  assert.equal(account.execution, 'failed')
  const attempt = fleet.db.one<{ status: string; attempts: number }>(
    'SELECT status, attempts FROM dispatch_attempts WHERE taskId=?',
    account.taskId,
  )!
  assert.equal(attempt.status, 'absent')
  assert.equal(attempt.attempts, 4)
  bridge.errors.set('session.start', ['AUTH_EXPIRED'])
  const expired = await dispatch(fleet, id)
  assert.equal(expired.connection, 'auth_required')
  assert.equal(expired.execution, 'failed')
  assert.equal(bridge.count('chat.send'), 0)
})

for (const failure of ['TIMEOUT', 'DELIVERY_UNCONFIRMED']) {
  test('post-send ' + failure + ' stays uncertain without automatic resend', async (t) => {
    const { fleet, bridge, id } = await setup(t)
    if (failure === 'TIMEOUT') bridge.errors.set('chat.send', [failure])
    else bridge.echo = false
    assert.equal((await dispatch(fleet, id)).execution, 'delivery_uncertain')
    await fleet.reconcile(id)
    await fleet.dispatch.idle()
    assert.equal(fleet.registry.get(id).execution, 'delivery_uncertain')
    assert.equal(bridge.count('chat.send'), 1)
  })
}

test('idle probes advance syncedAt, reset failures, and degrade only after three consecutive errors', async (t) => {
  const { fleet, bridge, id } = await setup(t)
  await fleet.reconcile(id)
  const previous = '2020-01-01T00:00:00.000Z'
  fleet.db.run('UPDATE account_state SET syncedAt=? WHERE accountId=?', previous, id)
  bridge.errors.set('vm.health', ['TIMEOUT', 'NETWORK_ERROR'])
  await assert.rejects(fleet.reconcile(id), BridgeError)
  await assert.rejects(fleet.reconcile(id), BridgeError)
  await fleet.reconcile(id)
  assert.ok(fleet.registry.get(id).syncedAt! > previous)
  bridge.errors.set('vm.health', ['TIMEOUT', 'RATE_LIMITED', 'VM_UNAVAILABLE'])
  for (let i = 0; i < 3; i++) {
    assert.equal(fleet.registry.get(id).connection, 'online')
    await assert.rejects(fleet.reconcile(id), BridgeError)
  }
  assert.equal(fleet.registry.get(id).connection, 'unavailable')
  assert.equal(fleet.registry.get(id).freshness, 'stale')
  await fleet.connectProtocol(id)
  assert.equal(fleet.registry.get(id).connection, 'online')
  bridge.errors.set('vm.health', ['AUTH_EXPIRED'])
  await fleet.reconcile(id)
  assert.equal(fleet.registry.get(id).connection, 'auth_required')
})

test('backoff reconnect restores a degraded account and retries transient startup failures', async (t) => {
  const { fleet, bridge, id, restart } = await setup(t, true)
  bridge.errors.set('vm.health', Array(3).fill('NETWORK_ERROR'))
  for (let i = 0; i < 3; i++) await assert.rejects(fleet.reconcile(id), BridgeError)
  await until(() => fleet.registry.get(id).connection === 'online')
  assert.equal(bridge.count('account.verify'), 2)
  bridge.errors.set('account.verify', ['TIMEOUT'])
  const restarted = await restart()
  await until(() => restarted.registry.get(id).connection === 'online')
  assert.equal(bridge.count('account.verify'), 4)
})

test('startup stops after five attempts and never retries an expired session', async (t) => {
  const { bridge, id, restart } = await setup(t, true)
  t.mock.method(Math, 'random', () => 0)
  bridge.errors.set('account.verify', Array(5).fill('NETWORK_ERROR'))
  const failed = await restart()
  await until(() => bridge.count('account.verify') >= 6) // import + five startup attempts
  assert.equal(failed['retryTimers'].has(id), false)
  assert.equal(failed.registry.get(id).connection, 'unavailable')
  bridge.errors.set('vm.health', ['AUTH_EXPIRED'])
  const expired = await restart()
  await until(() => expired.registry.get(id).connection === 'auth_required')
  assert.equal(expired['retryTimers'].has(id), false)
  assert.equal(bridge.count('account.verify'), 7)
})

test('approval list failures preserve pending items, partial and final resolutions close them in order', async (t) => {
  const { fleet, bridge, id } = await setup(t)
  await dispatch(fleet, id)
  bridge.approvals = ['a', 'b', 'c']
  await fleet.reconcile(id)
  assert.equal(fleet.registry.get(id).execution, 'waiting_approval')
  bridge.errors.set('approvals.list', ['TIMEOUT'])
  bridge.approvals = ['b', 'c']
  await fleet.reconcile(id)
  assert.equal(fleet.approvals().filter((a) => a.status === 'pending').length, 3)
  await fleet.reconcile(id)
  assert.equal(fleet.registry.get(id).execution, 'waiting_approval')
  assert.equal(fleet.approvals().find((a) => a.id === 'a')?.status, 'approved')
  bridge.approvals = []
  await fleet.reconcile(id)
  assert.equal(fleet.registry.get(id).execution, 'running')
  assert.ok(fleet.approvals().every((a) => a.status === 'approved'))
  bridge.events.push({ seq: 2, text: 'done', isFinalReply: true })
  await fleet.reconcile(id)

  await dispatch(fleet, id)
  bridge.approvals = ['d']
  await fleet.reconcile(id)
  assert.equal(fleet.registry.get(id).execution, 'waiting_approval')
  bridge.events.push({ seq: 2, text: 'complete', isFinalReply: true })
  await fleet.reconcile(id)
  assert.equal(fleet.registry.get(id).execution, 'completed')
  assert.equal(fleet.approvals().find((a) => a.id === 'd')?.status, 'approved')
})

test('progress and approval polls have independent 10s and 15s limits', async (t) => {
  const { fleet, bridge, id } = await setup(t)
  await dispatch(fleet, id)
  let time = Date.now()
  t.mock.method(Date, 'now', () => time)
  const steps = () => fleet.recentEvents().filter((event) => event.kind === 'step').length
  const daily = t.mock.method(fleet.hub, 'daily')
  for (let i = 0; i < 4; i++) {
    bridge.events.push({ seq: i + 2, isCommentary: true, text: 'progress ' + i })
    await fleet.reconcile(id)
    assert.equal(steps(), 1 + Math.floor(i / 2))
    assert.equal(bridge.count('approvals.list'), i === 3 ? 2 : 1)
    time += 5000
  }
  assert.equal(daily.mock.callCount(), 0)
})

test('overlapping fleet ticks bound concurrency and service all 50 accounts', async (t) => {
  const { fleet, id } = await setup(t)
  const ids = [id]
  await fleet.db.write(() => {
    for (let i = 1; i < 50; i++) {
      ids.push(fleet.registry.insert({ name: 'account ' + i, tags: [], driver: 'protocol' }))
    }
    fleet.db.run("UPDATE account_state SET connection='online', execution='running'")
  }, true)
  let active = 0
  let peak = 0
  const seen: string[] = []
  fleet.protocol.reconcile = async (accountId) => {
    peak = Math.max(peak, ++active)
    await wait(5)
    active--
    seen.push(accountId)
    return {
      events: [],
      cursor: { conversationId: 'main', position: 0 },
      receipts: {},
      confirmedAbsent: [],
    }
  }
  fleet.tick()
  fleet.tick()
  await until(() => seen.length >= 50)
  assert.equal(peak, 12)
  assert.deepEqual(seen.sort(), ids.sort())
  fleet.db.flush()
})

test('snapshot and daily coalescing broadcasts the latest state and subscribe stays immediate', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let version = 0
  const hub = new Hub(() => {
    versions.push(version)
    return []
  })
  const versions: number[] = []
  let daily = 0
  try {
    hub.subscribe((e) => {
      if (e.type === 'refresh' && e.resource === 'daily') daily++
    })
    assert.deepEqual(versions, [0])
    for (let i = 1; i <= 100; i++) {
      version = i
      hub.snapshot()
      hub.daily()
    }
    t.mock.timers.tick(249)
    assert.deepEqual(versions, [0])
    t.mock.timers.tick(1)
    assert.deepEqual(versions, [0, 100])
    version = 101
    hub.snapshot()
    hub.daily()
    t.mock.timers.tick(749)
    assert.deepEqual(versions, [0, 100, 101])
    assert.equal(daily, 0)
    t.mock.timers.tick(1)
    assert.equal(daily, 1)
  } finally {
    hub.close()
  }
})

test('authenticated connector polls skip idle writes but still lease and reclaim work', async (t) => {
  const { fleet } = await setup(t)
  const { accountId: id } = await fleet.create({ driver: 'connector', name: 'pull', tags: [] })
  const auth = 'Bearer ' + (await fleet.issueConnectorToken(id)).token
  const pull = () => fleet.connectorPull(id, auth)
  await pull()
  const write = t.mock.method(fleet.db, 'write')
  for (let i = 0; i < 50; i++) assert.equal((await pull()).task, null)
  assert.equal(write.mock.callCount(), 0)
  assert.equal(fleet.registry.get(id).connection, 'online')
  fleet.db.run("UPDATE account_state SET syncedAt='2000-01-01T00:00:00.000Z' WHERE accountId=?", id)
  await pull()
  assert.equal(write.mock.callCount(), 1)
  const account = await dispatch(fleet, id)
  assert.equal((await pull()).task?.taskId, account.taskId)
  assert.equal((await pull()).task, null)
  fleet.db.run(
    "UPDATE connector_outbox SET leaseExpiresAt='2000-01-01T00:00:00.000Z' WHERE accountId=?",
    id,
  )
  assert.equal((await pull()).task?.attempts, 2)
})
