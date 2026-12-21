import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { ProtocolChatBootstrap, SSEEvent } from '@muse/shared'
import { createApp } from '../src/routes/app.js'
import { MemoryVault } from '../src/vault/index.js'
import { detectPythonRuntime, type BridgeTransport } from '../src/drivers/muse/bridge.js'

class Bridge implements BridgeTransport {
  calls: { method: string; params: Record<string, unknown> }[] = []
  maxSeq = 6
  omitDefaultId = false
  pause?: Promise<void>
  count(method: string) {
    return this.calls.filter((c) => c.method === method).length
  }

  async call<T>(_: string, method: string, params: Record<string, unknown>): Promise<T> {
    this.calls.push({ method, params })
    await this.pause
    switch (method) {
      case 'account.verify':
        return { ok: true, vmId: 'test-vm' } as T
      case 'session.start':
        return { sessionId: 'side' } as T
      case 'sessions.list':
        return {
          sessions: ['main', 'side'].map((sessionId) => ({
            sessionId,
            title: sessionId,
            isPrimary: sessionId === 'main',
            updatedAtMs: 1,
          })),
        } as T
      case 'chat.send':
        this.maxSeq++
        return { sent: true } as T
      case 'chat.history': {
        const end = Math.min(this.maxSeq, Number(params.beforeSeq ?? Infinity) - 1)
        const events = Array.from({ length: end }, (_, i) => ({
          seq: i + 1,
          eventName: i === 0 ? 'message.user' : 'message.assistant',
          role: i === 0 ? 'user' : 'assistant',
          text: i === 0 ? 'task' : `reply-${i + 1}`,
          messageId: String(i + 1),
          status: null,
          replyToMessageId: null,
          isCommentary: false,
          isProactivePush: false,
          isFinalReply: i > 0,
          files: [],
        })).slice(-Number(params.limit))
        return {
          sessionId: params.sessionId ?? (this.omitDefaultId ? '' : 'main'),
          events,
          maxSeq: end,
        } as T
      }
      case 'media.fetch':
        return { mime: 'image/png', base64: Buffer.from(String(params.path)).toString('base64') } as T
      default:
        throw new Error(method)
    }
  }
  async closeAccount() {}
  async closeAll() {}
}

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'muse-chat-'))
  const bridge = new Bridge()
  const options = {
    dir,
    vault: new MemoryVault(),
    background: false,
    seed: false,
    jitter: 0,
    bridge,
    mediaCacheBytes: 8,
  }
  let server = await createApp(options)
  t.after(async () => {
    await server.app.close()
    await rm(dir, { recursive: true, force: true })
  })
  const { fleet } = server
  const { accountId: id } = await fleet.create({ driver: 'protocol', name: 'test', tags: [] })
  await fleet.importMuseCookie(id, { cookie: 'test_session_token' })
  bridge.calls.length = 0
  const get = async (path: string) => {
    const res = await server.app.inject({
      method: 'GET',
      url: `/api/accounts/${id}/protocol/${path}`,
      headers: { host: 'localhost' },
    })
    assert.equal(res.statusCode, 200, res.body)
    assert.match(String(res.headers['server-timing']), /total;dur=\d+/)
    return res
  }
  const restart = async () => {
    await server.app.close()
    server = await createApp(options)
    return server.fleet
  }
  return { fleet, bridge, id, get, dir, restart }
}

test('Phase F bootstrap overlaps cold reads, serves SQLite immediately and refreshes stale history via SSE', async (t) => {
  const { fleet, bridge, id, get } = await setup(t)
  let resume!: () => void
  bridge.pause = new Promise<void>((resolve) => {
    resume = resolve
  })
  const cold = get('chat/bootstrap')
  for (let i = 0; i < 100 && bridge.calls.length < 2; i++) await delay(10)
  const started = bridge.calls.map((c) => c.method).sort()
  resume()
  assert.deepEqual(started, ['chat.history', 'sessions.list'])
  const initial = ProtocolChatBootstrap.parse((await cold).json())
  assert.equal(initial.cached, false)
  assert.equal(initial.sessionId, 'main')
  const start = performance.now()
  const warm = await get('chat/bootstrap')
  const elapsed = performance.now() - start
  t.diagnostic(`warm bootstrap via Fastify inject: ${elapsed.toFixed(2)}ms`)
  assert.ok(elapsed < 100)
  assert.equal(warm.json().cached, true)
  assert.match(String(warm.headers['server-timing']), /cache;desc="hit"/)
  assert.equal(bridge.calls.length, 2)

  const notified = new Promise<void>((resolve) =>
    fleet.hub.subscribe((event) => {
      if (event.type === 'protocol_chat' && event.maxSeq === 7) {
        SSEEvent.parse(event)
        assert.equal(event.accountId, id)
        assert.equal(event.sessionId, 'main')
        resolve()
      }
    }),
  )
  bridge.maxSeq++
  fleet.db.run('UPDATE protocol_chat_cache SET updatedAt=?', new Date(Date.now() - 2500).toISOString())
  bridge.pause = new Promise<void>((resolve) => {
    resume = resolve
  })
  const stale = (await get('chat/bootstrap')).json()
  assert.equal(stale.stale, true)
  assert.equal(stale.maxSeq, 6)
  resume()
  await Promise.race([
    notified,
    delay(2000, null, { ref: false }).then(() => assert.fail('missing chat event')),
  ])
  const fresh = (await get('chat/bootstrap')).json()
  assert.equal(fresh.maxSeq, 7)
  assert.equal(fresh.stale, false)
  assert.equal(bridge.count('chat.history'), 2)
})

