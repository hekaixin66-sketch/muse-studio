import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import type { DispatchRequest, State, Task, SyncResult } from '@muse/shared'
import { Store } from '../src/db/store.js'
import { Fleet } from '../src/core/fleet.js'
import { reduce } from '../src/core/events.js'
import { backoff, GapDetector } from '../src/core/recovery.js'
import { MockDriver, eventBase, now } from '../src/drivers/mock.js'
import { MemoryVault } from '../src/vault/index.js'
import { bounds, dateAt } from '../src/core/activity.js'
import { Reports } from '../src/agent/reports.js'

function directory(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'muse-tests-'))

  return dir
}
async function setup(t: TestContext, seed = true) {
  const dir = directory(t)
  const mock = new MockDriver(dir, 100)
  const fleet = await new Fleet({
    dir,
    mock,
    background: false,
    seed,
    vault: new MemoryVault(),
    jitter: 0,
  }).start()
  t.after(async () => {
    await fleet.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return fleet
}
test('WAL schema, batching, savepoint rollback and post-commit visibility', async (t) => {
  const path = join(directory(t), 'test.db')
  const db = new Store(path)
  const reader = new DatabaseSync(path, { readOnly: true })
  t.after(() => {
    reader.close()
    db.close()
    rmSync(dirname(path), { recursive: true, force: true })
  })
  assert.equal(db.one<any>('PRAGMA journal_mode').journal_mode, 'wal')
  assert.equal(db.one<any>('PRAGMA foreign_keys').foreign_keys, 1)
  assert.equal(db.one<any>('PRAGMA busy_timeout').timeout, 5000)
  assert.equal(
    db.all("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").length,
    19,
  )
  const count = () => reader.prepare('SELECT count(*) n FROM accounts').get()!.n
  const seen: unknown[] = []
  const publish = () => seen.push(count())
  const insert = (id: string) =>
    db.write(() => {
      db.run("INSERT INTO accounts(accountId,name,tags,driver) VALUES(?,?,'[]','mock')", id, id)
      db.afterCommit(publish)
    })
  const first = insert('a')
  const bad = db.write(() => {
    db.run('DELETE FROM accounts')
    db.afterCommit(() => seen.push('bad'))
    throw Error('rollback')
  })
  const second = insert('b')
  assert.equal(count(), 0)
  await Promise.all([first, assert.rejects(bad), second])
  assert.deepEqual(seen, [2])
  const third = insert('c')
  await db.write(() => {}, true)
  await third
  assert.deepEqual(seen, [2, 3])
})
test('orthogonal connection and freshness never erase running state on sleep', () => {
  const state: State = {
    accountId: 'one',
    taskId: 'job',
    connection: 'online',
    execution: 'running',
    freshness: 'live',
    step: '工作',
    startedAt: now(),
    observedAt: now(),
    syncedAt: null,
  }
  const next = reduce(state, {
    ...eventBase('one'),
    kind: 'connection',
    connection: 'reconnecting',
    freshness: 'stale',
  })
  assert.deepEqual(next, { ...state, connection: 'reconnecting', freshness: 'stale' })
  const gap = new GapDetector(0)
  assert.equal(gap.tick(5000), false)
  assert.equal(gap.tick(60000), true)
  assert.equal(
    backoff(1, () => 0.5),
    1000,
  )
  assert.equal(
    backoff(99, () => 0.5),
    30000,
  )
})
test('volatile streams stay out of WAL and journal+cursor roll back as one', async (t) => {
  const f = await setup(t)
  const a = f.registry.get('muse-06')
  const count = () => f.db.one<any>('SELECT count(*) n FROM events').n
  const before = count()
  const e = { ...eventBase(a.accountId), taskId: a.taskId! }
  await f.journal.ingest({ ...e, kind: 'delta', text: '片段' })
  await f.journal.ingest({ ...e, kind: 'heartbeat' })
  assert.equal(count(), before)
  const step = { ...e, kind: 'step' as const, step: '新步骤' }
  const cursor = { conversationId: 'main', position: 123 }
  await assert.rejects(
    f.db.write(() => {
      f.journal.append(step)
      f.journal.cursor(a.accountId, cursor)
      throw Error('abort')
    }, true),
  )
  assert.equal(f.registry.get(a.accountId).step, a.step)
  assert.equal(f.db.all('SELECT * FROM sync_cursors').length, 0)
  await f.journal.ingest(step, cursor)
  await f.journal.ingest(step, cursor)
  assert.equal(count(), before + 1)
  assert.equal(f.registry.get(a.accountId).step, '新步骤')
  assert.equal(f.db.one<any>('SELECT position FROM sync_cursors').position, 123)
})
test('frozen previews, one active task, max five in flight, durable idempotency before IO', async (t) => {
  const f = await setup(t)
  const plan = await f.dispatch.previewBatch({ instruction: '测试' })
  await f.create({ name: 'later', tags: [], driver: 'mock' })
  const conflict = await f.dispatch.previewBatch({ accountIds: [plan.targets[0]], instruction: '二次' })
  let calls = 0,
    active = 0,
    peak = 0
  f.mock.dispatch = async (r) => {
    assert.equal(
      f.db.one<any>('SELECT status FROM dispatch_attempts WHERE idempotencyKey=?', r.idempotencyKey)
        .status,
      'dispatching',
    )
    calls++
    active++
    peak = Math.max(active, peak)
    await wait(8)
    active--
    return { remoteTaskId: r.taskId, conversationId: 'main', acceptedAt: now() }
  }
  await f.dispatch.dispatchBatch(plan.id)
  await f.dispatch.dispatchBatch(plan.id)
  await assert.rejects(f.dispatch.dispatchBatch(conflict.id))
  await f.dispatch.idle()
  assert.equal(calls, plan.targets.length)
  assert.equal(peak, 5)
  assert.equal(new Reports(f).progress(plan.id).running, calls)
})
test('lost receipt: no resend before evidence, reconciliation acknowledges once', async (t) => {
  const f = await setup(t)
  let calls = 0
  const original = f.mock.dispatch.bind(f.mock)
  f.mock.dispatch = async (r) => {
    calls++
    await original(r)
    throw Error('lost receipt')
  }
  const plan = await f.dispatch.previewBatch({ instruction: '测试', accountIds: ['muse-01'] })
  await f.dispatch.dispatchBatch(plan.id)
  await f.dispatch.idle()
  assert.equal(f.registry.get('muse-01').execution, 'delivery_uncertain')
  await f.dispatch.dispatchBatch(plan.id)
  await f.dispatch.idle()
  assert.equal(calls, 1)
  await f.reconcile('muse-01')
  assert.equal(f.registry.get('muse-01').execution, 'running')
  assert.equal(calls, 1)
})
test('only explicit negative reconciliation evidence permits retry with the original key', async (t) => {
  const f = await setup(t)
  const calls: DispatchRequest[] = []
  const original = f.mock.dispatch.bind(f.mock)
  f.mock.dispatch = async (r) => {
    calls.push(r)
    if (calls.length === 1) throw Error('offline')
    return original(r)
  }
  const plan = await f.dispatch.previewBatch({ instruction: '测试', accountIds: ['muse-02'] })
  await f.dispatch.dispatchBatch(plan.id)
  await f.dispatch.idle()
  await f.reconcile('muse-02')
  await f.dispatch.idle()
  assert.equal(calls.length, 1)
  const page: SyncResult = {
    cursor: { conversationId: 'main', position: 1 },
    events: [],
    receipts: {},
    confirmedAbsent: [calls[0].idempotencyKey],
  }
  f.mock.reconcile = async () => page
  await f.reconcile('muse-02')
  await f.dispatch.idle()
  assert.equal(calls.length, 2)
  assert.equal(calls[0].idempotencyKey, calls[1].idempotencyKey)
})
test('restart marks interrupted dispatch uncertain and keeps durable approvals', async (t) => {
  const dir = directory(t)
  const options = { dir, background: false, vault: new MemoryVault() }
  const f = await new Fleet(options).start()
  const id = 'muse-06'
  const task = f.registry.get(id).taskId!
  await f.db.write(() => {
    f.db.run("UPDATE dispatch_attempts SET status='dispatching',receipt=NULL WHERE taskId=?", task)
    f.journal.append({
      ...eventBase(id),
      kind: 'execution',
      taskId: task,
      execution: 'dispatching',
      step: '投递中',
    })
  }, true)
  await f.close()
  const fresh = await new Fleet(options).start()
  t.after(async () => {
    await fresh.close()
    rmSync(dir, { recursive: true, force: true })
  })
  assert.equal(fresh.accounts().length, 50)
  assert.equal(fresh.registry.get(id).execution, 'delivery_uncertain')
  assert.equal(fresh.approvals().length, 2)
  await fresh.reconcile(id)
  assert.equal(fresh.registry.get(id).execution, 'delivery_uncertain')
})
test('Shanghai inclusive midnight, DST, and deterministic replay of daily digests', async (t) => {
  const zone = 'Asia/Shanghai'
  assert.equal(dateAt(zone, Date.parse('2026-12-13T15:59:59.999Z')), '2026-12-13')
  assert.deepEqual(bounds('2026-12-14', zone), ['2026-12-13T16:00:00.000Z', '2026-12-14T16:00:00.000Z'])
  assert.deepEqual(bounds('2026-03-08', 'America/New_York'), [
    '2026-03-08T05:00:00.000Z',
    '2026-03-09T04:00:00.000Z',
  ])
  const f = await setup(t)
  const [start, end] = bounds('2020-06-12', zone)
  const tasks = f.db.all<Task>("SELECT * FROM tasks WHERE execution='completed' LIMIT 2")
  await f.db.write(() => {
    for (const [index, task] of tasks.entries())
      f.db.run('UPDATE tasks SET endedAt=? WHERE id=?', [start, end][index], task.id)
  }, true)
  const a = await f.activity.rebuild('2020-06-12')
  assert.equal(
    a.items.reduce((n, v) => n + v.completed, 0),
    1,
  )
  await f.db.write(() => f.db.run("UPDATE daily_digests SET payload='{}'"), true)
  assert.deepEqual(await f.activity.rebuild(a.date), a)
  assert.equal(f.db.all('SELECT * FROM daily_digests').length, 50)
})
test('SQL progress, ten-per-group reduction and incremental cache by hash', async (t) => {
  const f = await setup(t)
  const reports = new Reports(f)
  const [live, old] = f.dispatch.list()
  assert.deepEqual(
    { ...reports.progress(live.id) },
    {
      total: 18,
      completed: 4,
      waiting: 2,
      running: 11,
      failed: 1,
      queued: 0,
      uncertain: 0,
      percent: 22.2,
    },
  )
  const initial = await reports.summarize(old.id)
  assert.equal(initial.groups.length, 5)
  assert.equal(initial.evidence.length, 50)
  assert.equal(initial.progress.percent, 98)
  await reports.summarize(old.id)
  assert.equal(f.db.all('SELECT * FROM task_digests').length, 50)
  await f.db.write(
    () => f.db.run("UPDATE tasks SET result='更新' WHERE id=?", initial.evidence[0]),
    true,
  )
  const next = await reports.summarize(old.id)
  assert.match(next.summary, /更新/)
  assert.equal(f.db.all('SELECT * FROM task_digests').length, 51)
})
