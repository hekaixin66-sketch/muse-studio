import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import {
  ConnectorAccountInfo,
  ConnectorBatchTokensResponse,
  ConnectorHeartbeatResponse,
  type Account,
  type BatchPreview,
  type ConnectorTokenResponse,
  type TaskResult,
  type UploadedAttachment,
} from '@muse/shared'
import { createApp } from '../src/routes/app.js'
import { MemoryVault } from '../src/vault/index.js'
import { MockDriver } from '../src/drivers/mock.js'
import type { Options } from '../src/core/fleet.js'

const H = { host: '127.0.0.1:4317', 'content-type': 'application/json' }

async function setup(t: TestContext, options: Partial<Options> = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'muse-phase-e-'))
  const { app, fleet } = await createApp({
    dir,
    vault: new MemoryVault(),
    mock: new MockDriver(dir, 20),
    background: false,
    seed: false,
    jitter: 0,
    ...options,
  })
  t.after(async () => {
    await app.close()
    await rm(dir, { recursive: true, force: true })
  })
  return { app, fleet, dir }
}

async function createConnectorAccount(
  app: Awaited<ReturnType<typeof createApp>>['app'],
  name = 'Connector A',
  handshake = true,
) {
  const accRes = await app.inject({
    method: 'POST',
    url: '/api/accounts',
    headers: H,
    payload: { name, driver: 'connector', tags: [] },
  })
  assert.equal(accRes.statusCode, 200, accRes.body)
  const account = accRes.json<Account>()
  const tokRes = await app.inject({
    method: 'POST',
    url: `/api/accounts/${account.accountId}/connector-token`,
    headers: H,
    payload: {},
  })
  assert.equal(tokRes.statusCode, 200, tokRes.body)
  const tok = tokRes.json<ConnectorTokenResponse>()
  const auth = { host: H.host, authorization: `Bearer ${tok.token}` }
  if (handshake) {
    const hs = await app.inject({ method: 'POST', url: tok.pullUrl, headers: auth })
    assert.equal(hs.statusCode, 200, hs.body)
  }
  return { account, tok, auth }
}

async function dispatchTask(
  app: Awaited<ReturnType<typeof createApp>>['app'],
  fleet: Awaited<ReturnType<typeof createApp>>['fleet'],
  accountId: string,
  instruction: string,
  attachmentIds?: string[],
) {
  const prevRes = await app.inject({
    method: 'POST',
    url: '/api/batches/preview',
    headers: H,
    payload: {
      instruction,
      accountIds: [accountId],
      ...(attachmentIds?.length ? { attachmentIds } : {}),
    },
  })
  assert.equal(prevRes.statusCode, 200, prevRes.body)
  const prev = prevRes.json<BatchPreview>()
  const dispRes = await app.inject({
    method: 'POST',
    url: '/api/batches/dispatch',
    headers: H,
    payload: { batchId: prev.id, confirmed: true, confirmToken: prev.confirmToken },
  })
  assert.equal(dispRes.statusCode, 200, dispRes.body)
  await fleet.dispatch.idle()
  const taskId = fleet.registry.get(accountId).taskId
  assert.ok(taskId)
  return taskId!
}

async function uploadBinary(
  app: Awaited<ReturnType<typeof createApp>>['app'],
  bytes: Buffer,
  filename: string,
  mime = 'application/octet-stream',
) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/uploads',
    headers: {
      host: H.host,
      'content-type': 'application/octet-stream',
      'x-filename': encodeURIComponent(filename),
      'x-mime-type': mime,
    },
    payload: bytes,
  })
  assert.equal(res.statusCode, 200, res.body)
  return res.json<UploadedAttachment>()
}

