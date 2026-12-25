import Fastify, { type FastifyReply } from 'fastify'
import staticPlugin from '@fastify/static'
import { createReadStream, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import {
  AccountProxyUpdate,
  ChatRequest,
  ClashSubscriptionParseRequest,
  CloneMuseGroupRequest,
  ConfirmBatch,
  ConnectorBatchTokensRequest,
  ConnectorHeartbeatRequest,
  ConnectorPullQuery,
  ConnectorReport,
  CreateAccount,
  CreateAgentSession,
  CreateAgentSkill,
  CreateMuseGroupRequest,
  CreatePromptTemplate,
  CreateSchedule,
  day,
  Decision,
  DispatchSubmitRequest,
  ImportMuseCookie,
  InjectPromptRequest,
  LlmModelsRequest,
  LlmTestRequest,
  PeerAcceptInviteRequest,
  PeerAutoMeshRequest,
  PeerCreateInviteRequest,
  PeerDisconnectRequest,
  PlanBatchRequest,
  PreviewRequest,
  ProtocolCancelChat,
  ProtocolConnectorConnectRequest,
  ProtocolConnectorDisconnectRequest,
  ProtocolConnectorReconnectRequest,
  ProtocolCustomConnectorRegisterRequest,
  ProtocolSendChat,
  ResetGroupSessionsRequest,
  ProxyTestRequest,
  SendGroupMessageRequest,
  StartBrowserLogin,
  SteerRequest,
  Tags,
  UpdateAgentSession,
  UpdateAgentSkill,
  UpdateMuseGroupRequest,
  UpdatePromptTemplate,
  UpdateProxySettings,
  UpdateSchedule,
  UpdateSettings,
  UploadJsonRequest,
} from '@muse/shared'
import { Fleet, type Options } from '../core/fleet.js'
import { UploadError } from '../core/uploads.js'
import { Master } from '../agent/master.js'
import { BridgeError } from '../drivers/muse/bridge.js'
import { HttpError } from '../drivers/adapters.js'
import { parseClashSubscription } from '../drivers/muse/proxy.js'
import { VaultError } from '../vault/index.js'

const chatQuery = z.object({
  sessionId: z.string().trim().optional(),
  limit: z.coerce.number().int().optional().catch(undefined),
  beforeSeq: z.coerce.number().int().positive().safe().optional(),
  mode: z.enum(['live', 'swr']).default('live'),
})

async function timed<T extends { cached?: boolean }>(reply: FastifyReply, run: () => Promise<T>) {
  const start = performance.now()
  const result = await run()
  const ms = (performance.now() - start).toFixed(1)
  const metric = result.cached ? 'cache;desc="hit"' : `rpc;dur=${ms}`
  reply.header('Server-Timing', `${metric}, total;dur=${reply.elapsedTime.toFixed(1)}`)
  return result
}

const uploadBodyLimit = 52 * 1024 * 1024
function decodeHeader(value: string | string[] | undefined) {
  if (typeof value !== 'string') return ''
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

const key = z.object({ id: z.string().min(1).max(128) })
const attachmentParams = z.object({
  id: z.string().min(1).max(128),
  uploadId: z.string().min(1).max(128),
})
const connectorItemParams = z.object({
  id: z.string().min(1).max(128),
  connectorId: z.string().min(1).max(128),
})
const cancelConnectorBody = z.object({ taskId: z.string().trim().min(1).max(128).optional() })
const groupMessagesQuery = z.object({
  limit: z.coerce.number().int().positive().max(1000).optional(),
  beforeSeq: z.coerce.number().int().nonnegative().safe().optional(),
  afterSeq: z.coerce.number().int().nonnegative().safe().optional(),
  q: z.string().trim().max(8000).optional(),
  accountId: key.shape.id.optional(),
  round: z.coerce.number().int().min(0).max(3).optional(),
})
const groupMessageParams = key.extend({ messageId: key.shape.id })
const clearGroupQuery = z.object({ resetSessions: z.enum(['true', 'false']).optional() })
const peerInboxParams = z.object({
  id: z.string().min(1).max(128),
  deliveryId: z.string().min(1).max(256),
})
const peerRequestParams = z.object({
  id: z.string().min(1).max(128),
  genId: z.string().min(1).max(256),
})
const query = z.object({ date: day.optional() })
const notFoundErrors = new Set([
  '账号不存在',
  '批次不存在',
  '任务不存在',
  '定时任务不存在',
  '提示词模板不存在',
  '技能不存在',
  '主控会话不存在',
  '群聊不存在',
  '群聊消息不存在',
])
const safeErrors = new Set([
  '提示词模板短名已被使用',
  '技能短名已被使用',
  '技能已停用',
  '节点不属于当前会话',
  '请选择提示词模板或填写自定义指令',
  '渲染后的提示词不能超过 24000 字符',
  '协议未确认提示词发送成功',
  '账号不存在',
  '批次不存在',
  '任务不存在',
  '启用前请填写 API Key',
  '没有可用的空闲模拟账号',
  '没有可用的在线空闲 Connector 账号',
  '没有可用的在线空闲直连 Muse 账号',
  '目标账号状态已变化，请重新预览',
  '只能模拟处理待审批项',
  '暂无批次',
  '未知工具',
  'DPAPI 操作失败',
  '需要 Windows DPAPI',
  '模型请求失败',
  '模型返回空内容',
  '定时任务不存在',
  '执行中的账号不能删除',
  '账号存在进行中、待审批或待核查任务，无法删除',
  '仅 Connector 驱动支持此操作',
  '仅 Protocol 驱动支持此操作',
  '非法的连接器 ID',
  '请先签发新的 Connector 令牌并完成客户端握手',
  '当前没有可取消的活跃任务',
  '分片模式至少需要 1 个分片项',
  'Connector 令牌无效',
  '适配器未验证，需先完成授权试点',
  '不能在同一批次混合派发模拟账号与真实账号',
  '不能在同一批次混合派发不同接入驱动的真实账号',
  '存在模拟与真实两类账号，请明确选择派发范围',
  '真实账号派发需要有效的人工确认令牌',
  '该任务不处于待核查状态',
  '必须由用户确认',
  'Cookie 内容不能为空',
  'Cookie 内容超出 32 KiB 限制',
  'JSON 格式 Cookie 解析失败',
  'Cookie 字段名或值为空',
  'Cookie 字段名包含非法字符',
  'Cookie 值包含非法控制字符',
  'Cookie 包含非法换行或控制字符',
  'Cookie Header 不能包含换行或控制字符',
  'Cookie Header 格式无效',
  '检测到多个冲突的 hatch_sess Cookie，请检查导入内容',
  '未找到有效的 hatch_sess 登录 Cookie（仅支持 muse.ai 域）',
  '代理地址不能为空',
  '代理地址包含非法字符',
  '代理地址格式无效，请使用 http:// 或 socks5://',
  '代理协议仅支持 http / https / socks5 / socks5h',
  '代理地址缺少主机名',
  'Clash 控制 API 仅支持 http/https',
  'Clash 订阅地址仅支持 http/https',
  '启用静态 IP 代理前请填写有效的静态代理地址',
  '启用 Clash 模式前请填写本机 Clash 代理端口地址',
  '尚未配置 Clash 本地代理端口地址',
  '尚未配置静态 IP 代理地址',
  '该账号正在后台续期中，请稍后再试',
  '该账号尚未通过独立浏览器登录，请先执行一次一键浏览器登录或手动导入 Cookie',
  '静默续期未获取到有效登录态（可能遇到验证码或已登出），请使用一键浏览器手动重登',
  '该投递尝试已触发发送，禁止自动重发，请等待对账或人工核查',
  '该账号需要重新登录后才能发送消息',
  '非法的媒体文件路径',
  '非法的浏览器预览参数',
  '分发 API Key 无效或未启用',
  'Base URL 仅允许 https 或本机回环 http 地址',
  '模型返回的任务拆解格式无效，请重试',
  '群聊名称不能为空',
  '群聊至少需要 2 名成员',
  '群聊最多支持 12 名成员',
  '群聊成员必须来自同一种接入驱动，不能混拉 mock / protocol / connector',
  '该群聊正在协同运行中，请稍候完成或先停止当前协作',
  '该群聊正在协同运行中，请先停止当前协作',
  '群聊已归档，请先恢复',
  '请选择该群聊中的成员',
  '只能重试失败的 Muse 回复',
  '该回复的发送者已不在群聊中',
  '未找到对应的用户消息，无法重试',
  '群内在线 Protocol 账号不足 2 个，无法一键互联',
  '未找到被提及的群成员',
  '请至少选择 2 个 Protocol 账号进行一键互联',
  '一键互联最多选择 20 个账号',
  '请提供邀请链接、邀请令牌或邀请 ID',
  '请提供邀请 ID',
  '请提供收件箱投递 ID',
  '请提供关系代际 ID',
  '请提供要断开的 Peer 标识',
  'Muse Network 未返回有效邀请',
  '对方账号未能接受邀请',
])
export async function createApp(options: Options & { serveWeb?: boolean }) {
  const app = Fastify({ logger: false, bodyLimit: 65536 })
  app.addContentTypeParser(
    'application/octet-stream',
    { parseAs: 'buffer', bodyLimit: uploadBodyLimit },
    (_req, body, done) => done(null, body),
  )
  const fleet = new Fleet(options)
  try {
    await fleet.start()
  } catch (e) {
    await fleet.close()
    throw e
  }
  const master = new Master(fleet)
  const clients = new Set<() => void>()
  app.addHook('preClose', async () => {
    for (const end of clients) end()
  })
  app.addHook('onClose', async () => fleet.close())
  app.setErrorHandler((error, req, reply) => {
    const message = error instanceof Error ? error.message : ''
    const statusCode = (error as { statusCode?: number }).statusCode
    const code = (error as { code?: string }).code
    if (error instanceof UploadError) return reply.code(error.status).send({ error: message })
    if (error instanceof HttpError) return reply.code(error.status).send({ error: message })
    if (message === 'Connector 令牌无效' || message === '分发 API Key 无效或未启用') {
      return reply.code(401).send({ error: message })
    }
    if (notFoundErrors.has(message)) {
      return reply.code(404).send({ error: message })
    }
    if (statusCode === 413 || code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      return reply.code(413).send({ error: '请求体超出大小限制' })
    }
    if (error instanceof VaultError) {
      return reply.code(error.status).send({ error: error.message, code: error.code })
    }
    if (error instanceof BridgeError) {
      const httpCode = error.code === 'AUTH_EXPIRED' ? 401 : error.code === 'RATE_LIMITED' ? 429 : 400
      return reply.code(httpCode).send({ error: error.message, code: error.code })
    }
    const validation = error instanceof z.ZodError
    const known =
      safeErrors.has(message) ||
      message.startsWith('模型请求失败') ||
      message.startsWith('拉取 Clash 订阅失败') ||
      message.startsWith('同时最多打开') ||
      message.startsWith('静默续期') ||
      message.startsWith('当前环境不支持浏览器静默续期')
    const client = validation || known || !!statusCode
    reply
      .code(client ? 400 : 500)
      .send({ error: known ? message : client ? '请求参数无效' : '操作失败，请检查服务或模型设置' })
  })
  app.addHook('onRequest', async (req, reply) => {
    const { host, origin } = req.headers
    if (
      !host ||
      !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host) ||
      (origin && origin !== 'http://' + host && origin !== 'https://' + host)
    ) {
      return reply.code(403).send({ error: '仅允许本机同源请求' })
    }
    if (req.url.startsWith('/api/')) {
      reply.header('Cache-Control', 'no-store')
      const allowEmptyPost =
        /^\/api\/connector\/[^/]+\/(?:pull-task|heartbeat)(?:\?|$)/.test(req.url) ||
        /^\/api\/connector\/batch-tokens(?:\?|$)/.test(req.url) ||
        /^\/api\/accounts\/[^/]+\/connector\/cancel(?:\?|$)/.test(req.url) ||
        /^\/api\/accounts\/[^/]+\/protocol\/connectors\/[^/]+\/(?:connect|reconnect|disconnect)(?:\?|$)/.test(
          req.url,
        ) ||
        /^\/api\/groups\/[^/]+\/(?:abort|clone|sessions\/reset|messages\/[^/]+\/retry|auto-mesh)(?:\?|$)/.test(req.url) ||
        /^\/api\/accounts\/[^/]+\/protocol\/peers\/(?:invite|accept-invite|disconnect)(?:\?|$)/.test(
          req.url,
        ) ||
        /^\/api\/accounts\/[^/]+\/protocol\/peers\/inbox\/[^/]+\/(?:accept|decline)(?:\?|$)/.test(
          req.url,
        ) ||
        /^\/api\/accounts\/[^/]+\/protocol\/peers\/requests\/[^/]+\/confirm(?:\?|$)/.test(req.url)
      const binaryUpload =
        req.method === 'POST' &&
        req.routeOptions.url === '/api/uploads' &&
        req.headers['content-type']?.split(';')[0].trim().toLowerCase() === 'application/octet-stream'
      const hasBody =
        (req.headers['content-length'] && req.headers['content-length'] !== '0') ||
        Boolean(req.headers['transfer-encoding'])
      if (
        ['POST', 'PUT', 'PATCH'].includes(req.method) &&
        !(allowEmptyPost && !hasBody) &&
        !binaryUpload &&
        !req.headers['content-type']?.startsWith('application/json')
      )
        return reply.code(415).send({ error: '请使用 JSON' })
    }
  })
  app.get('/api/events', (req, reply) => {
    reply.hijack()
    const res = reply.raw
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    const end = () => res.end()
    clients.add(end)
    const unsubscribe = fleet.hub.subscribe((event) => {
      if (res.writableLength > 1024 * 1024) return end()
      res.write('data: ' + JSON.stringify(event) + '\n\n')
    })
    res.once('close', () => {
      clients.delete(end)
      unsubscribe()
    })
  })
  app.post('/api/uploads', { bodyLimit: uploadBodyLimit }, (req) => {
    if (Buffer.isBuffer(req.body)) {
      return fleet.uploads.saveBuffer(
        decodeHeader(req.headers['x-filename']),
        decodeHeader(req.headers['x-mime-type']),
        req.body,
      )
    }
    const { filename, mimeType, dataBase64 } = UploadJsonRequest.parse(req.body)
    return fleet.uploads.saveBase64(filename, mimeType, dataBase64)
  })
  app.get('/api/uploads', async () => fleet.uploads.list())
  app.get('/api/uploads/:id/content', (req, reply) => {
    const [item] = fleet.uploads.resolveMany([key.parse(req.params).id])
    const inline =
      !/\.(svgz?|html?|xhtml)$/i.test(item.filename) &&
      ((item.mimeType.startsWith('image/') && !item.mimeType.includes('svg')) ||
        /^(audio|video)\//.test(item.mimeType) ||
        item.mimeType === 'application/pdf')
    const encoded = encodeURIComponent(item.filename).replace(
      /['()*]/g,
      (c) => '%' + c.charCodeAt(0).toString(16),
    )
    reply.header('X-Content-Type-Options', 'nosniff')
    reply.header('Content-Security-Policy', "sandbox; default-src 'none'")
    reply.header('Cache-Control', 'private, max-age=3600')
    reply.header('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encoded}`)
    reply.type(item.mimeType)
    return reply.send(createReadStream(item.localPath))
  })
  app.delete('/api/uploads/:id', async (req) => {
    await fleet.uploads.remove(key.parse(req.params).id)
    return { ok: true }
  })
  app.get('/api/accounts', async () => fleet.accounts())
  app.post('/api/accounts', (req) => fleet.create(CreateAccount.parse(req.body)))
  app.post('/api/accounts/clear-mock', () => fleet.clearMockAccounts())
  app.patch('/api/accounts/:id', (req) => fleet.tag(key.parse(req.params).id, Tags.parse(req.body).tags))
  app.delete('/api/accounts/:id', (req) => fleet.removeAccount(key.parse(req.params).id))
  app.post('/api/accounts/:id/reauth', (req) => fleet.reauth(key.parse(req.params).id))
  app.post('/api/accounts/:id/restore-auth', (req) => fleet.restoreAuth(key.parse(req.params).id))
  app.post('/api/accounts/:id/reconcile', async (req) => {
    const id = key.parse(req.params).id
    await fleet.reconcile(id)
    return fleet.registry.get(id)
  })
  app.post('/api/accounts/:id/connector-token', (req) =>
    fleet.issueConnectorToken(key.parse(req.params).id),
  )
  app.delete('/api/accounts/:id/connector-token', (req) =>
    fleet.revokeConnectorToken(key.parse(req.params).id),
  )
  app.get('/api/accounts/:id/connector/info', (req) =>
    fleet.connectorInfo(key.parse(req.params).id),
  )
  app.post('/api/accounts/:id/connector/cancel', (req) => {
    const id = key.parse(req.params).id
    const body = cancelConnectorBody.parse(req.body ?? {})
    return fleet.cancelConnectorTask(id, body.taskId)
  })
  app.post('/api/connector/batch-tokens', (req) =>
    fleet.batchConnectorTokens(ConnectorBatchTokensRequest.parse(req.body ?? {})),
  )
  app.get('/api/accounts/:id/protocol', (req) => fleet.protocolInfo(key.parse(req.params).id))
  app.post('/api/accounts/:id/protocol/cookie', { bodyLimit: 128 * 1024 }, (req) =>
    fleet.importMuseCookie(key.parse(req.params).id, ImportMuseCookie.parse(req.body)),
  )
  app.put('/api/accounts/:id/protocol/proxy', (req) =>
    fleet.updateAccountProxy(key.parse(req.params).id, AccountProxyUpdate.parse(req.body)),
  )
  app.post('/api/accounts/:id/protocol/login/start', (req) =>
    fleet.startBrowserLogin(key.parse(req.params).id, StartBrowserLogin.parse(req.body ?? {}).browser),
  )
  app.post('/api/accounts/:id/protocol/login/cancel', (req) =>
    fleet.cancelBrowserLogin(key.parse(req.params).id),
  )
  app.post('/api/accounts/:id/protocol/refresh', (req) =>
    fleet.refreshProtocolAuth(key.parse(req.params).id),
  )
  app.get('/api/accounts/:id/protocol/sessions', (req, reply) =>
    timed(reply, () =>
      fleet.protocolSessions(key.parse(req.params).id, chatQuery.parse(req.query).mode),
    ),
  )
  app.get('/api/accounts/:id/protocol/chat/bootstrap', (req, reply) => {
    const { sessionId, limit } = chatQuery.parse(req.query)
    return timed(reply, () =>
      fleet.protocolChatBootstrap(key.parse(req.params).id, sessionId || undefined, limit),
    )
  })
  app.get('/api/accounts/:id/protocol/chat', (req, reply) => {
    const { sessionId, limit, beforeSeq, mode } = chatQuery.parse(req.query)
    return timed(reply, () =>
      fleet.protocolChatHistory(
        key.parse(req.params).id,
        sessionId || undefined,
        limit,
        beforeSeq,
        mode,
      ),
    )
  })
  for (const path of ['/api/accounts/:id/protocol/chat', '/api/accounts/:id/protocol/chat/send']) {
    app.post(path, (req) => fleet.sendProtocolChat(key.parse(req.params).id, ProtocolSendChat.parse(req.body)))
  }
  app.post('/api/accounts/:id/protocol/chat/cancel', (req) => {
    const body = ProtocolCancelChat.parse(req.body ?? {})
    return fleet.protocolCancelChat(key.parse(req.params).id, body.sessionId)
  })
  app.get('/api/accounts/:id/protocol/media', async (req, reply) => {
    const id = key.parse(req.params).id
    const q = req.query as { path?: string; mime?: string; download?: string }
    const refPath = String(q?.path ?? '').trim()
    const { buffer, mime } = await timed(reply, () => fleet.protocolMedia(id, refPath, q?.mime))
    reply.header('Cache-Control', 'private, max-age=3600')
    const total = buffer.byteLength
    reply.header('X-Content-Type-Options', 'nosniff')
    reply.header('Content-Security-Policy', 'sandbox')
    reply.header('Accept-Ranges', 'bytes')
    if (q?.download === '1') {
      const filename = refPath.split('/').pop()?.replace(/[^\w.\-\u4e00-\u9fa5]/g, '_') || 'artifact'
      reply.header('Content-Disposition', `attachment; filename="${filename}"`)
    }
    const range = req.headers.range
    if (range && range.startsWith('bytes=')) {
      const [rawStart, rawEnd] = range.slice(6).split('-')
      const start = Math.max(0, Number.parseInt(rawStart, 10) || 0)
      const end = Math.min(total - 1, rawEnd ? Number.parseInt(rawEnd, 10) : total - 1)
      if (start <= end && start < total) {
        const chunk = buffer.subarray(start, end + 1)
        reply.code(206)
        reply.header('Content-Range', `bytes ${start}-${end}/${total}`)
        reply.header('Content-Length', chunk.byteLength)
        reply.type(mime)
        return reply.send(chunk)
      }
    }
    reply.header('Content-Length', total)
    reply.type(mime)
    return reply.send(buffer)
  })
  app.get('/api/accounts/:id/protocol/browser', async (req) => ({
    tasks: await fleet.protocolBrowserTasks(key.parse(req.params).id),
  }))
  app.get('/api/accounts/:id/protocol/browser/preview', async (req, reply) => {
    const id = key.parse(req.params).id
    const q = req.query as { taskId?: string; sha?: string }
    const { buffer, mime } = await fleet.protocolBrowserPreview(
      id,
      String(q?.taskId ?? ''),
      String(q?.sha ?? ''),
    )
    reply.header('X-Content-Type-Options', 'nosniff')
    reply.header('Cache-Control', 'private, max-age=300')
    reply.type(mime)
    return reply.send(buffer)
  })
  app.get('/api/accounts/:id/protocol/connectors', (req, reply) => {
    const id = key.parse(req.params).id
    const { mode } = chatQuery.parse(req.query)
    return timed(reply, () => fleet.protocolConnectors(id, mode))
  })
  app.get('/api/accounts/:id/protocol/connectors/:connectorId', (req) => {
    const p = connectorItemParams.parse(req.params)
    return fleet.protocolConnectorDetail(p.id, p.connectorId)
  })
  app.post('/api/accounts/:id/protocol/connectors/:connectorId/connect', (req) => {
    const p = connectorItemParams.parse(req.params)
    return fleet.protocolConnectConnector(
      p.id,
      p.connectorId,
      ProtocolConnectorConnectRequest.parse(req.body ?? {}),
    )
  })
  app.post('/api/accounts/:id/protocol/connectors/:connectorId/reconnect', (req) => {
    const p = connectorItemParams.parse(req.params)
    return fleet.protocolReconnectConnector(
      p.id,
      p.connectorId,
      ProtocolConnectorReconnectRequest.parse(req.body ?? {}),
    )
  })
  app.post('/api/accounts/:id/protocol/connectors/:connectorId/disconnect', (req) => {
    const p = connectorItemParams.parse(req.params)
    return fleet.protocolDisconnectConnector(
      p.id,
      p.connectorId,
      ProtocolConnectorDisconnectRequest.parse(req.body ?? {}),
    )
  })
  app.get('/api/accounts/:id/protocol/custom-connectors', (req) =>
    fleet.protocolCustomConnectors(key.parse(req.params).id),
  )
  app.post('/api/accounts/:id/protocol/custom-connectors', (req) =>
    fleet.protocolRegisterCustomConnector(
      key.parse(req.params).id,
      ProtocolCustomConnectorRegisterRequest.parse(req.body ?? {}),
    ),
  )
  app.delete('/api/accounts/:id/protocol/custom-connectors/:connectorId', (req) => {
    const p = connectorItemParams.parse(req.params)
    return fleet.protocolDeleteCustomConnector(p.id, p.connectorId)
  })
  /* -------------------------------------------------------------------------- *
   * Phase H — Multi-Muse Squad Group Chat ("拉群干活")
   * -------------------------------------------------------------------------- */
  app.get('/api/groups', () => fleet.groups.listGroups())
  app.post('/api/groups', (req) =>
    fleet.groups.createGroup(CreateMuseGroupRequest.parse(req.body)),
  )
  app.get('/api/groups/:id', (req) => fleet.groups.getGroup(key.parse(req.params).id))
  app.patch('/api/groups/:id', (req) =>
    fleet.groups.updateGroup(
      key.parse(req.params).id,
      UpdateMuseGroupRequest.parse(req.body ?? {}),
    ),
  )
  app.delete('/api/groups/:id', (req) => fleet.groups.deleteGroup(key.parse(req.params).id))
  app.post('/api/groups/:id/clone', (req) =>
    fleet.groups.cloneGroup(key.parse(req.params).id, CloneMuseGroupRequest.parse(req.body ?? {})),
  )
  app.post('/api/groups/:id/sessions/reset', (req) =>
    fleet.groups.resetSessions(key.parse(req.params).id, ResetGroupSessionsRequest.parse(req.body ?? {})),
  )
  app.get('/api/groups/:id/peers', (req) => fleet.groups.getGroupPeersMatrix(key.parse(req.params).id))
  app.post('/api/groups/:id/auto-mesh', (req) => fleet.groups.autoMeshGroupPeers(key.parse(req.params).id))
  app.post('/api/groups/:id/messages/:messageId/retry', (req) => {
    const { id, messageId } = groupMessageParams.parse(req.params)
    return fleet.groups.retryMessage(id, messageId)
  })
  app.delete('/api/groups/:id/messages', (req) =>
    fleet.groups.clearMessages(key.parse(req.params).id, {
      resetSessions: clearGroupQuery.parse(req.query ?? {}).resetSessions === 'true',
    }),
  )
  app.get('/api/groups/:id/messages', (req) =>
    fleet.groups.listMessages(
      key.parse(req.params).id,
      groupMessagesQuery.parse(req.query ?? {}),
    ),
  )
  app.post('/api/groups/:id/messages', (req) =>
    fleet.groups.sendMessage(
      key.parse(req.params).id,
      SendGroupMessageRequest.parse(req.body),
    ),
  )
  app.post('/api/groups/:id/abort', (req) => fleet.groups.abortRun(key.parse(req.params).id))
  app.get('/api/groups/:id/export', (req, reply) => {
    const id = key.parse(req.params).id
    const markdown = fleet.groups.exportMarkdown(id)
    return reply
      .type('text/markdown; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="muse-group-${id}.md"`)
      .send(markdown)
  })
  /* -------------------------------------------------------------------------- *
   * Phase H — Native Muse Network (`peers.*`) & fleet Auto-Mesh
   * -------------------------------------------------------------------------- */
  app.get('/api/accounts/:id/protocol/peers', (req) =>
    fleet.protocolPeersOverview(key.parse(req.params).id),
  )
  app.post('/api/accounts/:id/protocol/peers/invite', (req) =>
    fleet.protocolCreatePeerInvite(
      key.parse(req.params).id,
      PeerCreateInviteRequest.parse(req.body ?? {}),
    ),
  )
  app.post('/api/accounts/:id/protocol/peers/accept-invite', (req) =>
    fleet.protocolAcceptPeerInvite(
      key.parse(req.params).id,
      PeerAcceptInviteRequest.parse(req.body ?? {}),
    ),
  )
  app.post('/api/accounts/:id/protocol/peers/inbox/:deliveryId/accept', (req) => {
    const p = peerInboxParams.parse(req.params)
    return fleet.protocolAcceptPeerInbox(p.id, p.deliveryId)
  })
  app.post('/api/accounts/:id/protocol/peers/inbox/:deliveryId/decline', (req) => {
    const p = peerInboxParams.parse(req.params)
    return fleet.protocolDeclinePeerInbox(p.id, p.deliveryId)
  })
  app.post('/api/accounts/:id/protocol/peers/requests/:genId/confirm', (req) => {
    const p = peerRequestParams.parse(req.params)
    return fleet.protocolConfirmPeerRequest(p.id, p.genId)
  })
  app.post('/api/accounts/:id/protocol/peers/disconnect', (req) =>
    fleet.protocolDisconnectPeer(
      key.parse(req.params).id,
      PeerDisconnectRequest.parse(req.body ?? {}),
    ),
  )
  app.post('/api/protocol/peers/auto-mesh', (req) => {
    const body = PeerAutoMeshRequest.parse(req.body)
    return fleet.autoMeshPeers(body.accountIds)
  })
  app.post('/api/connector/:id/pull-task', async (req) => {
    const id = key.parse(req.params).id
    const { waitSec } = ConnectorPullQuery.parse(req.query ?? {})
    const controller = new AbortController()
    const onClose = () => controller.abort()
    req.raw.once('close', onClose)
    try {
      return await fleet.connectorPull(id, req.headers.authorization, waitSec, controller.signal)
    } finally {
      req.raw.off('close', onClose)
    }
  })
  app.post('/api/connector/:id/heartbeat', { bodyLimit: 512 * 1024 }, (req) =>
    fleet.connectorHeartbeat(
      key.parse(req.params).id,
      req.headers.authorization,
      ConnectorHeartbeatRequest.parse(req.body ?? {}),
    ),
  )
  app.get('/api/connector/:id/attachments/:uploadId', async (req, reply) => {
    const params = attachmentParams.parse(req.params)
    const item = await fleet.connectorAttachment(
      params.id,
      req.headers.authorization,
      params.uploadId,
    )
    const encoded = encodeURIComponent(item.filename).replace(
      /['()*]/g,
      (c) => '%' + c.charCodeAt(0).toString(16),
    )
    reply.header('X-Content-Type-Options', 'nosniff')
    reply.header('Content-Security-Policy', "sandbox; default-src 'none'")
    reply.header('Content-Disposition', `attachment; filename*=UTF-8''${encoded}`)
    reply.header('Content-Length', item.size)
    reply.type(item.mimeType)
    return reply.send(createReadStream(item.localPath))
  })
  app.post('/api/connector/:id/report', { bodyLimit: 512 * 1024 }, (req) =>
    fleet.connectorReport(
      key.parse(req.params).id,
      req.headers.authorization,
      ConnectorReport.parse(req.body),
    ),
  )
  app.get('/api/accounts/:id/events', async (req) =>
    fleet.activity.timeline(key.parse(req.params).id, query.parse(req.query).date),
  )
  app.get('/api/events/recent', async (req) => {
    const limit = Number((req.query as { limit?: string })?.limit ?? 25)
    return fleet.recentEvents(Number.isFinite(limit) ? limit : 25)
  })
  app.get('/api/schedules', async () => fleet.scheduler.list())
  app.post('/api/schedules', (req) => fleet.scheduler.create(CreateSchedule.parse(req.body)))
  app.patch('/api/schedules/:id', (req) =>
    fleet.scheduler.update(key.parse(req.params).id, UpdateSchedule.parse(req.body)),
  )
  app.delete('/api/schedules/:id', (req) => fleet.scheduler.remove(key.parse(req.params).id))
  app.post('/api/schedules/:id/run', (req) => fleet.scheduler.runNow(key.parse(req.params).id))
  app.get('/api/batches', async () => fleet.dispatch.list().filter((b) => b.status === 'dispatched'))
  app.post('/api/batches/plan', (req) => {
    const body = PlanBatchRequest.parse(req.body)
    return master.reports.llm.planBatch(body.goal, body.maxShards)
  })
  app.post('/api/batches/preview', { bodyLimit: 512 * 1024 }, (req) =>
    fleet.dispatch.previewBatch(PreviewRequest.parse(req.body)),
  )
  app.post('/api/batches/dispatch', (req) => {
    const body = ConfirmBatch.parse(req.body)
    return fleet.dispatch.dispatchBatch(body.batchId, body.confirmToken)
  })
  app.post('/api/dispatch/submit', { bodyLimit: 512 * 1024 }, (req) => {
    const xKey = req.headers['x-muse-api-key']
    return fleet.submitExternalDispatch(
      req.headers.authorization,
      Array.isArray(xKey) ? xKey[0] : xKey,
      DispatchSubmitRequest.parse(req.body),
    )
  })
  app.get('/api/batches/:id', async (req) => master.reports.status(key.parse(req.params).id))
  app.post('/api/batches/:id/summary', (req) => master.reports.summarize(key.parse(req.params).id))
  app.post('/api/batches/:id/followup', (req) =>
    master.reports.suggestFollowUp(key.parse(req.params).id),
  )
  app.get('/api/tasks/:id', async (req) => master.reports.task(key.parse(req.params).id))
  app.post('/api/tasks/:id/confirm-absent', (req) =>
    fleet.dispatch.confirmAbsent(key.parse(req.params).id),
  )
  app.get('/api/activity', async (req) => fleet.activity.read(query.parse(req.query).date))
  app.post('/api/activity/rebuild', (req) => fleet.activity.rebuild(query.parse(req.body).date))
  app.get('/api/approvals', async () => fleet.approvals())
  app.post('/api/mock/approvals/:id', (req) =>
    fleet.decide(key.parse(req.params).id, Decision.parse(req.body).decision),
  )
  app.get('/api/system/capabilities', () => fleet.getSystemCapabilities())
  app.get('/api/settings', async () => fleet.prefs.value)
  app.put('/api/settings', async (req) => {
    const value = await fleet.prefs.save(UpdateSettings.parse(req.body))
    fleet.hub.emit({ type: 'refresh', resource: 'settings' })
    return value
  })
  app.post('/api/settings/llm/test', (req) =>
    master.reports.llm.testConnection(LlmTestRequest.parse(req.body ?? {})),
  )
  app.post('/api/settings/llm/models', (req) =>
    master.reports.llm.listModels(LlmModelsRequest.parse(req.body ?? {})),
  )
  app.get('/api/settings/dispatch-api', () => fleet.dispatchApiStatus())
  app.post('/api/settings/dispatch-api/token', () => fleet.issueDispatchApiKey())
  app.delete('/api/settings/dispatch-api/token', () => fleet.revokeDispatchApiKey())
  app.get('/api/settings/proxy', async () => fleet.proxyPrefs.value)
  app.put('/api/settings/proxy', async (req) => {
    const value = await fleet.proxyPrefs.save(UpdateProxySettings.parse(req.body))
    fleet.hub.emit({ type: 'refresh', resource: 'settings' })
    return value
  })
  app.post('/api/settings/proxy/test', (req) =>
    fleet.protocol.testProxy(ProxyTestRequest.parse(req.body ?? {})),
  )
  app.post('/api/settings/proxy/clash/parse', async (req) => {
    const body = ClashSubscriptionParseRequest.parse(req.body ?? {})
    const subUrl = body.subscriptionUrl ?? (await fleet.proxyPrefs.getClashSubscriptionUrl())
    const secret = await fleet.proxyPrefs.getClashSecret()
    return parseClashSubscription(subUrl, fleet.proxyPrefs.value.clashApiUrl, secret)
  })
  const promptBody = { bodyLimit: 256 * 1024 }
  app.get('/api/prompts', () => fleet.prompts.list())
  app.post('/api/prompts', promptBody, (req) => {
    const template = fleet.prompts.create(CreatePromptTemplate.parse(req.body))
    fleet.hub.emit({ type: 'refresh', resource: 'prompts' })
    return template
  })
  app.patch('/api/prompts/:id', promptBody, (req) => {
    const template = fleet.prompts.update(key.parse(req.params).id, UpdatePromptTemplate.parse(req.body))
    fleet.hub.emit({ type: 'refresh', resource: 'prompts' })
    return template
  })
  app.delete('/api/prompts/:id', (req) => {
    fleet.prompts.remove(key.parse(req.params).id)
    fleet.hub.emit({ type: 'refresh', resource: 'prompts' })
    return { ok: true }
  })
  app.post('/api/prompts/:id/preview-inject', promptBody, (req) =>
    fleet.previewPromptInjection({
      ...InjectPromptRequest.parse(req.body ?? {}),
      templateId: key.parse(req.params).id,
    }),
  )
  app.post('/api/accounts/:id/protocol/inject', promptBody, (req) =>
    fleet.injectPromptToAccount(key.parse(req.params).id, InjectPromptRequest.parse(req.body ?? {})),
  )
  app.get('/api/skills', () => fleet.skills.list())
  app.post('/api/skills', promptBody, (req) => {
    const skill = fleet.skills.create(CreateAgentSkill.parse(req.body))
    fleet.hub.emit({ type: 'refresh', resource: 'skills' })
    return skill
  })
  app.patch('/api/skills/:id', promptBody, (req) => {
    const skill = fleet.skills.update(key.parse(req.params).id, UpdateAgentSkill.parse(req.body))
    fleet.hub.emit({ type: 'refresh', resource: 'skills' })
    return skill
  })
  app.delete('/api/skills/:id', (req) => {
    fleet.skills.remove(key.parse(req.params).id)
    fleet.hub.emit({ type: 'refresh', resource: 'skills' })
    return { ok: true }
  })
  const sessions = fleet.agentSessions
  app.get('/api/agent/sessions', () => sessions.listSessions())
  app.post('/api/agent/sessions', (req) =>
    sessions.createSession(CreateAgentSession.parse(req.body ?? {}).title),
  )
  app.get('/api/agent/sessions/:id/tree', (req) => sessions.getTree(key.parse(req.params).id))
  app.patch('/api/agent/sessions/:id', (req) =>
    sessions.updateSession(key.parse(req.params).id, UpdateAgentSession.parse(req.body ?? {})),
  )
  app.delete('/api/agent/sessions/:id', (req) => {
    sessions.deleteSession(key.parse(req.params).id)
    return { ok: true }
  })
  app.post('/api/agent/sessions/:id/steer', (req) => {
    const pendingSteering = sessions.pushSteering(
      key.parse(req.params).id,
      SteerRequest.parse(req.body).note,
    )
    return { ok: true, pendingSteering }
  })
  app.post('/api/agent/sessions/:id/compact', (req) => master.compactSession(key.parse(req.params).id))
  app.get('/api/agent/sessions/:id/export', (req, reply) => {
    const id = key.parse(req.params).id
    const markdown = sessions.exportMarkdown(id)
    return reply
      .type('text/markdown; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="muse-${id}.md"`)
      .send(markdown)
  })
  app.post('/api/agent/chat', promptBody, (req) => {
    const { message, batchId, history, ...options } = ChatRequest.parse(req.body)
    return master.chat(message, batchId, history, { ...options, persist: true })
  })
  app.post('/api/tools/:id', (req) => master.call(key.parse(req.params).id, req.body, { fromMcp: true }))
  const root = fileURLToPath(new URL('../../../web/dist/', import.meta.url))
  if (options.serveWeb && existsSync(root)) await app.register(staticPlugin, { root })
  return { app, fleet, master }
}
