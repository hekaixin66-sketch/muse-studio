import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  Account,
  BatchPreview,
  ProtocolAccountInfo,
  ProxySettings,
  ProxyTestResult,
  TaskResult,
} from '@muse/shared'
import { createApp } from '../src/routes/app.js'
import { MemoryVault } from '../src/vault/index.js'
import { MockDriver } from '../src/drivers/mock.js'
import { normalizeMuseCookies } from '../src/drivers/muse/cookies.js'
import { BridgeError, BridgePool, detectPythonRuntime, type BridgeTransport } from '../src/drivers/muse/bridge.js'
import { normalizeProxyUrl } from '../src/drivers/muse/proxy.js'

const H = { host: '127.0.0.1:4317', 'content-type': 'application/json' }

class FakeMuseBridge implements BridgeTransport {
  calls: Array<{ proxyUrl: string; method: string; params: Record<string, unknown> }> = []
  sessions = new Map<string, Array<Record<string, unknown>>>()
  approvals: Array<Record<string, unknown>> = []
  sessionSeq = 0
  failNextSend = false
  omitEchoOnNextSend = false
  rejectVerify = false

  async call<T = Record<string, unknown>>(
    proxyUrl: string,
    method: string,
    params: Record<string, unknown>,
  ): Promise<T> {
    this.calls.push({ proxyUrl, method, params })
    if (method === 'proxy.test') {
      return {
        ok: true,
        museReachable: true,
        latencyMs: 18,
        exitIp: proxyUrl ? '203.0.113.9' : '198.51.100.1',
      } as T
    }
    if (method === 'account.verify') {
      if (this.rejectVerify) throw new BridgeError('AUTH_EXPIRED', 'Muse 登录态已失效')
      return {
        ok: true,
        vmId: 'vm-test-001',
        remoteIdentity: 'muse-user-001',
        health: { status: 'ok' },
        sessionCount: 1,
      } as T
    }
    if (method === 'vm.health') {
      return { ok: true, vmId: 'vm-test-001', health: { status: 'ok' } } as T
    }
    if (method === 'sessions.list') {
      const list = [...this.sessions.keys()].map((id, i) => ({
        sessionId: id,
        title: i === 0 ? '主会话' : `旁聊 ${i}`,
        isPrimary: i === 0,
        updatedAtMs: Date.now() - i * 1000,
      }))
      return { sessions: list } as T
    }
    if (method === 'session.start') {
      const sid = `sess_${++this.sessionSeq}`
      this.sessions.set(sid, [])
      return { sessionId: sid, title: String(params.title ?? '') } as T
    }
    if (method === 'chat.history') {
      const sid = String(params.sessionId ?? '')
      const events = this.sessions.get(sid) ?? []
      const maxSeq = events.reduce((m, e) => Math.max(m, Number(e.seq ?? 0)), 0)
      return { sessionId: sid, events, maxSeq } as T
    }
    if (method === 'chat.send') {
      if (this.failNextSend) {
        this.failNextSend = false
        throw new BridgeError('TIMEOUT', 'simulated send timeout')
      }
      const sid = String(params.sessionId ?? '')
      const events = this.sessions.get(sid) ?? []
      if (!this.omitEchoOnNextSend) {
        const nextSeq = events.reduce((m, e) => Math.max(m, Number(e.seq ?? 0)), 0) + 1
        events.push({
          seq: nextSeq,
          eventName: 'message.user',
          role: 'user',
          messageId: `u_${nextSeq}`,
          replyToMessageId: null,
          status: 'sent',
          text: String(params.text ?? ''),
          isCommentary: false,
          isProactivePush: false,
          isFinalReply: false,
          files: [],
        })
      } else {
        this.omitEchoOnNextSend = false
      }
      this.sessions.set(sid, events)
      return { sent: true, streamId: 1, sessionId: sid } as T
    }
    if (method === 'approvals.list') {
      return { approvals: this.approvals } as T
    }
    if (method === 'media.fetch') {
      const payload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
      return { mime: 'image/png', size: payload.byteLength, base64: payload.toString('base64') } as T
    }
    if (method === 'computer.context') {
      return {
        tasks: [
          {
            browserTaskId: 'bt_1',
            domain: 'example.com',
            url: 'https://example.com/demo',
            pageTitle: 'Example Demo',
            previewSha256: 'a'.repeat(32),
            stepCount: 3,
            displayStatus: '浏览中',
          },
        ],
      } as T
    }
    if (method === 'computer.preview') {
      const webp = Buffer.from('RIFF0000WEBPdata')
      return { mime: 'image/webp', size: webp.byteLength, base64: webp.toString('base64') } as T
    }
    if (method === 'http.request') {
      const url = String(params.url ?? '')
      if (url.endsWith('/models')) {
        return {
          status: 200,
          text: JSON.stringify({ data: [{ id: 'gpt-4o-mini' }, { id: 'deepseek-chat' }] }),
        } as T
      }
      const bodyStr = String(params.body ?? '')
      if (bodyStr.includes('多智能体任务拆解规划师')) {
        return {
          status: 200,
          text: JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    strategy: 'shard',
                    instruction: '深度调研 {{item}} 的最新定价与功能',
                    items: ['OpenAI', 'Anthropic'],
                    reasoning: '已拆解为 2 个竞品分片',
                  }),
                },
              },
            ],
          }),
        } as T
      }
      return {
        status: 200,
        text: JSON.stringify({ choices: [{ message: { content: 'OK' } }] }),
      } as T
    }
    if (method === 'account.close') {
      return { closed: 1 } as T
    }
    throw new BridgeError('BRIDGE_ERROR', `unexpected method ${method}`)
  }

  async closeAccount(_accountId: string) {}
  async closeAll() {}
}