async function openEvents(url: string) {
  const controller = new AbortController()
  const res = await fetch(url + '/api/events', { signal: controller.signal })
  assert.match(res.headers.get('content-type')!, /text\/event-stream/)
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  async function next(timeoutMs = 4000) {
    const deadline = Date.now() + timeoutMs
    while (true) {
      const idx = buffer.indexOf('\n\n')
      if (idx >= 0) {
        const raw = buffer.slice(0, idx)
        buffer = buffer.slice(idx + 2)
        const line = raw.split('\n').find((l) => l.startsWith('data:')) ?? raw
        return JSON.parse(line.replace(/^data:\s?/, ''))
      }
      const left = Math.max(1, deadline - Date.now())
      if (Date.now() >= deadline) throw new Error('SSE read timeout')
      const chunk = await new Promise<
        ReadableStreamReadResult<string> | { timedOut: true }
      >((resolve) => {
        let settled = false
        const timer = setTimeout(() => {
          if (settled) return
          settled = true
          resolve({ timedOut: true })
        }, left)
        reader.read().then((result) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve(result)
        })
      })
      if ('timedOut' in chunk) throw new Error('SSE read timeout')
      if (chunk.done) throw new Error('SSE closed')
      buffer += chunk.value
    }
  }
  return {
    next,
    close: async () => {
      await reader.cancel().catch(() => {})
      controller.abort()
    },
  }
}

test('Phase E: long-poll pull-task wakes immediately when a task is dispatched', async (t) => {
  const { app, fleet } = await setup(t)
  const { tok, auth } = await createConnectorAccount(app)
  const started = Date.now()
  const pullPromise = app.inject({
    method: 'POST',
    url: `${tok.pullUrl}?waitSec=10`,
    headers: auth,
  })
  await wait(150)
  const taskId = await dispatchTask(app, fleet, tok.accountId, '长轮询即时唤醒任务')
  const res = await pullPromise
  const elapsed = Date.now() - started
  assert.equal(res.statusCode, 200, res.body)
  const body = res.json<{ task: { taskId: string; instruction: string; leaseId: string } | null }>()
  assert.ok(body.task)
  assert.equal(body.task!.taskId, taskId)
  assert.equal(body.task!.instruction, '长轮询即时唤醒任务')
  assert.ok(body.task!.leaseId.length > 0)
  assert.ok(elapsed < 1500, `long-poll wake took ${elapsed}ms`)
})

