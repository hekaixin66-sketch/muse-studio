import type { Account, CreateAccount, DriverKind, MuseDriver, State } from '@muse/shared'
import type { z } from 'zod'
import type { Store } from '../db/store.js'
import { groups, examples, eventBase, approvalFor } from '../drivers/mock.js'
import type { Journal } from './events.js'
import { randomUUID } from 'node:crypto'
import { bounds, dateAt } from './activity.js'
export type Drivers = Record<DriverKind, MuseDriver>
export class Registry {
  constructor(
    private db: Store,
    readonly drivers: Drivers,
  ) {}
  private query(id?: string) {
    return this.db
      .all<State & { name: string; driver: DriverKind; tags: string }>(
        'SELECT s.*,a.name,a.tags,a.driver FROM accounts a JOIN account_state s USING(accountId) ' +
          (id ? 'WHERE a.accountId=?' : 'ORDER BY a.rowid'),
        ...(id ? [id] : []),
      )
      .map((a): Account => ({
        ...a,
        tags: JSON.parse(a.tags),
        capabilities: this.drivers[a.driver].capabilities(),
      }))
  }
  list() {
    return this.query()
  }
  get(id: string) {
    const account = this.query(id)[0]
    if (!account) throw new Error('账号不存在')
    return account
  }
  insert({ name, driver, tags }: z.infer<typeof CreateAccount>, id: string = randomUUID()) {
    const mock = driver === 'mock'
    this.db.run(
      'INSERT INTO accounts(accountId,name,tags,driver) VALUES(?,?,?,?)',
      id,
      name,
      JSON.stringify(tags),
      driver,
    )
    this.db.run(
      'INSERT INTO account_state VALUES(?,?,?,?,?,?,?,?,?)',
      id,
      mock ? 'online' : driver === 'protocol' ? 'auth_required' : 'unavailable',
      'idle',
      mock ? 'live' : 'unknown',
      null,
      '等待任务',
      mock ? new Date().toISOString() : null,
      null,
      null,
    )
    return id
  }
  seed(journal: Journal, zone: string) {
    if (this.list().length) return
    const ids = Array.from({ length: 50 }, (_, i) => {
      const num = String(i + 1).padStart(2, '0')
      return this.insert({ name: 'Muse ' + num, driver: 'mock', tags: [groups[i % 5]] }, 'muse-' + num)
    })
    const base = Date.now()
    // Compress the fixture when booting shortly after local midnight.
    const midnight = Date.parse(bounds(dateAt(zone, base), zone)[0])
    const scale = Math.min(1000, (base - midnight) / 7200)
    const iso = (seconds: number) => new Date(base - seconds * scale).toISOString()
    for (const live of [false, true]) {
      const targets = live ? ids.slice(0, 18) : ids
      const batchId = randomUUID()
      const instruction = live ? '智能办公市场动态追踪' : '每日情报与运营简报'
      this.db.run(
        'INSERT INTO batches VALUES(?,?,?,?,?,?)',
        batchId,
        instruction,
        JSON.stringify(targets),
        live ? '跨组协作' : '全部账号',
        iso(live ? 120 : 7200),
        'dispatched',
      )
      targets.forEach((accountId, i) => {
        const [prompt, result] = examples[i % 5]
        const taskId = randomUUID()
        const age = live ? 110 - i * 4 : 6800 - i * 125
        const event = { accountId, taskId }
        this.db.run(
          "INSERT INTO tasks(id,batchId,accountId,execution,instruction,remoteTaskId,conversationId) VALUES(?,?,?,'queued',?,?,?)",
          taskId,
          batchId,
          accountId,
          prompt,
          'mock-' + taskId,
          'main',
        )
        this.db.run(
          "INSERT INTO dispatch_attempts VALUES(?,?,?,'accepted',?,1)",
          taskId,
          taskId,
          iso(age),
          JSON.stringify({
            remoteTaskId: 'mock-' + taskId,
            conversationId: 'main',
            acceptedAt: iso(age),
          }),
        )
        journal.append({
          ...event,
          id: randomUUID(),
          at: iso(age),
          kind: 'execution',
          execution: 'queued',
          step: '已排队',
        })
        journal.append({
          ...event,
          id: randomUUID(),
          at: iso(age - 1),
          kind: 'execution',
          execution: 'running',
          step: '检索资料',
        })
        journal.append({
          ...event,
          id: randomUUID(),
          at: iso(age - 14),
          kind: 'step',
          step: ['归纳主要发现', '核对数据来源', '整理样本', '提取关键指标'][i % 4],
        })
        if (!live || i < 5) {
          const failed = live ? i === 4 : i === 36
          journal.append({
            ...event,
            id: randomUUID(),
            at: iso(live ? 30 : age - 180),
            kind: 'execution',
            execution: failed ? 'failed' : 'completed',
            result: failed ? '数据源响应超时' : result,
            step: failed ? '数据源响应超时' : '简报已完成',
          })
        } else if (i === 6 || i === 13) {
          journal.append({
            ...event,
            id: randomUUID(),
            at: iso(10),
            kind: 'approval',
            approval: { ...approvalFor(accountId, taskId), createdAt: iso(10) },
          })
        }
      })
    }
    for (const [i, accountId] of ids.entries()) {
      journal.append({
        ...eventBase(accountId),
        at: iso(i % 7),
        kind: 'connection',
        connection: i === 42 ? 'auth_required' : i === 10 ? 'reconnecting' : 'online',
        freshness: i === 42 || i === 10 ? 'stale' : i % 8 === 0 ? 'reconciled' : 'live',
      })
    }
  }
}