test('Phase 4B: strict Muse cookie normalizer and proxy URL sanitizer', () => {
  // Bare token
  const bare = normalizeMuseCookies('abc123_sess_token')
  assert.equal(bare.header, 'hatch_sess=abc123_sess_token')

  // Cookie header with prefix
  const hdr = normalizeMuseCookies('Cookie: wd=1280x800; hatch_sess=tok_header; theme=light')
  assert.match(hdr.header, /hatch_sess=tok_header/)

  // Cookie-Editor JSON array strictly rejects evilmuse.ai
  const ce = normalizeMuseCookies(
    JSON.stringify([
      { name: 'hatch_sess', value: 'evil', domain: 'evilmuse.ai' },
      { name: 'hatch_sess', value: 'real_tok', domain: '.muse.ai', expirationDate: 1893456000 },
      { name: 'wd', value: '1280x800', domain: 'muse.ai' },
    ]),
  )
  assert.equal(ce.header, 'hatch_sess=real_tok; wd=1280x800')
  assert.ok(ce.expiresAt?.startsWith('2030-'))

  // Netscape jar with #HttpOnly_
  const jar = normalizeMuseCookies(
    `# Netscape HTTP Cookie File\n#HttpOnly_.muse.ai\tTRUE\t/\tTRUE\t1893456000\thatch_sess\tjar_tok\nevilmuse.ai\tTRUE\t/\tTRUE\t1893456000\thatch_sess\tbad\n`,
  )
  assert.equal(jar.header, 'hatch_sess=jar_tok')

  // Reject conflicting hatch_sess, missing hatch_sess, control chars
  assert.throws(() => normalizeMuseCookies('hatch_sess=a; hatch_sess=b'))
  assert.throws(() => normalizeMuseCookies('wd=1280x800; theme=dark'))
  assert.throws(() => normalizeMuseCookies('hatch_sess=abc\r\nX-Injected: 1'))

  // Proxy URL sanitizer strips credentials
  const p = normalizeProxyUrl('socks5://1.2.3.4:1080', 'alice', 'super-secret-pw')
  assert.equal(p.display, 'socks5://***@1.2.3.4:1080')
  assert.ok(!p.display.includes('super-secret-pw'))
  assert.ok(!p.display.includes('alice'))
  assert.throws(() => normalizeProxyUrl('file:///etc/passwd'))
})