test('Phase E: heartbeat renews lease, records worker metadata, streams delta, reports cancel', async (t) => {
  const { app, fleet } = await setup(t)
  const { account, tok, auth } = await createConnectorAccount(app, 'Connector HB', false)
  const heartbeat = (payload: object) =>
    app.inject({
      method: 'POST',
      url: `/api/connector/${account.accountId}/heartbeat`,
      headers: { host: H.host, authorization: auth.authorization, 'content-type': 'application/json' },
      payload,
    })
  const info = () =>
    app.inject({
      method: 'GET',
      url: `/api/accounts/${account.accountId}/connector/info`,
      headers: { host: H.host },
    })

  const workerMeta = { hostname: 'worker-host', platform: 'win32', version: 'v22.17.0', pid: 4321 }
  const initial = await heartbeat({ worker: workerMeta })
  assert.equal(initial.statusCode, 200, initial.body)
  const initialBody = ConnectorHeartbeatResponse.parse(initial.json())
  assert.equal(initialBody.ok, true)
  assert.equal(initialBody.accountId, account.accountId)
  assert.equal(initialBody.cancelRequested, false)
  assert.equal(fleet.registry.get(account.accountId).connection, 'online')

  const initialInfo = ConnectorAccountInfo.parse((await info()).json())
  assert.equal(initialInfo.accountId, account.accountId)
  const afterHeartbeat = await info()
  const workerInfo = ConnectorAccountInfo.parse(afterHeartbeat.json())
  assert.equal(workerInfo.hasToken, true)
  assert.equal(workerInfo.worker?.hostname, 'worker-host')
  assert.equal(workerInfo.worker?.platform, 'win32')
  assert.equal(workerInfo.worker?.version, 'v22.17.0')
  assert.equal(workerInfo.worker?.pid, 4321)
  assert.equal(workerInfo.worker?.online, true)
  assert.equal(workerInfo.queue.available, 0)

  const taskId = await dispatchTask(app, fleet, account.accountId, '心跳流式输出任务')
  const pulledRes = await app.inject({ method: 'POST', url: tok.pullUrl, headers: auth })
  assert.equal(pulledRes.statusCode, 200, pulledRes.body)
  const pulled = pulledRes.json<{ task: { taskId: string; leaseId: string; leaseExpiresAt: string } | null }>()
  assert.ok(pulled.task)
  assert.equal(pulled.task!.taskId, taskId)

  const url = await app.listen({ host: '127.0.0.1', port: 0 })
  const sse = await openEvents(url)
  try {
    const snapshot = await sse.next()
    assert.equal(snapshot.type, 'snapshot')
    await wait(30)
    const renewed = await heartbeat({
      taskId,
      leaseId: pulled.task!.leaseId,
      step: '处理中',
      delta: '实时增量输出',
      worker: workerMeta,
    })
    assert.equal(renewed.statusCode, 200, renewed.body)
    const renewedBody = ConnectorHeartbeatResponse.parse(renewed.json())
    assert.equal(renewedBody.cancelRequested, false)
    assert.equal(renewedBody.taskId, taskId)
    assert.ok(renewedBody.leaseExpiresAt)
    assert.ok(Date.parse(renewedBody.leaseExpiresAt!) > Date.parse(pulled.task!.leaseExpiresAt))

    let streamed = false
    for (let i = 0; i < 30; i++) {
      const ev = await sse.next(2000)
      if (
        ev.type === 'stream' &&
        ev.accountId === account.accountId &&
        ev.taskId === taskId &&
        String(ev.text).includes('实时增量输出')
      ) {
        streamed = true
        break
      }
    }
    assert.equal(streamed, true, 'expected SSE stream delta event')
  } finally {
    await sse.close()
  }

  const leaseInfo = ConnectorAccountInfo.parse((await info()).json())
  assert.equal(leaseInfo.queue.leased, 1)
  assert.equal(leaseInfo.activeLease?.taskId, taskId)
  assert.equal(leaseInfo.activeLease?.leaseId, pulled.task!.leaseId)
  assert.equal(leaseInfo.activeLease?.attempts, 1)
  assert.equal(leaseInfo.activeLease?.instruction, '心跳流式输出任务')
  assert.equal(leaseInfo.activeLease?.cancelRequested, false)

  // Heartbeat with a mismatched leaseId is rejected with 409
  const wrongLease = await heartbeat({ taskId, leaseId: 'not-the-lease' })
  assert.equal(wrongLease.statusCode, 409)

  // Cancel defaults to the current active lease task
  const cancelRes = await app.inject({
    method: 'POST',
    url: `/api/accounts/${account.accountId}/connector/cancel`,
    headers: H,
    payload: {},
  })
  assert.equal(cancelRes.statusCode, 200, cancelRes.body)
  assert.deepEqual(cancelRes.json(), {
    ok: true,
    accountId: account.accountId,
    taskId,
    cancelRequested: true,
  })
  const cancelledBeat = await heartbeat({ taskId, leaseId: pulled.task!.leaseId })
  assert.equal(cancelledBeat.statusCode, 200, cancelledBeat.body)
  assert.equal(cancelledBeat.json<ConnectorHeartbeatResponse>().cancelRequested, true)
  const afterCancelInfo = ConnectorAccountInfo.parse((await info()).json())
  assert.equal(afterCancelInfo.activeLease?.cancelRequested, true)

  const reportRes = await app.inject({
    method: 'POST',
    url: tok.reportUrl,
    headers: auth,
    payload: {
      taskId,
      leaseId: pulled.task!.leaseId,
      status: 'completed',
      step: '完成',
      result: 'ok',
    },
  })
  assert.equal(reportRes.statusCode, 200, reportRes.body)
  const extras = fleet.db.one<{ cancelRequested: number }>(
    'SELECT cancelRequested FROM connector_task_extras WHERE taskId=?',
    taskId,
  )
  assert.equal(extras?.cancelRequested, 0)
  const doneInfo = ConnectorAccountInfo.parse((await info()).json())
  assert.equal(doneInfo.queue.completed, 1)
  assert.equal(doneInfo.activeLease, undefined)
})

