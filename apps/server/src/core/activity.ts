import type { Activity, DailyDigest, DurableEvent, Task } from '@muse/shared'
import type { Store } from '../db/store.js'
const formats = new Map<string, Intl.DateTimeFormat>()
export function dateAt(zone: string, at = Date.now()) {
  if (!formats.has(zone))
    formats.set(
      zone,
      new Intl.DateTimeFormat('sv-SE', {
        timeZone: zone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }),
    )
  return formats.get(zone)!.format(at)
}
// Find the first UTC instant of the local calendar day, including 23/25-hour DST days.
export function bounds(date: string, zone: string) {
  const start = (day: string) => {
    const utc = Date.parse(day + 'T00:00:00Z')
    let lo = utc - 86400000,
      hi = utc + 86400000
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2)
      if (dateAt(zone, mid) < day) lo = mid + 1
      else hi = mid
    }
    return new Date(lo).toISOString()
  }
  return [start(date), start(new Date(Date.parse(date) + 86400000).toISOString().slice(0, 10))]
}
export class ActivityEngine {
  constructor(
    private db: Store,
    private zone: () => string,
  ) {}
  timeline(accountId: string, date = dateAt(this.zone())) {
    return this.db
      .all<{ payload: string }>(
        'SELECT payload FROM events WHERE accountId=? AND at>=? AND at<? ORDER BY at DESC,rowid DESC',
        accountId,
        ...bounds(date, this.zone()),
      )
      .map((row) => JSON.parse(row.payload) as DurableEvent)
  }
  read(date = dateAt(this.zone())): Activity {
    const range = bounds(date, this.zone())
    const items = this.db
      .all<{ accountId: string }>('SELECT accountId FROM accounts ORDER BY rowid')
      .map(({ accountId }): DailyDigest => ({
        accountId,
        date,
        completed: 0,
        failed: 0,
        approvals: 0,
        seconds: 0,
        highlights: [],
        anomalies: [],
      }))
    const byId = new Map(items.map((item) => [item.accountId, item]))
    for (const task of this.db.all<Task>(
      'SELECT * FROM tasks WHERE endedAt>=? AND endedAt<? ORDER BY endedAt DESC',
      ...range,
    )) {
      const d = byId.get(task.accountId)!
      if (task.execution === 'completed') {
        d.completed++
        d.highlights.push(task.result.slice(0, 200))
      } else {
        d.failed++
        d.anomalies.push(task.result || '任务失败')
      }
      if (task.startedAt)
        d.seconds += Math.max(
          0,
          Math.round((Date.parse(task.endedAt!) - Date.parse(task.startedAt)) / 1000),
        )
    }
    for (const row of this.db.all<{ payload: string }>(
      "SELECT payload FROM events WHERE at>=? AND at<? AND kind IN ('approval','execution','connection','artifact') ORDER BY at DESC",
      ...range,
    )) {
      const event = JSON.parse(row.payload) as DurableEvent
      const d = byId.get(event.accountId)!
      if (event.kind === 'approval' && event.approval.status === 'pending') d.approvals++
      if (event.kind === 'artifact') d.highlights.push('产物 · ' + event.artifact.name)
      if (event.kind === 'execution' && event.execution === 'delivery_uncertain')
        d.anomalies.push('投递未确认')
      if (event.kind === 'connection' && event.connection !== 'online')
        d.anomalies.push(event.connection === 'auth_required' ? '需要重新登录' : '连接中断')
    }
    return { date, items }
  }
  rebuild(date = dateAt(this.zone())) {
    return this.db.write(() => {
      const result = this.read(date)
      for (const item of result.items)
        this.db.run(
          'INSERT OR REPLACE INTO daily_digests VALUES(?,?,?,?)',
          date,
          item.accountId,
          this.zone(),
          JSON.stringify(item),
        )
      return result
    }, true)
  }
}