test('Phase 4B: global & per-account proxy config, ProtocolDriver E2E, MCP gate & crash recovery', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'muse-p4b-'))
  const vault = new MemoryVault()
  const bridge = new FakeMuseBridge()
  let inst: Awaited<ReturnType<typeof createApp>> | undefined

  try {
    inst = await createApp({
      dir,
      vault,
      mock: new MockDriver(dir, 20),
      bridge,
      background: false,
      seed: false,
      jitter: 0,
    })

    // 1. Configure global Clash & Static proxy modes -> secrets encrypted & never echoed
    const setClash = await inst.app.inject({
      method: 'PUT',
      url: '/api/settings/proxy',
      headers: H,
      payload: {
        mode: 'clash',
        clashProxyUrl: 'http://127.0.0.1:7897',
        clashApiUrl: 'http://127.0.0.1:9090',
        clashSecret: 'clash-top-secret',
        clashSubscriptionUrl: 'https://sub.example.com/clash?token=my-secret-token',
      },
    })
    assert.equal(setClash.statusCode, 200)
    const clashPrefs = setClash.json<ProxySettings>()
    assert.equal(clashPrefs.mode, 'clash')
    assert.equal(clashPrefs.hasClashSecret, true)
    assert.equal(clashPrefs.hasClashSubscription, true)
    assert.ok(!JSON.stringify(clashPrefs).includes('clash-top-secret'))
    assert.ok(!JSON.stringify(clashPrefs).includes('my-secret-token'))

    const testClash = await inst.app.inject({
      method: 'POST',
      url: '/api/settings/proxy/test',
      headers: H,
      payload: { mode: 'clash' },
    })
    assert.equal(testClash.statusCode, 200)
    assert.equal(testClash.json<ProxyTestResult>().ok, true)
    assert.equal(bridge.calls.at(-1)?.proxyUrl, 'http://127.0.0.1:7897')

    // 2. Create real protocol account + override with dedicated static IP proxy
    const acc = (
      await inst.app.inject({
        method: 'POST',
        url: '/api/accounts',
        headers: H,
        payload: { name: 'Real Muse 01', driver: 'protocol', tags: ['调研组'] },
      })
    ).json<Account>()
    assert.equal(acc.connection, 'auth_required')

    const setAcctProxy = await inst.app.inject({
      method: 'PUT',
      url: `/api/accounts/${acc.accountId}/protocol/proxy`,
      headers: H,
      payload: {
        mode: 'static',
        proxyUrl: 'socks5://10.0.0.5:1080',
        username: 'u1',
        password: 'p1-secret',
      },
    })
    assert.equal(setAcctProxy.statusCode, 200)
    const pInfoBefore = setAcctProxy.json<ProtocolAccountInfo>()
    assert.equal(pInfoBefore.proxyMode, 'static')
    assert.ok(!JSON.stringify(pInfoBefore).includes('p1-secret'))

    // 3. Invalid cookie verify fails WITHOUT saving cookie
    bridge.rejectVerify = true
    const badImport = await inst.app.inject({
      method: 'POST',
      url: `/api/accounts/${acc.accountId}/protocol/cookie`,
      headers: H,
      payload: { cookie: 'bad_sess_value' },
    })
    assert.equal(badImport.statusCode, 401)
    assert.equal(await vault.get('muse-cookie-' + acc.accountId), undefined)
    bridge.rejectVerify = false

    // 4. Valid cookie import verifies using account's static proxy, encrypts in vault & brings online
    const okImport = await inst.app.inject({
      method: 'POST',
      url: `/api/accounts/${acc.accountId}/protocol/cookie`,
      headers: H,
      payload: { cookie: 'real_valid_hatch_sess_xyz' },
    })
    assert.equal(okImport.statusCode, 200)
    const verifyCall = bridge.calls.findLast((c) => c.method === 'account.verify')
    assert.equal(verifyCall?.proxyUrl, 'socks5://u1:p1-secret@10.0.0.5:1080')
    assert.ok(!JSON.stringify(okImport.json()).includes('real_valid_hatch_sess_xyz'))
    assert.equal(inst.fleet.registry.get(acc.accountId).connection, 'online')

    // 5. MCP preview_batch MUST NOT leak confirmToken for real protocol accounts!
    const mcpPreview = (
      await inst.app.inject({
        method: 'POST',
        url: '/api/tools/preview_batch',
        headers: H,
        payload: { instruction: 'MCP 尝试派发', accountIds: [acc.accountId] },
      })
    ).json<BatchPreview>()
    assert.equal(mcpPreview.confirmToken, undefined)

    const mcpDispatch = await inst.app.inject({
      method: 'POST',
      url: '/api/tools/dispatch_batch',
      headers: H,
      payload: { batchId: mcpPreview.id, confirmed: true },
    })
    assert.equal(mcpDispatch.statusCode, 400)

    // 6. Web UI preview gets confirmToken & dispatches once into dedicated side-chat
    const uiPrev = (
      await inst.app.inject({
        method: 'POST',
        url: '/api/batches/preview',
        headers: H,
        payload: { instruction: '整理 Q4 竞品动态', accountIds: [acc.accountId] },
      })
    ).json<BatchPreview>()
    assert.ok(uiPrev.confirmToken)
    const uiDisp = await inst.app.inject({
      method: 'POST',
      url: '/api/batches/dispatch',
      headers: H,
      payload: { batchId: uiPrev.id, confirmed: true, confirmToken: uiPrev.confirmToken },
    })
    assert.equal(uiDisp.statusCode, 200)
    await inst.fleet.dispatch.idle()

    const taskId = inst.fleet.registry.get(acc.accountId).taskId!
    assert.equal(inst.fleet.registry.get(acc.accountId).execution, 'running')
    const sid = inst.fleet.db.one<{ conversationId: string }>(
      'SELECT conversationId FROM tasks WHERE id=?',
      taskId,
    )!.conversationId
    assert.equal(sid, 'sess_1')

    // 7. Reconcile filters commentary & proactive pushes, syncs session-scoped approval, then completes on final reply
    const sessEvents = bridge.sessions.get(sid)!
    sessEvents.push(
      {
        seq: 2,
        eventName: 'message.assistant',
        role: 'assistant',
        messageId: 'a_push',
        replyToMessageId: 'a_push', // self-referential proactive push -> ignored!
        status: 'complete',
        text: '后台推送不应完成任务',
        isCommentary: false,
        isProactivePush: true,
        isFinalReply: false,
        files: [],
      },
      {
        seq: 3,
        eventName: 'message.assistant',
        role: 'assistant',
        messageId: 'a_comm',
        replyToMessageId: null,
        status: 'complete',
        text: '正在搜索竞品财报数据',
        isCommentary: true,
        isProactivePush: false,
        isFinalReply: false,
        files: [],
      },
    )
    bridge.approvals = [
      {
        id: 'ap_other_sess',
        sessionId: 'sess_unrelated',
        title: '无关会话审批',
        action: '无关操作',
        summary: '',
        expiresAtMs: null,
        revision: 1,
        url: 'https://muse.ai/',
      },
      {
        id: 'ap_real_1',
        sessionId: sid,
        title: '访问外部网站',
        action: '允许访问 example.com',
        summary: '',
        expiresAtMs: null,
        revision: 1,
        url: 'https://muse.ai/',
      },
    ]

    await inst.fleet.reconcile(acc.accountId)
    assert.equal(inst.fleet.registry.get(acc.accountId).execution, 'waiting_approval')
    assert.equal(inst.fleet.approvals().filter((x) => x.taskId === taskId).length, 1)

    // Final reply lands -> task completes with full result
    sessEvents.push({
      seq: 4,
      eventName: 'message.assistant',
      role: 'assistant',
      messageId: 'a_final',
      replyToMessageId: 'u_1',
      status: 'complete',
      text: 'Q4 竞品动态总结完成：核心增长来自企业版。',
      isCommentary: false,
      isProactivePush: false,
      isFinalReply: true,
      files: [],
    })
    await inst.fleet.reconcile(acc.accountId)
    const taskRes = (
      await inst.app.inject({
        method: 'GET',
        url: `/api/tasks/${taskId}`,
        headers: { host: H.host },
      })
    ).json<TaskResult>()
    assert.equal(taskRes.execution, 'completed')
    assert.equal(taskRes.result, 'Q4 竞品动态总结完成：核心增长来自企业版。')

    // 7b. Interactive live chat APIs (sessions list, chat history, direct send)
    const sessListRes = await inst.app.inject({
      method: 'GET',
      url: `/api/accounts/${acc.accountId}/protocol/sessions`,
      headers: { host: H.host },
    })
    assert.equal(sessListRes.statusCode, 200)
    assert.equal(sessListRes.json<{ sessions: unknown[] }>().sessions.length, 1)

    const directSend = await inst.app.inject({
      method: 'POST',
      url: `/api/accounts/${acc.accountId}/protocol/chat/send`,
      headers: H,
      payload: { text: '你好 Muse，测试实时对话', sessionId: sid },
    })
    assert.equal(directSend.statusCode, 200)

    const histRes = await inst.app.inject({
      method: 'GET',
      url: `/api/accounts/${acc.accountId}/protocol/chat?sessionId=${sid}`,
      headers: { host: H.host },
    })
    assert.equal(histRes.statusCode, 200)
    assert.ok(
      histRes
        .json<{ events: Array<{ text: string }> }>()
        .events.some((e) => e.text === '你好 Muse，测试实时对话'),
    )

    // 7c. Media proxy (CSP sandbox + HTTP Range 206 + traversal guard) & VM Browser preview
    const mediaRes = await inst.app.inject({
      method: 'GET',
      url: `/api/accounts/${acc.accountId}/protocol/media?path=${encodeURIComponent('sandbox://workspace/demo.png')}`,
      headers: { host: H.host },
    })
    assert.equal(mediaRes.statusCode, 200)
    assert.equal(mediaRes.headers['content-type'], 'image/png')
    assert.equal(mediaRes.headers['content-security-policy'], 'sandbox')
    assert.equal(mediaRes.headers['x-content-type-options'], 'nosniff')

    const rangeRes = await inst.app.inject({
      method: 'GET',
      url: `/api/accounts/${acc.accountId}/protocol/media?path=${encodeURIComponent('sandbox://workspace/demo.png')}`,
      headers: { host: H.host, range: 'bytes=0-3' },
    })
    assert.equal(rangeRes.statusCode, 206)
    assert.equal(rangeRes.rawPayload.byteLength, 4)

    const badMedia = await inst.app.inject({
      method: 'GET',
      url: `/api/accounts/${acc.accountId}/protocol/media?path=${encodeURIComponent('../etc/passwd')}`,
      headers: { host: H.host },
    })
    assert.equal(badMedia.statusCode, 400)

    const browserRes = await inst.app.inject({
      method: 'GET',
      url: `/api/accounts/${acc.accountId}/protocol/browser`,
      headers: { host: H.host },
    })
    assert.equal(browserRes.statusCode, 200)
    assert.equal(browserRes.json<{ tasks: Array<{ domain: string }> }>().tasks[0].domain, 'example.com')

    const frameRes = await inst.app.inject({
      method: 'GET',
      url: `/api/accounts/${acc.accountId}/protocol/browser/preview?taskId=bt_1&sha=${'a'.repeat(32)}`,
      headers: { host: H.host },
    })
    assert.equal(frameRes.statusCode, 200)
    assert.equal(frameRes.headers['content-type'], 'image/webp')

    // 7d. AI support: test connection, fetch models via global proxy, Ollama no-key, AI shard planner
    const modelsRes = await inst.app.inject({
      method: 'POST',
      url: '/api/settings/llm/models',
      headers: H,
      payload: { baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test', useProxy: true },
    })
    assert.equal(modelsRes.statusCode, 200)
    assert.deepEqual(modelsRes.json<{ models: string[] }>().models, ['deepseek-chat', 'gpt-4o-mini'])

    const testLlmRes = await inst.app.inject({
      method: 'POST',
      url: '/api/settings/llm/test',
      headers: H,
      payload: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', apiKey: 'sk-test', useProxy: true },
    })
    assert.equal(testLlmRes.statusCode, 200)
    assert.equal(testLlmRes.json<{ ok: boolean }>().ok, true)

    // Local Ollama allows enabling with no API key
    const ollamaSave = await inst.app.inject({
      method: 'PUT',
      url: '/api/settings',
      headers: H,
      payload: {
        timezone: 'Asia/Shanghai',
        enabled: true,
        baseUrl: 'http://127.0.0.1:11434/v1',
        model: 'qwen2.5:14b',
        useProxy: false,
      },
    })
    assert.equal(ollamaSave.statusCode, 200)

    // Enable proxy-routed AI model and test AI shard decomposition
    await inst.app.inject({
      method: 'PUT',
      url: '/api/settings',
      headers: H,
      payload: {
        timezone: 'Asia/Shanghai',
        enabled: true,
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        apiKey: 'sk-test',
        useProxy: true,
      },
    })
    const planRes = await inst.app.inject({
      method: 'POST',
      url: '/api/batches/plan',
      headers: H,
      payload: { goal: '对比 OpenAI 和 Anthropic 最新定价', maxShards: 5 },
    })
    assert.equal(planRes.statusCode, 200)
    const planned = planRes.json<{ strategy: string; items: string[]; usedLlm: boolean }>()
    assert.equal(planned.strategy, 'shard')
    assert.equal(planned.usedLlm, true)
    assert.deepEqual(planned.items, ['OpenAI', 'Anthropic'])

    // 7e. External Dispatch API: 401 without key, issue key, dryRun preview, submit, revoke -> 401
    const unauthSubmit = await inst.app.inject({
      method: 'POST',
      url: '/api/dispatch/submit',
      headers: H,
      payload: { instruction: '未鉴权测试', driver: 'protocol' },
    })
    assert.equal(unauthSubmit.statusCode, 401)

    const issueRes = await inst.app.inject({
      method: 'POST',
      url: '/api/settings/dispatch-api/token',
      headers: H,
      payload: {},
    })
    assert.equal(issueRes.statusCode, 200)
    const dToken = issueRes.json<{ token: string }>().token
    assert.ok(dToken.startsWith('md_'))

    const drySubmit = await inst.app.inject({
      method: 'POST',
      url: '/api/dispatch/submit',
      headers: { ...H, 'x-muse-api-key': dToken },
      payload: { instruction: '外部 API 演练', driver: 'protocol', dryRun: true },
    })
    assert.equal(drySubmit.statusCode, 200)
    assert.equal(drySubmit.json<{ dryRun: boolean; batch: { route: string } }>().dryRun, true)
    assert.ok(drySubmit.json<{ batch: { route: string } }>().batch.route.startsWith('[API] '))

    const revokeRes = await inst.app.inject({
      method: 'DELETE',
      url: '/api/settings/dispatch-api/token',
      headers: { host: H.host },
    })
    assert.equal(revokeRes.statusCode, 200)

    const afterRevoke = await inst.app.inject({
      method: 'POST',
      url: '/api/dispatch/submit',
      headers: { ...H, 'x-muse-api-key': dToken },
      payload: { instruction: '撤销后应被拒', driver: 'protocol' },
    })
    assert.equal(afterRevoke.statusCode, 401)

    // 8. Unconfirmed send enters delivery_uncertain, NEVER auto-resends, rotates key on manual confirm-absent
    bridge.omitEchoOnNextSend = true
    const p2 = (
      await inst.app.inject({
        method: 'POST',
        url: '/api/batches/preview',
        headers: H,
        payload: { instruction: '断网边界测试', accountIds: [acc.accountId] },
      })
    ).json<BatchPreview>()
    await inst.app.inject({
      method: 'POST',
      url: '/api/batches/dispatch',
      headers: H,
      payload: { batchId: p2.id, confirmed: true, confirmToken: p2.confirmToken },
    })
    await inst.fleet.dispatch.idle()
    const uTaskId = inst.fleet.registry.get(acc.accountId).taskId!
    assert.equal(inst.fleet.registry.get(acc.accountId).execution, 'delivery_uncertain')

    const sendsBeforeReconcile = bridge.calls.filter((c) => c.method === 'chat.send').length
    await inst.fleet.reconcile(acc.accountId)
    await inst.fleet.dispatch.idle()
    assert.equal(bridge.calls.filter((c) => c.method === 'chat.send').length, sendsBeforeReconcile)
    assert.equal(inst.fleet.registry.get(acc.accountId).execution, 'delivery_uncertain')

    // Manual confirm-absent rotates idempotencyKey and dispatches in a brand-new side-chat
    const caRes = await inst.app.inject({
      method: 'POST',
      url: `/api/tasks/${uTaskId}/confirm-absent`,
      headers: H,
      payload: {},
    })
    assert.equal(caRes.statusCode, 200)
    await inst.fleet.dispatch.idle()
    assert.equal(inst.fleet.registry.get(acc.accountId).execution, 'running')
    const attempts = inst.fleet.db.all<{ generation: number; state: string; sessionId: string }>(
      'SELECT generation, state, sessionId FROM protocol_attempts WHERE taskId=? ORDER BY generation ASC',
      uTaskId,
    )
    assert.equal(attempts.length, 2)
    assert.equal(attempts[0].state, 'confirmed_absent')
    assert.equal(attempts[1].state, 'accepted')
    assert.notEqual(attempts[0].sessionId, attempts[1].sessionId)

    // 9. Restart MUST reset stale online protocol account to unavailable/unknown before pump
    await inst.app.close()
    inst = await createApp({
      dir,
      vault,
      mock: new MockDriver(dir, 20),
      bridge,
      background: false,
      seed: false,
      jitter: 0,
    })
    assert.equal(inst.fleet.registry.get(acc.accountId).connection, 'unavailable')
    assert.equal(inst.fleet.registry.get(acc.accountId).freshness, 'unknown')

    await inst.app.close()
    inst = undefined
  } finally {
    if (inst) await inst.app.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('Phase 4B: real Python stdio muse_bridge.py ping & clean shutdown', async (t) => {
  const mode = process.env.MUSE_TEST_REAL_BRIDGE
  if (mode === '0') {
    t.skip('Skipped because MUSE_TEST_REAL_BRIDGE=0')
    return
  }
  const py = detectPythonRuntime()
  if (mode !== '1' && py.source !== 'venv' && py.source !== 'env') {
    t.skip('Skipped because isolated Python sidecar (.venv) is not provisioned; run pnpm setup:python or set MUSE_TEST_REAL_BRIDGE=1')
    return
  }
  const pool = new BridgePool()
  try {
    const pong = await pool.call<{ ok: boolean; museCliVersion: string; pid: number }>(
      '',
      'ping',
      {},
      15_000,
    )
    assert.equal(pong.ok, true)
    assert.equal(pong.museCliVersion, '0.3.34')
    assert.ok(pong.pid > 0)
  } finally {
    await pool.closeAll()
  }
})