test('Phase E: strict lease validation returns 409 and persists report artifacts', async (t) => {
  const { app, fleet } = await setup(t)
  const { account, tok, auth } = await createConnectorAccount(app, 'Connector Lease')
  const taskId = await dispatchTask(app, fleet, account.accountId, '租约校验任务')

  const pull1 = await app.inject({ method: 'POST', url: tok.pullUrl, headers: auth })
  assert.equal(pull1.statusCode, 200, pull1.body)
  const lease1 = pull1.json<{ task: { taskId: string; leaseId: string } }>().task
  assert.equal(lease1.taskId, taskId)

  const wrongLease = await app.inject({
    method: 'POST',
    url: tok.reportUrl,
    headers: auth,
    payload: { taskId, leaseId: 'bogus-lease', status: 'running', step: '越权' },
  })
  assert.equal(wrongLease.statusCode, 409, wrongLease.body)

  // Force the first lease to expire without acknowledging it, then let another pull reclaim it.
  fleet.db.run(
    "UPDATE connector_outbox SET leaseExpiresAt='2000-01-01T00:00:00.000Z' WHERE taskId=?",
    taskId,
  )
  const pull2 = await app.inject({ method: 'POST', url: tok.pullUrl, headers: auth })
  assert.equal(pull2.statusCode, 200, pull2.body)
  const lease2 = pull2.json<{ task: { taskId: string; leaseId: string; attempts: number } }>().task
  assert.equal(lease2.taskId, taskId)
  assert.equal(lease2.attempts, 2)
  assert.notEqual(lease2.leaseId, lease1.leaseId)

  // Reporting with the expired/superseded lease is rejected
  const staleReport = await app.inject({
    method: 'POST',
    url: tok.reportUrl,
    headers: auth,
    payload: { taskId, leaseId: lease1.leaseId, status: 'completed', step: '过期租约' },
  })
  assert.equal(staleReport.statusCode, 409, staleReport.body)

  const artifacts = [
    { label: 'report.md', kind: 'text' as const, value: '# 摘要' },
    { label: 'result.json', kind: 'file' as const, value: 'C:/tmp/result.json' },
    { label: 'source', kind: 'url' as const, value: 'https://muse.ai/task/1' },
  ]
  const okReport = await app.inject({
    method: 'POST',
    url: tok.reportUrl,
    headers: auth,
    payload: {
      taskId,
      leaseId: lease2.leaseId,
      status: 'completed',
      step: '产物入库完成',
      result: '完成',
      artifacts,
    },
  })
  assert.equal(okReport.statusCode, 200, okReport.body)

  const stored = fleet.db.all<{ id: string; taskId: string; name: string; path: string; checksum: string }>(
    'SELECT * FROM artifacts WHERE taskId=? ORDER BY rowid ASC',
    taskId,
  )
  assert.equal(stored.length, 3)
  for (let i = 0; i < artifacts.length; i++) {
    assert.equal(stored[i].name, artifacts[i].label)
    assert.equal(stored[i].path, artifacts[i].value)
    assert.equal(
      stored[i].checksum,
      createHash('sha256').update(artifacts[i].value).digest('hex'),
    )
  }
  const taskRes = await app.inject({
    method: 'GET',
    url: `/api/tasks/${taskId}`,
    headers: { host: H.host },
  })
  assert.equal(taskRes.statusCode, 200, taskRes.body)
  const task = taskRes.json<TaskResult>()
  assert.equal(task.execution, 'completed')
  assert.deepEqual(
    task.artifacts.map((a) => a.name),
    artifacts.map((a) => a.label),
  )
})

