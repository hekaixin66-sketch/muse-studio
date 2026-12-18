import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { BatchPreview, UploadedAttachment } from '@muse/shared'
import { MAX_UPLOAD_BYTES } from '../src/core/uploads.js'
import { BridgeError, detectPythonRuntime, type BridgeTransport } from '../src/drivers/muse/bridge.js'
import { createApp } from '../src/routes/app.js'
import { MemoryVault } from '../src/vault/index.js'

class AttachmentBridge implements BridgeTransport {
  sends: Array<{ params: Record<string, unknown>; timeout?: number }> = []
  sessions = new Set<string>()
  failSend = false
  async call<T>(
    _proxy: string,
    method: string,
    params: Record<string, unknown>,
    timeout?: number,
  ): Promise<T> {
    const sid = String(params.sessionId)
    switch (method) {
      case 'account.verify':
      case 'vm.health':
        return { ok: true } as T
      case 'session.start':
        return { sessionId: 'session-' + params.accountId } as T
      case 'chat.send':
        this.sends.push({ params, timeout })
        this.sessions.add(sid)
        if (this.failSend) throw new BridgeError('TIMEOUT', 'send timed out', true)
        return { sent: true } as T
      case 'chat.history': {
        const sent = this.sessions.has(sid)
        const files = [{ path: 'workspace/user/files/test.mp4' }]
        const echo = this.failSend ? { uploads: files } : { files }
        return {
          maxSeq: sent ? 11 : 10,
          events: sent ? [{ seq: 11, eventName: 'message.user', messageId: 'echo', ...echo }] : [],
        } as T
      }
      case 'approvals.list':
        return { approvals: [] } as T
      default:
        throw new Error(method)
    }
  }
  async closeAccount() {}
  async closeAll() {}
}

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'muse-attachments-'))
  const bridge = new AttachmentBridge()
  const { app, fleet } = await createApp({
    dir,
    bridge,
    vault: new MemoryVault(),
    background: false,
    seed: false,
    jitter: 0,
  })
  t.after(async () => {
    await app.close()
    await rm(dir, { recursive: true, force: true })
  })
  async function account(name: string) {
    const { accountId } = await fleet.create({ driver: 'protocol', name, tags: [] })
    await fleet.importMuseCookie(accountId, { cookie: 'token_' + name })
    return accountId
  }
  const post = (url: string, payload: object, headers: Record<string, string> = {}) =>
    app.inject({
      method: 'POST',
      url,
      headers: { 'content-type': 'application/json', ...headers },
      payload,
    })
  const binary = (payload: Buffer, name: string, mime = 'application/octet-stream') =>
    post('/api/uploads', payload, {
      'content-type': 'application/octet-stream',
      'x-filename': encodeURIComponent(name),
      'x-mime-type': mime,
    })
  return { app, fleet, dir, bridge, account, post, binary }
}

test('binary upload preserves UTF-8, returns public metadata, serves safe content and deletes disk data', async (t) => {
  const { app, fleet, binary, dir } = await setup(t)
  const bytes = Buffer.from([0, 255, 1, 2])
  const result = await binary(bytes, '../文件夹/图\r\n片.PNG')
  assert.equal(result.statusCode, 200, result.body)
  const item = UploadedAttachment.strict().parse(result.json())
  assert.equal(item.filename, '图片.PNG')
  assert.equal(item.mimeType, 'image/png')
  assert.equal(item.kind, 'image')
  assert.equal(item.size, bytes.length)
  assert.deepEqual((await app.inject('/api/uploads')).json(), [item])
  const { localPath } = fleet.uploads.get(item.id)!
  assert.equal(dirname(localPath), join(dir, 'uploads'))
  assert.match(localPath, /[a-f0-9-]{36}\.png$/)
  if (process.platform !== 'win32') {
    assert.equal((await stat(dirname(localPath))).mode & 0o777, 0o700)
    assert.equal((await stat(localPath)).mode & 0o777, 0o600)
  }
  const url = '/api/uploads/' + item.id
  const content = await app.inject(url + '/content')
  assert.deepEqual(content.rawPayload, bytes)
  assert.equal(content.headers['content-type'], 'image/png')
  assert.equal(content.headers['cache-control'], 'private, max-age=3600')
  assert.equal(content.headers['x-content-type-options'], 'nosniff')
  assert.equal(
    content.headers['content-disposition'],
    "inline; filename*=UTF-8''" + encodeURIComponent(item.filename),
  )
  assert.deepEqual((await app.inject({ method: 'DELETE', url })).json(), { ok: true })
  await assert.rejects(readFile(localPath), { code: 'ENOENT' })
  assert.equal((await app.inject(url + '/content')).statusCode, 404)
  assert.deepEqual((await app.inject('/api/uploads')).json(), [])
})