test('Phase F binds an unlabelled default history without a second RPC and isolates a changed account', async (t) => {
  const { get, bridge, id, fleet } = await setup(t)
  bridge.omitDefaultId = true
  assert.equal((await get('chat/bootstrap')).json().sessionId, 'main')
  assert.equal((await get('chat/bootstrap')).json().cached, true)
  assert.equal(bridge.count('chat.history'), 1)
  await fleet.importMuseCookie(id, { cookie: 'another_session_token' })
  assert.equal((await get('chat/bootstrap')).json().cached, false)
  assert.equal(bridge.count('chat.history'), 2)
})

test('Phase F single-flight shares five identical requests and releases settled entries', async (t) => {
  const { bridge, fleet, id } = await setup(t)
  await Promise.all(
    Array.from({ length: 5 }, () =>
      Promise.all([fleet.protocol.listSessions(id), fleet.protocol.getChatHistory(id, 'main', 20)]),
    ),
  )
  assert.equal(bridge.count('sessions.list'), 1)
  assert.equal(bridge.count('chat.history'), 1)
  await fleet.protocol.getChatHistory(id, 'main', 20)
  assert.equal(bridge.count('chat.history'), 2)
})

test('Phase F reconcile populates active chat and sessions without further bootstrap calls', async (t) => {
  const { bridge, fleet, id, get } = await setup(t)
  bridge.maxSeq = 0
  const batch = await fleet.dispatch.previewBatch({ accountIds: [id], instruction: 'task' })
  await fleet.dispatch.dispatchBatch(batch.id, batch.confirmToken)
  await fleet.dispatch.idle()
  bridge.maxSeq = 2
  const result = await fleet.protocol.reconcile(id)
  assert.equal(result.cursor.position, 2)
  const count = bridge.calls.length
  const chat = (await get('chat/bootstrap')).json()
  assert.equal(chat.activeSessionId, 'side')
  assert.equal(chat.sessionId, 'side')
  assert.equal(chat.cached, true)
  assert.equal(chat.events.at(-1).text, 'reply-2')
  assert.equal(count, bridge.calls.length)
  assert.equal(bridge.count('chat.send'), 1)
  assert.ok(bridge.calls.every((c) => c.params.vmId === 'test-vm'))
})

test('Phase F pagination preserves the newest page and SWR serves adjacent pages across restart', async (t) => {
  const { bridge, get, restart } = await setup(t)
  await get('chat/bootstrap?limit=2')
  const older = (await get('chat?sessionId=main&limit=2&beforeSeq=5')).json()
  assert.equal(older.oldestSeq, 3)
  assert.equal(older.hasMore, true)
  assert.equal(bridge.calls.at(-1)?.params.beforeSeq, 5)
  assert.ok(bridge.calls.every((c) => c.params.vmId === 'test-vm'))
  await restart()
  const count = bridge.calls.length
  assert.equal((await get('sessions?mode=swr')).json().cached, true)
  assert.equal((await get('chat?limit=2&mode=swr&beforeSeq=5')).json().oldestSeq, 3)
  assert.equal((await get('chat/bootstrap?limit=2')).json().maxSeq, 6)
  assert.equal(bridge.calls.length, count)
  assert.equal((await get('sessions')).json().cached, false)
  assert.equal((await get('chat?limit=2&beforeSeq=3')).json().hasMore, false)
})

test('Phase F media disk LRU survives restart, honors hot hits and removes account data', async (t) => {
  const { dir, id, get, restart, bridge } = await setup(t)
  const path = join(dir, 'media-cache')
  const hash = (name: string) =>
    createHash('sha256')
      .update(id + ':' + name)
      .digest('hex')
  const first = await get('media?path=aaaa')
  assert.equal(first.headers['cache-control'], 'private, max-age=3600')
  assert.equal(first.body, 'aaaa')
  await get('media?path=bbbb')
  await delay(10)
  await get('media?path=aaaa')
  await delay(10)
  await get('media?path=cccc')
  assert.equal(bridge.count('media.fetch'), 3)
  assert.ok(!(await readdir(path)).includes(hash('bbbb')))
  assert.ok((await readdir(path)).includes(hash('aaaa') + '.json'))
  const fleet = await restart()
  const disk = await get('media?path=aaaa')
  assert.equal(disk.body, 'aaaa')
  assert.match(String(disk.headers['server-timing']), /cache;desc="hit"/)
  assert.equal(bridge.count('media.fetch'), 3)
  await get('chat/bootstrap')
  await fleet.removeAccount(id)
  assert.deepEqual(await readdir(path), [])
  for (const table of ['protocol_sessions_cache', 'protocol_chat_cache'])
    assert.equal(fleet.db.one(`SELECT 1 FROM ${table} WHERE accountId=?`, id), undefined)
})

test('Phase F Python gateway demux, disconnect, idle lifetime, credential fallback and single-shot', () => {
  const python = detectPythonRuntime().executable
  assert.ok(python)
  const result = spawnSync(python, ['-B', '-X', 'utf8', 'test_phase_f.py'], {
    cwd: fileURLToPath(new URL('../python/', import.meta.url)),
    encoding: 'utf8',
    timeout: 20000,
  })
  assert.equal(result.status, 0, result.error?.message ?? result.stderr)
})