test('Phase E: attachments pass through to connectors and reject cross-account downloads', async (t) => {
  const { app, fleet } = await setup(t)
  const a = await createConnectorAccount(app, 'Connector A')
  const b = await createConnectorAccount(app, 'Connector B')
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x10, 0x20])
  const uploaded = await uploadBinary(app, bytes, '截图 1.png', 'image/png')

  const taskId = await dispatchTask(app, fleet, a.account.accountId, '处理多模态附件', [uploaded.id])
  const pullRes = await app.inject({ method: 'POST', url: a.tok.pullUrl, headers: a.auth })
  assert.equal(pullRes.statusCode, 200, pullRes.body)
  const task = pullRes.json<{
    task: {
      taskId: string
      attachments?: Array<{
        id: string
        filename: string
        mimeType: string
        size: number
        downloadPath: string
      }>
    }
  }>().task
  assert.equal(task.taskId, taskId)
  assert.equal(task.attachments?.length, 1)
  const attachment = task.attachments![0]
  assert.equal(attachment.id, uploaded.id)
  assert.equal(attachment.filename, uploaded.filename)
  assert.equal(attachment.mimeType, 'image/png')
  assert.equal(attachment.size, bytes.length)
  assert.equal(
    attachment.downloadPath,
    `/api/connector/${a.account.accountId}/attachments/${uploaded.id}`,
  )

  const download = await app.inject({
    method: 'GET',
    url: attachment.downloadPath,
    headers: { host: H.host, authorization: a.auth.authorization },
  })
  assert.equal(download.statusCode, 200, download.body)
  assert.deepEqual(download.rawPayload, bytes)
  assert.equal(download.headers['x-content-type-options'], 'nosniff')
  assert.equal(download.headers['content-security-policy'], "sandbox; default-src 'none'")
  assert.match(String(download.headers['content-disposition']), /^attachment;\s*filename\*=UTF-8''/)
  assert.equal(download.headers['content-type'], 'image/png')

  // No/bad token -> 401
  const unauthorized = await app.inject({
    method: 'GET',
    url: attachment.downloadPath,
    headers: { host: H.host },
  })
  assert.equal(unauthorized.statusCode, 401)

  // Connector B using its own token against its own path cannot fetch A's upload -> 403
  const crossAccount = await app.inject({
    method: 'GET',
    url: `/api/connector/${b.account.accountId}/attachments/${uploaded.id}`,
    headers: { host: H.host, authorization: b.auth.authorization },
  })
  assert.equal(crossAccount.statusCode, 403, crossAccount.body)
})

test('Phase E: revoke token returns 401 and batch token issuance honors rotateExisting', async (t) => {
  const { app, fleet } = await setup(t)
  const { account, tok, auth } = await createConnectorAccount(app, 'Connector Revoke')

  const revoke = await app.inject({
    method: 'DELETE',
    url: `/api/accounts/${account.accountId}/connector-token`,
    headers: { host: H.host },
  })
  assert.equal(revoke.statusCode, 200, revoke.body)
  assert.deepEqual(revoke.json(), { ok: true, accountId: account.accountId })
  const infoAfterRevoke = ConnectorAccountInfo.parse(
    (
      await app.inject({
        method: 'GET',
        url: `/api/accounts/${account.accountId}/connector/info`,
        headers: { host: H.host },
      })
    ).json(),
  )
  assert.equal(infoAfterRevoke.hasToken, false)
  const afterRevoke = await app.inject({ method: 'POST', url: tok.pullUrl, headers: auth })
  assert.equal(afterRevoke.statusCode, 401, afterRevoke.body)
  assert.equal(fleet.registry.get(account.accountId).connection, 'auth_required')

  // Batch issuance/rotation across connector accounts (non-connector/unknown ids are skipped)
  const c1 = await app.inject({
    method: 'POST',
    url: '/api/accounts',
    headers: H,
    payload: { name: 'Batch One', driver: 'connector', tags: [] },
  })
  const c2 = await app.inject({
    method: 'POST',
    url: '/api/accounts',
    headers: H,
    payload: { name: 'Batch Two', driver: 'connector', tags: [] },
  })
  const mock = await app.inject({
    method: 'POST',
    url: '/api/accounts',
    headers: H,
    payload: { name: 'Mock One', driver: 'mock', tags: [] },
  })
  const c1Id = c1.json<Account>().accountId
  const c2Id = c2.json<Account>().accountId
  const mockId = mock.json<Account>().accountId

  const first = await app.inject({
    method: 'POST',
    url: '/api/connector/batch-tokens',
    headers: H,
    payload: { accountIds: [c1Id, c2Id, mockId, 'missing-account'] },
  })
  assert.equal(first.statusCode, 200, first.body)
  const firstBatch = ConnectorBatchTokensResponse.parse(first.json())
  assert.equal(firstBatch.issued.length, 2)
  assert.deepEqual(
    firstBatch.issued.map((i) => i.accountId).sort(),
    [c1Id, c2Id].sort(),
  )
  assert.equal(firstBatch.issued.find((i) => i.accountId === c1Id)?.name, 'Batch One')
  assert.ok(firstBatch.issued.every((i) => i.token.startsWith('mc_')))
  assert.deepEqual(firstBatch.skipped.sort(), [mockId, 'missing-account'].sort())
  const c1Token = firstBatch.issued.find((i) => i.accountId === c1Id)!.token

  const second = await app.inject({
    method: 'POST',
    url: '/api/connector/batch-tokens',
    headers: H,
    payload: { accountIds: [c1Id, c2Id] },
  })
  assert.equal(second.statusCode, 200, second.body)
  const secondBatch = ConnectorBatchTokensResponse.parse(second.json())
  assert.equal(secondBatch.issued.length, 0)
  assert.deepEqual(secondBatch.skipped.sort(), [c1Id, c2Id].sort())

  const rotated = await app.inject({
    method: 'POST',
    url: '/api/connector/batch-tokens',
    headers: H,
    payload: { accountIds: [c1Id], rotateExisting: true },
  })
  assert.equal(rotated.statusCode, 200, rotated.body)
  const rotatedBatch = ConnectorBatchTokensResponse.parse(rotated.json())
  assert.equal(rotatedBatch.issued.length, 1)
  assert.notEqual(rotatedBatch.issued[0].token, c1Token)

  const oldTokenPull = await app.inject({
    method: 'POST',
    url: `/api/connector/${c1Id}/pull-task`,
    headers: { host: H.host, authorization: `Bearer ${c1Token}` },
  })
  assert.equal(oldTokenPull.statusCode, 401, oldTokenPull.body)
  const newTokenPull = await app.inject({
    method: 'POST',
    url: `/api/connector/${c1Id}/pull-task`,
    headers: { host: H.host, authorization: `Bearer ${rotatedBatch.issued[0].token}` },
  })
  assert.equal(newTokenPull.statusCode, 200, newTokenPull.body)
})

