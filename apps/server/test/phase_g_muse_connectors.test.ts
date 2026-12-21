import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createApp } from '../src/routes/app.js'
import { MemoryVault } from '../src/vault/index.js'
import type { BridgeTransport } from '../src/drivers/muse/bridge.js'

const H = { host: '127.0.0.1:4317', 'content-type': 'application/json' }

function makeDir() {
  return mkdtempSync(join(tmpdir(), 'muse-phase-g-connectors-'))
}

function fakeBridge() {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  let connectors = [
    {
      id: 'gmail',
      name: 'Gmail',
      state: 'connected',
      needsReauth: false,
      supportsMultipleAccounts: true,
      isCustom: false,
      description: 'Read and send Gmail messages',
    },
    {
      id: 'github',
      name: 'GitHub',
      state: 'connected',
      needsReauth: true,
      supportsMultipleAccounts: true,
      isCustom: false,
      description: 'Repositories and pull requests',
    },
    {
      id: 'notion',
      name: 'Notion',
      state: 'disconnected',
      needsReauth: false,
      supportsMultipleAccounts: false,
      isCustom: false,
      description: 'Workspace pages and databases',
    },
  ]

  const bridge: BridgeTransport = {
    async call<T>(_proxyUrl: string, method: string, params: Record<string, unknown>): Promise<T> {
      calls.push({ method, params })
      if (method === 'account.verify') {
        return { ok: true, vmId: 'vm-conn-1', remoteIdentity: 'user-conn-1', sessionCount: 1 } as T
      }
      if (method === 'vm.health') {
        return { ok: true, vmId: 'vm-conn-1', health: { status: 'ok' } } as T
      }
      if (method === 'connectors.list') {
        return { connectors: [...connectors] } as T
      }
      if (method === 'connectors.get') {
        const cid = String(params.connectorId)
        const base = connectors.find((c) => c.id === cid) ?? {
          id: cid,
          name: cid,
          state: 'disconnected',
          needsReauth: false,
          supportsMultipleAccounts: false,
          isCustom: false,
          description: '',
        }
        return {
          ...base,
          managementKind: 'oauth',
          accounts:
            cid === 'gmail'
              ? [{ accountId: 'acc-1', label: 'Work Gmail', email: 'work@example.com', needsReauth: false }]
              : [],
          webhooks:
            cid === 'gmail'
              ? [{ id: 'wh-1', sourceId: 'gmail.inbox', name: 'Inbox Push', status: 'active' }]
              : [],
          permissions: { scopes: ['mail.read'] },
        } as T
      }
      if (method === 'connectors.connect') {
        const cid = String(params.connectorId)
        if (params.apiKey) {
          connectors = connectors.map((c) => (c.id === cid ? { ...c, state: 'connected' } : c))
          return { ok: true, connectorId: cid, url: null, status: 'connected' } as T
        }
        return {
          ok: true,
          connectorId: cid,
          url: `https://muse.ai/oauth/start?connector=${cid}`,
          status: 'pending_oauth',
        } as T
      }
      if (method === 'connectors.reconnect') {
        const cid = String(params.connectorId)
        const sub = params.connectorAccountId ? `&account=${params.connectorAccountId}` : ''
        return {
          ok: true,
          connectorId: cid,
          url: `https://muse.ai/oauth/reconnect?connector=${cid}${sub}`,
          status: 'pending_oauth',
        } as T
      }
      if (method === 'connectors.disconnect') {
        const cid = String(params.connectorId)
        if (!params.connectorAccountId) {
          connectors = connectors.map((c) =>
            c.id === cid ? { ...c, state: 'disconnected', needsReauth: false } : c,
          )
        }
        return { ok: true, connectorId: cid, url: null, status: 'disconnected' } as T
      }
      if (method === 'custom_connectors.list') {
        return { raw: { connectors: connectors.filter((c) => c.isCustom) } } as T
      }
      if (method === 'custom_connectors.register') {
        const cid = 'custom-' + String(params.name).toLowerCase().replace(/[^a-z0-9]+/g, '-')
        connectors.push({
          id: cid,
          name: String(params.name),
          state: 'connected',
          needsReauth: false,
          supportsMultipleAccounts: false,
          isCustom: true,
          description: String(params.description ?? ''),
        })
        return { ok: true, connectorId: cid, url: null, status: 'registered' } as T
      }
      if (method === 'custom_connectors.delete') {
        const cid = String(params.connectorId)
        connectors = connectors.filter((c) => c.id !== cid)
        return { ok: true, connectorId: cid, url: null, status: 'deleted' } as T
      }
      throw new Error(`unexpected bridge method: ${method}`)
    },
    async closeAccount() {},
    async closeAll() {},
  }
  return { bridge, calls }
}

