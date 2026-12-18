import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync } from 'node:fs'
import { open, rm } from 'node:fs/promises'
import { extname, join, resolve } from 'node:path'
import type { AttachmentKind, UploadedAttachment } from '@muse/shared'
import { uploadSchema } from '../db/schema.js'
import type { Store } from '../db/store.js'

export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024
const generic = 'application/octet-stream'
const types: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

export class UploadError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message)
  }
}

function cleanFilename(name: string) {
  const leaf = name
    .split(/[\\/]/)
    .pop()!
    .replace(/\p{Cc}/gu, '')
    .trim()
    .slice(0, 200)
    .replace(/\p{Cs}/gu, '')
    .trim()
  return !leaf || /^\.+$/.test(leaf) ? 'attachment.bin' : leaf
}

function mediaType(input: string | undefined, ext: string) {
  const mime = input?.split(';')[0].trim().toLowerCase()
  if (!mime || mime === generic) return types[ext] ?? generic
  if (mime.length > 160 || !/^[a-z0-9][a-z0-9.+_-]*\/[a-z0-9][a-z0-9.+_-]*$/.test(mime)) {
    throw new UploadError('附件 MIME 类型无效')
  }
  return mime
}

function classify(mime: string): AttachmentKind {
  const category = mime.split('/')[0]
  return category === 'image' || category === 'video' || category === 'audio' ? category : 'file'
}

type Stored = UploadedAttachment & { storageName: string }
type Resolved = UploadedAttachment & { localPath: string }

export class UploadStore {
  private readonly dir: string
  constructor(
    private readonly db: Store,
    dataDir: string,
  ) {
    this.dir = resolve(dataDir, 'uploads')
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    db.db.exec(uploadSchema)
  }

  async saveBuffer(
    filename: string,
    mimeType: string | undefined,
    data: Buffer,
  ): Promise<UploadedAttachment> {
    if (!data.length) throw new UploadError('附件不能为空')
    if (data.length > MAX_UPLOAD_BYTES) throw new UploadError('附件大小不能超过 50 MiB', 413)
    filename = cleanFilename(filename)
    const ext = extname(filename).toLowerCase()
    const mime = mediaType(mimeType, ext)
    const storageName = randomUUID() + (/^\.[a-z0-9]{1,16}$/.test(ext) ? ext : '')
    const path = join(this.dir, storageName)
    const item = {
      id: randomUUID(),
      filename,
      mimeType: mime,
      kind: classify(mime),
      size: data.length,
      createdAt: new Date().toISOString(),
    }
    const file = await open(path, 'wx', 0o600)
    try {
      try {
        await file.writeFile(data)
      } finally {
        await file.close()
      }
      await this.db.write(
        () =>
          this.db.run(
            'INSERT INTO uploads(id,filename,mimeType,size,kind,storageName,createdAt) VALUES(?,?,?,?,?,?,?)',
            item.id,
            filename,
            mime,
            item.size,
            item.kind,
            storageName,
            item.createdAt,
          ),
        true,
      )
      return item
    } catch (error) {
      await rm(path, { force: true })
      throw error
    }
  }

  async saveBase64(filename: string, mimeType: string | undefined, dataBase64: string) {
    if (dataBase64.length > Math.ceil(MAX_UPLOAD_BYTES / 3) * 4) {
      throw new UploadError('附件大小不能超过 50 MiB', 413)
    }
    if (
      !/^[A-Za-z0-9+/]*={0,2}$/.test(dataBase64) ||
      dataBase64.length % 4 === 1 ||
      (dataBase64.includes('=') && dataBase64.length % 4 !== 0)
    ) {
      throw new UploadError('附件 Base64 数据无效')
    }
    return this.saveBuffer(filename, mimeType, Buffer.from(dataBase64, 'base64'))
  }

  list(limit = 100): UploadedAttachment[] {
    return this.db.all<UploadedAttachment>(
      'SELECT id,filename,mimeType,size,kind,createdAt FROM uploads ORDER BY createdAt DESC,rowid DESC LIMIT ?',
      limit,
    )
  }

  get(id: string): Resolved | undefined {
    const row = this.db.one<Stored>('SELECT * FROM uploads WHERE id=?', id)
    if (!row) return
    const { storageName, ...item } = row
    return { ...item, localPath: join(this.dir, storageName) }
  }

  resolveMany(ids: string[]): Resolved[] {
    return ids.map((id) => {
      const item = this.get(id)
      if (!item) throw new UploadError('附件不存在或已删除', 404)
      const stat = lstatSync(item.localPath, { throwIfNoEntry: false })
      if (!stat?.isFile() || stat.size !== item.size) throw new UploadError('附件文件缺失或已损坏', 404)
      return item
    })
  }

  async remove(id: string): Promise<void> {
    const item = this.get(id)
    if (!item) throw new UploadError('附件不存在或已删除', 404)
    await rm(item.localPath, { force: true })
    // Keep batch references so a pending delivery cannot silently omit a deleted file.
    await this.db.write(() => this.db.run('DELETE FROM uploads WHERE id=?', id), true)
  }
}
