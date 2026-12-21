import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

type Entry = { accountId: string; mime: string; size: number; at: number }

// Serialize index mutations, never remote fetches. The index is rebuilt once after restart.
export class MediaDiskCache {
  private readonly dir: string
  private entries = new Map<string, Entry>()
  private bytes = 0
  private ready = false
  private pending = Promise.resolve()

  constructor(
    dir: string,
    private readonly capacity = 200 * 1024 * 1024,
  ) {
    this.dir = join(dir, 'media-cache')
  }

  private async load() {
    await mkdir(this.dir, { recursive: true })
    this.entries.clear()
    this.bytes = 0
    const names = new Set(await readdir(this.dir))
    for (const name of names) {
      // A crash between the two renames may leave an unindexed payload.
      if (
        /^[a-f0-9]{64}\.[a-f0-9-]+\.tmp(\.json)?$/.test(name) ||
        (/^[a-f0-9]{64}$/.test(name) && !names.has(name + '.json'))
      ) {
        await rm(join(this.dir, name), { force: true })
        continue
      }
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue
      const key = name.slice(0, -5)
      try {
        const meta = JSON.parse(await readFile(join(this.dir, name), 'utf8'))
        const file = await stat(join(this.dir, key))
        if (
          meta.size !== file.size ||
          typeof meta.mime !== 'string' ||
          typeof meta.accountId !== 'string'
        )
          throw new Error('Invalid media metadata')
        this.entries.set(key, { ...meta, at: file.mtimeMs })
        this.bytes += file.size
      } catch {
        await this.remove(key)
      }
    }
    await this.trim()
    this.ready = true
  }

  private enqueue<T>(run: () => Promise<T>) {
    const task = this.pending.then(async () => {
      if (!this.ready) await this.load()
      return run()
    })
    this.pending = task.then(
      () => {},
      () => {},
    )
    return task
  }

  private async remove(key: string) {
    this.bytes -= this.entries.get(key)?.size ?? 0
    this.entries.delete(key)
    await rm(join(this.dir, key), { force: true })
    await rm(join(this.dir, key + '.json'), { force: true })
  }

  private async trim() {
    if (this.bytes <= this.capacity) return
    for (const [key] of [...this.entries].sort((a, b) => a[1].at - b[1].at)) {
      await this.remove(key)
      if (this.bytes <= this.capacity) break
    }
  }

  private async touch(key: string, entry: Entry) {
    entry.at = Date.now()
    const time = new Date(entry.at)
    await utimes(join(this.dir, key), time, time)
  }

  hit(key: string) {
    return this.enqueue(async () => {
      const entry = this.entries.get(key)
      if (entry) await this.touch(key, entry)
    })
  }

  get(key: string, accountId: string) {
    return this.enqueue(async () => {
      const entry = this.entries.get(key)
      if (!entry || entry.accountId !== accountId) return
      const buffer = await readFile(join(this.dir, key))
      if (buffer.length !== entry.size) return
      await this.touch(key, entry)
      return { buffer, mime: entry.mime }
    })
  }

  put(key: string, accountId: string, buffer: Buffer, mime: string) {
    return this.enqueue(async () => {
      if (buffer.length > this.capacity) return
      const meta = { accountId, mime, size: buffer.length, at: Date.now() }
      const file = join(this.dir, key)
      const tmp = file + '.' + randomUUID() + '.tmp'
      try {
        await writeFile(tmp, buffer, { mode: 0o600 })
        await writeFile(tmp + '.json', JSON.stringify(meta), { mode: 0o600 })
        await rename(tmp, file)
        await rename(tmp + '.json', file + '.json')
      } catch (error) {
        await rm(tmp, { force: true })
        await rm(tmp + '.json', { force: true })
        await this.remove(key)
        throw error
      }
      this.bytes += meta.size - (this.entries.get(key)?.size ?? 0)
      this.entries.set(key, meta)
      await this.trim()
    })
  }

  clear(accountId: string) {
    return this.enqueue(async () => {
      for (const [key, entry] of this.entries) {
        if (entry.accountId === accountId) await this.remove(key)
      }
    })
  }

  idle() {
    return this.pending
  }
}