test('Phase G: native Meta Muse connectors list (SWR + Server-Timing), detail, connect/reconnect/disconnect, custom CRUD & driver guard', async () => {
  const dir = makeDir()
  const { bridge, calls } = fakeBridge()
  const { app } = await createApp({
    dir,
    vault: new MemoryVault(),
    background: false,
    seed: false,
    serveWeb: false,
    bridge,
  })
  try {
    // 1. Create a real protocol account & import cookie
    const created = await app.inject({
      method: 'POST',
      url: '/api/accounts',
      headers: H,
      payload: { name: 'Real Muse 1', driver: 'protocol', tags: [] },
    })
    assert.equal(created.statusCode, 200)
    const accountId = created.json().accountId as string

    const imported = await app.inject({
      method: 'POST',
      url: `/api/accounts/${accountId}/protocol/cookie`,
      headers: H,
      payload: { cookie: 'hatch_sess=demo-cookie-123456' },
    })
    assert.equal(imported.statusCode, 200, imported.body)

    // 2. Non-protocol account guard returns 400
    const mockAcct = await app.inject({
      method: 'POST',
      url: '/api/accounts',
      headers: H,
      payload: { name: 'Mock Muse', driver: 'mock', tags: [] },
    })
    const mockId = mockAcct.json().accountId as string
    const blocked = await app.inject({
      method: 'GET',
      url: `/api/accounts/${mockId}/protocol/connectors`,
      headers: { host: H.host },
    })
    assert.equal(blocked.statusCode, 400)

    // 3. Cold SWR list fetches live, sorts needsReauth -> connected -> disconnected, and sets Server-Timing
    const cold = await app.inject({
      method: 'GET',
      url: `/api/accounts/${accountId}/protocol/connectors?mode=swr`,
      headers: { host: H.host },
    })
    assert.equal(cold.statusCode, 200, cold.body)
    assert.match(String(cold.headers['server-timing']), /rpc;dur=/)
    const coldBody = cold.json()
    assert.equal(coldBody.cached, false)
    assert.deepEqual(
      coldBody.connectors.map((c: { id: string }) => c.id),
      ['github', 'gmail', 'notion'],
    )
    const listCallsAfterCold = calls.filter((c) => c.method === 'connectors.list').length
    assert.equal(listCallsAfterCold, 1)
    assert.equal(calls.find((c) => c.method === 'connectors.list')?.params.vmId, 'vm-conn-1')

    // 4. Warm SWR hits SQLite cache with zero extra bridge calls
    const warm = await app.inject({
      method: 'GET',
      url: `/api/accounts/${accountId}/protocol/connectors?mode=swr`,
      headers: { host: H.host },
    })
    assert.equal(warm.statusCode, 200)
    assert.match(String(warm.headers['server-timing']), /cache;desc="hit"/)
    assert.equal(warm.json().cached, true)
    assert.equal(calls.filter((c) => c.method === 'connectors.list').length, 1)

    // 5. Detail returns linked multi-accounts + webhooks + permissions
    const detail = await app.inject({
      method: 'GET',
      url: `/api/accounts/${accountId}/protocol/connectors/gmail`,
      headers: { host: H.host },
    })
    assert.equal(detail.statusCode, 200, detail.body)
    assert.equal(detail.json().accounts.length, 1)
    assert.equal(detail.json().accounts[0].email, 'work@example.com')
    assert.equal(detail.json().webhooks.length, 1)

    // 6. Connect OAuth returns redirect URL & invalidates cache
    const connectOAuth = await app.inject({
      method: 'POST',
      url: `/api/accounts/${accountId}/protocol/connectors/notion/connect`,
      headers: { host: H.host },
    })
    assert.equal(connectOAuth.statusCode, 200, connectOAuth.body)
    assert.equal(connectOAuth.json().url, 'https://muse.ai/oauth/start?connector=notion')

    // 7. Connect with API key marks connected
    const connectKey = await app.inject({
      method: 'POST',
      url: `/api/accounts/${accountId}/protocol/connectors/notion/connect`,
      headers: H,
      payload: { apiKey: 'secret-notion-key' },
    })
    assert.equal(connectKey.statusCode, 200)
    assert.equal(connectKey.json().status, 'connected')

    // 8. Reconnect multi-account passes connectorAccountId
    const reconnect = await app.inject({
      method: 'POST',
      url: `/api/accounts/${accountId}/protocol/connectors/github/reconnect`,
      headers: H,
      payload: { connectorAccountId: 'gh-sub-1' },
    })
    assert.equal(reconnect.statusCode, 200)
    assert.equal(
      reconnect.json().url,
      'https://muse.ai/oauth/reconnect?connector=github&account=gh-sub-1',
    )

    // 9. Disconnect invalidates cache so next SWR reflects disconnected state
    const disc = await app.inject({
      method: 'POST',
      url: `/api/accounts/${accountId}/protocol/connectors/notion/disconnect`,
      headers: { host: H.host },
    })
    assert.equal(disc.statusCode, 200)
    const afterDisc = await app.inject({
      method: 'GET',
      url: `/api/accounts/${accountId}/protocol/connectors?mode=swr`,
      headers: { host: H.host },
    })
    assert.equal(afterDisc.json().cached, false)
    assert.equal(
      afterDisc.json().connectors.find((c: { id: string }) => c.id === 'notion').state,
      'disconnected',
    )

    // 10. Custom connectors register, list, and delete
    const reg = await app.inject({
      method: 'POST',
      url: `/api/accounts/${accountId}/protocol/custom-connectors`,
      headers: H,
      payload: {
        name: 'Internal MCP',
        url: 'https://mcp.internal.test/sse',
        authType: 'api_key',
        apiKey: 'k-123',
        description: 'Company MCP tools',
      },
    })
    assert.equal(reg.statusCode, 200, reg.body)
    const customId = reg.json().connectorId as string
    assert.equal(customId, 'custom-internal-mcp')

    const listCustom = await app.inject({
      method: 'GET',
      url: `/api/accounts/${accountId}/protocol/custom-connectors`,
      headers: { host: H.host },
    })
    assert.equal(listCustom.statusCode, 200)
    assert.equal(listCustom.json().raw.connectors.length, 1)

    const delCustom = await app.inject({
      method: 'DELETE',
      url: `/api/accounts/${accountId}/protocol/custom-connectors/${customId}`,
      headers: { host: H.host },
    })
    assert.equal(delCustom.statusCode, 200)
    assert.equal(delCustom.json().status, 'deleted')
  } finally {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