test('JSON base64 upload normalizes MIME and forces active documents to download', async (t) => {
  const { app, post } = await setup(t)
  const bytes = Buffer.from('<script>alert(1)</script>')
  for (const [filename, mimeType, disposition, kind] of [
    ['x.html', 'TEXT/HTML; charset=utf-8', 'attachment', 'file'],
    ['x.svg', 'image/svg+xml', 'attachment', 'image'],
    ['x.svg', 'image/png', 'attachment', 'image'],
    ['x.zip', '', 'attachment', 'file'],
    ['x.pdf', '', 'inline', 'file'],
    ['x.mp4', '', 'inline', 'video'],
    ['x.m4a', '', 'inline', 'audio'],
  ]) {
    const res = await post('/api/uploads', { filename, mimeType, dataBase64: bytes.toString('base64') })
    assert.equal(res.statusCode, 200, res.body)
    const item = UploadedAttachment.strict().parse(res.json())
    assert.equal(item.kind, kind)
    const content = await app.inject('/api/uploads/' + item.id + '/content')
    assert.deepEqual(content.rawPayload, bytes)
    assert.ok(content.headers['content-disposition']?.startsWith(disposition + ';'))
    assert.equal(content.headers['x-content-type-options'], 'nosniff')
  }
})

test('empty, oversized and malformed uploads are rejected without bypassing the JSON guard', async (t) => {
  const { binary, post, fleet } = await setup(t)
  const empty = await binary(Buffer.alloc(0), 'empty.bin')
  assert.equal(empty.statusCode, 400)
  assert.match(empty.json().error, /不能为空/)
  const large = await binary(Buffer.alloc(MAX_UPLOAD_BYTES + 1), 'large.mp4')
  assert.equal(large.statusCode, 413)
  assert.match(large.json().error, /50 MiB/)
  assert.equal((await post('/api/uploads', { filename: 'file', dataBase64: 'a!!!' })).statusCode, 400)
  assert.equal(
    (await post('/api/accounts', Buffer.from('abc'), { 'content-type': 'application/octet-stream' }))
      .statusCode,
    415,
  )
  assert.deepEqual(fleet.uploads.list(), [])
})

test('direct chat resolves IDs for text and attachment-only sends, with size-adjusted timeouts', async (t) => {
  const { bridge, post, account, fleet } = await setup(t)
  const id = await account('direct')
  const url = '/api/accounts/' + id + '/protocol/chat'
  const item = await fleet.uploads.saveBuffer('片段.mov', undefined, Buffer.alloc(512 * 1024 + 1))
  const attachmentIds = [item.id]
  const sent = await post(url, { attachmentIds, text: '查看视频', sessionId: 'sid' })
  assert.deepEqual(sent.json(), { sent: true, sessionId: 'sid' })
  assert.equal((await post(url, { attachmentIds })).statusCode, 200)
  assert.equal((await post(url + '/send', { attachmentIds, text: '' })).statusCode, 200)
  assert.deepEqual(
    bridge.sends.map((s) => s.params.text),
    ['查看视频', '', ''],
  )
  const localPath = fleet.uploads.get(item.id)!.localPath
  for (const { params, timeout } of bridge.sends) {
    assert.equal(timeout, 38_000)
    assert.deepEqual(params.attachments, [
      {
        localPath,
        size: item.size,
        filename: '片段.mov',
        mimeType: 'video/quicktime',
        kind: 'video',
      },
    ])
  }
  assert.equal((await post(url, { text: ' ' })).statusCode, 400)
  assert.equal((await post(url, { attachmentIds: Array(7).fill(item.id) })).statusCode, 400)
  assert.equal((await post(url, { attachmentIds: ['missing'] })).statusCode, 404)
  await rm(localPath)
  assert.equal((await post(url, { attachmentIds })).statusCode, 404)
  assert.equal(bridge.sends.length, 3)
  const video = await fleet.uploads.saveBuffer('clip.mp4', undefined, Buffer.alloc(20 * 1024 * 1024))
  assert.equal((await post(url, { attachmentIds: [video.id] })).statusCode, 200)
  assert.equal(bridge.sends.at(-1)?.timeout, 180_000)
})