function spawnWorker(args: string[], cwd: string, timeoutMs = 20000) {
  const child = spawn(process.execPath, args, {
    cwd,
    env: { ...process.env },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let stdout = ''
  let stderr = ''
  child.stdout?.on('data', (chunk) => {
    stdout += chunk.toString('utf8')
  })
  child.stderr?.on('data', (chunk) => {
    stderr += chunk.toString('utf8')
  })
  const done = new Promise<{
    code: number | null
    signal: NodeJS.Signals | null
    stdout: string
    stderr: string
  }>((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {}
      reject(new Error(`connector-worker timed out. stderr=${stderr}`))
    }, timeoutMs)
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal, stdout, stderr })
    })
  })
  return { child, done }
}

test('Phase E: real connector-worker subprocess completes an attachment task end-to-end', async (t) => {
  const { app, fleet, dir } = await setup(t)
  const url = await app.listen({ host: '127.0.0.1', port: 0 })
  const { account, tok } = await createConnectorAccount(app, 'Connector E2E')
  const bytes = Buffer.from('attachment-e2e-bytes-\u4e2d\u6587', 'utf8')
  const uploaded = await uploadBinary(app, bytes, '数据.bin', 'application/octet-stream')
  const taskId = await dispatchTask(app, fleet, account.accountId, 'E2E 回显任务', [uploaded.id])

  const downloadDir = await mkdtemp(join(tmpdir(), 'muse-worker-dl-'))
  t.after(() => rm(downloadDir, { recursive: true, force: true }))
  const scriptPath = fileURLToPath(
    new URL('../../../scripts/connector-worker.mjs', import.meta.url),
  )
  const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))
  const childResult = await new Promise<{
    code: number | null
    signal: NodeJS.Signals | null
    stdout: string
    stderr: string
  }>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        scriptPath,
        '--url',
        url,
        '--account',
        account.accountId,
        '--token',
        tok.token,
        '--echo',
        '--once',
        '--download-dir',
        downloadDir,
        '--wait',
        '5',
        '--heartbeat',
        '2',
      ],
      {
        cwd: repoRoot,
        env: { ...process.env },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    )
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString('utf8')
    })
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {}
      reject(new Error(`connector-worker timed out. stderr=${stderr}`))
    }, 20000)
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal, stdout, stderr })
    })
  })
  assert.equal(
    childResult.code,
    0,
    `worker exited ${childResult.code}/${childResult.signal}: ${childResult.stderr}`,
  )

  const taskRes = await app.inject({
    method: 'GET',
    url: `/api/tasks/${taskId}`,
    headers: { host: H.host },
  })
  assert.equal(taskRes.statusCode, 200, taskRes.body)
  const task = taskRes.json<TaskResult>()
  assert.equal(task.execution, 'completed')
  assert.match(task.result, /E2E 回显任务/)
  assert.match(task.result, /数据\.bin/)

  const savedPath = join(downloadDir, taskId, '数据.bin')
  const saved = await readFile(savedPath)
  assert.deepEqual(saved, bytes)
  assert.ok(dir.length > 0)
})

