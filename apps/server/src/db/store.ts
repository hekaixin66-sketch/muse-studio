import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { schema } from './schema.js'

type Work = { run: () => unknown; resolve: (result: any) => void; reject: (error: unknown) => void }
export class Store {
  readonly db: DatabaseSync
  private pending: Work[] = []
  private timer?: NodeJS.Timeout
  private closed = false
  private notifications = new Set<() => void>()
  constructor(
    path: string,
    private delay = 150,
  ) {
    mkdirSync(dirname(path), { recursive: true })
    this.db = new DatabaseSync(path)
    this.db.exec(
      'PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;',
    )
    this.db.exec('BEGIN IMMEDIATE;' + schema + 'COMMIT;')
  }
  all<T>(sql: string, ...values: SQLInputValue[]) {
    return this.db.prepare(sql).all(...values) as T[]
  }
  one<T>(sql: string, ...values: SQLInputValue[]) {
    return this.db.prepare(sql).get(...values) as T | undefined
  }
  run(sql: string, ...values: SQLInputValue[]) {
    return this.db.prepare(sql).run(...values)
  }
  afterCommit(fn: () => void) {
    this.notifications.add(fn)
  }
  write<T>(fn: () => T, urgent = false): Promise<T> {
    if (this.closed) return Promise.reject(new Error('Store closed'))
    return new Promise<T>((resolve, reject) => {
      this.pending.push({ run: fn, resolve, reject })
      if (urgent) this.flush()
      else this.timer ??= setTimeout(() => this.flush(), this.delay)
    })
  }
  // Each job is synchronous and isolated. Failed jobs cannot leak notifications.
  flush() {
    clearTimeout(this.timer)
    this.timer = undefined
    if (!this.pending.length) return
    const jobs = this.pending.splice(0)
    const done: Array<() => void> = []
    const publish = new Set<() => void>()
    try {
      this.db.exec('BEGIN IMMEDIATE')
      for (const job of jobs) {
        this.notifications.clear()
        this.db.exec('SAVEPOINT job')
        try {
          const result = job.run()
          if (result instanceof Promise) throw new Error('Async transaction')
          this.db.exec('RELEASE job')
          for (const fn of this.notifications) publish.add(fn)
          done.push(() => job.resolve(result))
        } catch (error) {
          this.db.exec('ROLLBACK TO job; RELEASE job')
          done.push(() => job.reject(error))
        }
      }
      this.db.exec('COMMIT')
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      jobs.forEach((job) => job.reject(error))
      return
    }
    done.forEach((resolve) => resolve())
    for (const notify of publish) notify()
  }
  close() {
    this.flush()
    this.closed = true
    this.db.close()
  }
}