test('batch previews, dispatch and authenticated submit preserve attachment order for each Muse', async (t) => {
  const { app, fleet, bridge, post, account } = await setup(t)
  const image = await fleet.uploads.saveBuffer('cat.jpg', undefined, Buffer.from('jpeg'))
  const pdf = await fleet.uploads.saveBuffer('a.pdf', undefined, Buffer.from('pdf'))
  const payload = { instruction: '整理附件', attachmentIds: [pdf.id, image.id, pdf.id] }
  const accountIds = [await account('first'), await account('second')]
  const preview = await post('/api/batches/preview', { ...payload, accountIds })
  assert.equal(preview.statusCode, 200, preview.body)
  const batch = BatchPreview.parse(preview.json())
  assert.deepEqual(preview.json().attachments, [pdf, image])
  assert.deepEqual((await app.inject('/api/batches/' + batch.id)).json().batch.attachments, [pdf, image])
  const dispatch = await post('/api/batches/dispatch', {
    batchId: batch.id,
    confirmed: true,
    confirmToken: batch.confirmToken,
  })
  assert.deepEqual(dispatch.json().attachments, [pdf, image])
  await fleet.dispatch.idle()
  assert.deepEqual((await app.inject('/api/batches')).json()[0].attachments, [pdf, image])
  const external = [await account('third'), await account('fourth')]
  const { token } = await fleet.issueDispatchApiKey()
  const submit = await post(
    '/api/dispatch/submit',
    { ...payload, accountIds: external },
    { 'x-muse-api-key': token },
  )
  assert.equal(submit.statusCode, 200, submit.body)
  assert.deepEqual(submit.json().batch.attachments, [pdf, image])
  await fleet.dispatch.idle()
  assert.equal(bridge.sends.length, 4)
  for (const accountId of [...accountIds, ...external]) {
    assert.equal(fleet.registry.get(accountId).execution, 'running')
    const send = bridge.sends.find((s) => s.params.accountId === accountId)!
    assert.equal(send.timeout, 34_000)
    assert.equal(send.params.text, payload.instruction)
    assert.deepEqual(
      send.params.attachments,
      [pdf, image].map(({ id, createdAt, ...meta }) => ({
        ...meta,
        localPath: fleet.uploads.get(id)!.localPath,
      })),
    )
  }
})

test('a missing file before delivery fails safely and never sends a partial batch', async (t) => {
  const { fleet, bridge, account } = await setup(t)
  const id = await account('missing')
  const item = await fleet.uploads.saveBuffer('file.txt', undefined, Buffer.from('data'))
  const input = { instruction: 'read', attachmentIds: [item.id], accountIds: [id] }
  const batch = await fleet.dispatch.previewBatch(input)
  await rm(fleet.uploads.get(item.id)!.localPath)
  await assert.rejects(fleet.dispatch.previewBatch(input), /附件文件缺失/)
  await fleet.dispatch.dispatchBatch(batch.id, batch.confirmToken)
  await fleet.dispatch.idle()
  assert.equal(fleet.registry.get(id).execution, 'failed')
  assert.equal(bridge.sends.length, 0)
  assert.equal(fleet.db.one('SELECT * FROM protocol_attempts'), undefined)
})

test('deleting one upload after preview cannot silently drop it from a send', async (t) => {
  const { fleet, bridge, account } = await setup(t)
  const id = await account('deleted')
  const a = await fleet.uploads.saveBuffer('a.txt', undefined, Buffer.from('a'))
  const b = await fleet.uploads.saveBuffer('b.txt', undefined, Buffer.from('b'))
  const batch = await fleet.dispatch.previewBatch({
    instruction: 'read both',
    attachmentIds: [a.id, b.id],
    accountIds: [id],
  })
  await fleet.uploads.remove(b.id)
  await fleet.dispatch.dispatchBatch(batch.id, batch.confirmToken)
  await fleet.dispatch.idle()
  assert.equal(fleet.registry.get(id).execution, 'failed')
  assert.equal(bridge.sends.length, 0)
})

test('late upload-only echo reconciles an ambiguous send without a second chat.send', async (t) => {
  const { fleet, bridge, account } = await setup(t)
  const id = await account('late')
  const file = await fleet.uploads.saveBuffer('file.mp4', undefined, Buffer.from('data'))
  const batch = await fleet.dispatch.previewBatch({
    instruction: 'read',
    attachmentIds: [file.id],
    accountIds: [id],
  })
  bridge.failSend = true
  await fleet.dispatch.dispatchBatch(batch.id, batch.confirmToken)
  await fleet.dispatch.idle()
  assert.equal(fleet.registry.get(id).execution, 'delivery_uncertain')
  await fleet.reconcile(id)
  assert.equal(fleet.registry.get(id).execution, 'running')
  assert.equal(bridge.sends.length, 1)
})

