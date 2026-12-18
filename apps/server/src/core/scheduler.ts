import { randomUUID } from 'node:crypto'
import type { CreateSchedule, Schedule, UpdateSchedule } from '@muse/shared'
import type { Store } from '../db/store.js'

type ScheduleRow = Omit<Schedule, 'enabled'> & { enabled: number }

function mapRow(r: ScheduleRow): Schedule {
  return { ...r, enabled: Boolean(r.enabled) }
}

function localDateTime(ms: number, timezone: string) {
  const d = new Date(ms)
  const date = d.toLocaleDateString('sv-SE', { timeZone: timezone })
  const hm = d.toLocaleTimeString('en-GB', {
    timeZone: timezone,
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
  })
  return { date, hm }
}

export class Scheduler {
  private running = new Set<string>()
  constructor(
    private db: Store,
    private timezone: () => string,
    private handlers: {
      dailyDigest: () => Promise<string>
      healthCheck: () => Promise<string>
      onChanged: () => void
    },
  ) {}

  seedDefaults() {
    const count = this.db.one<{ n: number }>('SELECT COUNT(*) n FROM schedules')?.n ?? 0
    if (count > 0) return
    const defaults: Schedule[] = [
      {
        id: 'sched-daily-digest',
        name: '每日全舰队日报归档',
        kind: 'daily_digest',
        timeOfDay: '23:00',
        intervalMinutes: 1440,
        enabled: true,
        lastRunAt: null,
        lastSummary: '尚未执行',
      },
      {
        id: 'sched-health-check',
        name: '舰队健康与对账巡检',
        kind: 'health_check',
        timeOfDay: '00:00',
        intervalMinutes: 30,
        enabled: true,
        lastRunAt: null,
        lastSummary: '尚未执行',
      },
    ]
    for (const s of defaults) {
      this.db.run(
        'INSERT OR IGNORE INTO schedules VALUES(?,?,?,?,?,?,?,?)',
        s.id,
        s.name,
        s.kind,
        s.timeOfDay,
        s.intervalMinutes,
        s.enabled ? 1 : 0,
        s.lastRunAt,
        s.lastSummary,
      )
    }
  }

  list(): Schedule[] {
    return this.db
      .all<ScheduleRow>('SELECT * FROM schedules ORDER BY rowid ASC')
      .map(mapRow)
  }

  get(id: string): Schedule {
    const row = this.db.one<ScheduleRow>('SELECT * FROM schedules WHERE id=?', id)
    if (!row) throw new Error('定时任务不存在')
    return mapRow(row)
  }

  create(input: CreateSchedule) {
    return this.db.write(() => {
      const id = randomUUID()
      this.db.run(
        'INSERT INTO schedules VALUES(?,?,?,?,?,?,NULL,?)',
        id,
        input.name,
        input.kind,
        input.timeOfDay,
        input.intervalMinutes,
        input.enabled ? 1 : 0,
        '尚未执行',
      )
      this.db.afterCommit(this.handlers.onChanged)
      return this.get(id)
    }, true)
  }

  update(id: string, patch: UpdateSchedule) {
    return this.db.write(() => {
      const cur = this.get(id)
      const next: Schedule = {
        ...cur,
        name: patch.name ?? cur.name,
        timeOfDay: patch.timeOfDay ?? cur.timeOfDay,
        intervalMinutes: patch.intervalMinutes ?? cur.intervalMinutes,
        enabled: patch.enabled ?? cur.enabled,
      }
      this.db.run(
        'UPDATE schedules SET name=?,timeOfDay=?,intervalMinutes=?,enabled=? WHERE id=?',
        next.name,
        next.timeOfDay,
        next.intervalMinutes,
        next.enabled ? 1 : 0,
        id,
      )
      this.db.afterCommit(this.handlers.onChanged)
      return this.get(id)
    }, true)
  }

  remove(id: string) {
    return this.db.write(() => {
      this.get(id)
      this.db.run('DELETE FROM schedules WHERE id=?', id)
      this.db.afterCommit(this.handlers.onChanged)
      return { ok: true }
    }, true)
  }

  async runNow(id: string): Promise<Schedule> {
    const item = this.get(id)
    if (this.running.has(id)) return item
    this.running.add(id)
    try {
      const summary =
        item.kind === 'daily_digest'
          ? await this.handlers.dailyDigest()
          : await this.handlers.healthCheck()
      const at = new Date().toISOString()
      return await this.db.write(() => {
        this.db.run('UPDATE schedules SET lastRunAt=?,lastSummary=? WHERE id=?', at, summary, id)
        this.db.afterCommit(this.handlers.onChanged)
        return this.get(id)
      }, true)
    } finally {
      this.running.delete(id)
    }
  }

  tick(nowMs = Date.now()) {
    const tz = this.timezone()
    const { date: today, hm } = localDateTime(nowMs, tz)
    for (const s of this.list()) {
      if (!s.enabled || this.running.has(s.id)) continue
      if (s.kind === 'daily_digest') {
        const lastDate = s.lastRunAt ? localDateTime(Date.parse(s.lastRunAt), tz).date : ''
        if (lastDate !== today && hm >= s.timeOfDay) {
          void this.runNow(s.id).catch(() => {})
        }
      } else if (s.kind === 'health_check') {
        const elapsedMin = s.lastRunAt ? (nowMs - Date.parse(s.lastRunAt)) / 60000 : Infinity
        if (elapsedMin >= s.intervalMinutes) {
          void this.runNow(s.id).catch(() => {})
        }
      }
    }
  }
}