test('Phase E: real connector-worker --exec handles env/stdin and cancel kills the subprocess', async (t) => {
  const { app, fleet } = await setup(t)
  const url = await app.listen({ host: '127.0.0.1', port: 0 })
  const { account, tok } = await createConnectorAccount(app, 'Connector Exec')
  const scriptPath = fileURLToPath(
    new URL('../../../scripts/connector-worker.mjs', import.meta.url),
  )
  const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))

  const execTaskId = await dispatchTask(app, fleet, account.accountId, 'exec 回显指令')
  const okCommand =
    process.platform === 'win32'
      ? '$line = [Console]::In.ReadToEnd(); Write-Output "TASK=$env:MUSE_TASK_ID"; Write-Output "INSTR=$line"; Start-Sleep -Milliseconds 700; Write-Output "DONE"'
      : 'line=$(cat); echo "TASK=$MUSE_TASK_ID"; echo "INSTR=$line"; sleep 0.7; echo DONE'
  const okWorker = spawnWorker(
    [
      scriptPath,
      '--url',
      url,
      '--account',
      account.accountId,
      '--token',
      tok.token,
      '--exec',
      okCommand,
      '--once',
      '--wait',
      '5',
      '--heartbeat',
      '0.3',
    ],
    repoRoot,
  )
  const okResult = await okWorker.done
  assert.equal(okResult.code, 0, okResult.stderr)
  const okTask = (
    await app.inject({ method: 'GET', url: `/api/tasks/${execTaskId}`, headers: { host: H.host } })
  ).json<TaskResult>()
  assert.equal(okTask.execution, 'completed')
  assert.match(okTask.result, new RegExp('TASK=' + execTaskId))
  assert.match(okTask.result, /INSTR=exec 回显指令/)
  assert.match(okTask.result, /DONE/)

  const cancelTaskId = await dispatchTask(app, fleet, account.accountId, 'exec 取消任务')
  const sleepCommand = process.platform === 'win32' ? 'Start-Sleep -Seconds 15' : 'exec sleep 15'
  const cancelWorker = spawnWorker(
    [
      scriptPath,
      '--url',
      url,
      '--account',
      account.accountId,
      '--token',
      tok.token,
      '--exec',
      sleepCommand,
      '--once',
      '--wait',
      '5',
      '--heartbeat',
      '0.3',
    ],
    repoRoot,
  )
  let leased = false
  for (let i = 0; i < 100; i++) {
    const row = fleet.db.one<{ leaseId: string | null }>(
      'SELECT leaseId FROM connector_outbox WHERE taskId=?',
      cancelTaskId,
    )
    if (row?.leaseId) {
      leased = true
      break
    }
    await wait(50)
  }
  assert.equal(leased, true, 'worker should lease the exec task')
  const cancelRes = await app.inject({
    method: 'POST',
    url: `/api/accounts/${account.accountId}/connector/cancel`,
    headers: H,
    payload: { taskId: cancelTaskId },
  })
  assert.equal(cancelRes.statusCode, 200, cancelRes.body)
  const cancelResult = await cancelWorker.done
  assert.equal(cancelResult.code, 0, cancelResult.stderr)
  const cancelledTask = (
    await app.inject({
      method: 'GET',
      url: `/api/tasks/${cancelTaskId}`,
      headers: { host: H.host },
    })
  ).json<TaskResult>()
  assert.equal(cancelledTask.execution, 'failed')
  assert.match(cancelledTask.result, /Cancelled/i)
})