test('Python chat.stream uses native inline items, staged relative file refs and single-shot sending', () => {
  const python = detectPythonRuntime().executable
  assert.ok(python, 'Python is required to verify the bridge protocol')
  const script = String.raw`
import base64, io, re, tempfile
from pathlib import Path
import muse_bridge as bridge

class Gateway:
    def __init__(self):
        self.calls = []
        self.size = 0
        self.opens = []

    def call_json(self, method, *, body, timeout):
        self.calls.append((method, body, timeout))
        for key in ("path", "source", "destination"):
            if key in body:
                assert body[key].startswith("workspace/user/files/")
        if method == "fs.stat":
            return {"kind": "file", "size": str(self.size)}

    def _open(self, method, *, body):
        self.opens.append((method, body))
        raise TimeoutError()

    def close(self):
        pass

with tempfile.TemporaryDirectory() as directory:
    def make(name, mime, data):
        path = Path(directory) / name
        path.write_bytes(data)
        return {"filename": name, "mimeType": mime, "localPath": str(path)}

    gw = Gateway()
    image = make("a.jpg", "image/jpeg", b"img")
    pdf = make("doc.pdf", "application/pdf", b"pdf")
    video = make("测试.mp4", "video/mp4", b"v" * (8 * 1024 * 1024))
    gw.size = 8 * 1024 * 1024
    items = bridge._build_chat_items(gw, " caption ", [image, pdf, video])
    path = items[2]["path"]
    assert re.fullmatch(r"workspace/user/files/file_[0-9]+_[a-f0-9]{4}\.mp4", path)
    assert items == [
        {"type": "image", "mime_type": "image/jpeg", "filename": "a.jpg", "data_base64": "aW1n"},
        {"type": "file", "mime_type": "application/pdf", "filename": "doc.pdf", "data_base64": "cGRm"},
        {"type": "file_ref", "mime_type": "video/mp4", "filename": "测试.mp4", "path": path},
        {"type": "text", "text": " caption "},
    ]
    assert len(gw.calls) == 18
    stage = gw.calls[0][1]["path"]
    assert re.fullmatch(r"workspace/user/files/\.upload-[a-f0-9-]{36}\.part", stage)
    for i, (method, body, timeout) in enumerate(gw.calls[:16]):
        assert method == "fs.write" and timeout == 30
        assert body == {"path": stage, "data_base64": base64.b64encode(b"v" * 524288).decode(),
                        "overwrite": i == 0, "append": i > 0, "create_parent": i == 0}
    assert gw.calls[16] == ("fs.stat", {"path": stage}, 15)
    assert gw.calls[17] == ("fs.rename", {"source": stage, "destination": path,
                                         "overwrite": True, "create_parent": True}, 20)

    # Exactly 12 MiB fits. A further small attachment goes directly to its final VM path.
    gw.calls.clear()
    small = make("small.mp4", "video/mp4", b"s" * (6 * 1024 * 1024))
    budget = bridge._build_chat_items(gw, "  ", [small, small, image])
    assert [item["type"] for item in budget] == ["file", "file", "file_ref"]
    assert gw.calls == [("fs.write", {"path": budget[2]["path"], "data_base64": "aW1n",
                                     "overwrite": True, "append": False, "create_parent": True}, 30)]

    gw.calls.clear()
    try:
        bridge._upload_file(gw, io.BytesIO(b"x" * 524289), 524289, path)
        raise AssertionError("bad staged size accepted")
    except IOError:
        pass
    assert [call[0] for call in gw.calls] == ["fs.write", "fs.write", "fs.stat", "fs.delete"]
    assert gw.calls[-1] == ("fs.delete", {"path": gw.calls[0][1]["path"], "recursive": False}, 10)
    assert gw.calls[1][1]["data_base64"] == "eA=="

    bridge._open_gateway = lambda cookies: gw
    try:
        bridge._handle_rpc("chat.send", {"accountId": "test", "cookies": "test", "usePool": False,
                                         "nodeId": "n", "attachments": [image], "text": ""})
        raise AssertionError("expected timeout")
    except TimeoutError:
        pass
    assert gw.opens == [("chat.stream", {"items": items[:1], "node_id": "n", "capabilities": {}})]
    assert bridge._build_chat_items(gw, "plain") == [{"type": "text", "text": "plain"}]
    assert bridge._normalize_history_event({"event_name": "message.user",
        "payload": {"uploads": [{"filename": "a.jpg"}]}})["hasUploads"]
`
  const result = spawnSync(python, ['-B', '-X', 'utf8', '-'], {
    cwd: fileURLToPath(new URL('../python/', import.meta.url)),
    input: script,
    encoding: 'utf8',
    timeout: 30_000,
  })
  assert.equal(result.status, 0, result.error?.message ?? result.stderr)
})
