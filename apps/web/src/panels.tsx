import { useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import type {
  Account,
  AgentNode,
  AgentSession,
  AgentSkill,
  AgentTreeResponse,
  BatchPreview,
  ChatResponse,
  ClashSubscriptionParseResult,
  CompactSessionResponse,
  DispatchApiStatus,
  DispatchApiTokenResponse,
  DispatchStrategy,
  DriverKind,
  LlmModelsResult,
  LlmTestResult,
  PlanBatchResult,
  PromptTemplate,
  ProxyMode,
  ProxySettings,
  ProxyTestResult,
  Settings,
  SystemCapabilities,
} from '@muse/shared'
import {
  api,
  AttachmentStrip,
  client,
  clipboardFiles,
  Evidence,
  groupLabel,
  Meter,
  MuseAvatar,
  Overlay,
  primaryGroup,
  UiIcon,
  useAttachments,
  useData,
  useFleet,
  type BatchDraft,
} from './common'
import { listGroups, type PhaseIGroup } from './api'
import { DRIVER_META, groupKeys, groupSearchHaystack } from './groupModel'

export function Preview({ plan, done }: { plan: BatchPreview; done?: () => void }) {
  const { accounts, openBatch, now } = useFleet()
  const dispatch = useMutation({
    mutationFn: () =>
      api<BatchPreview>('batches/dispatch', {
        batchId: plan.id,
        confirmed: true,
        ...(plan.confirmToken ? { confirmToken: plan.confirmToken } : {}),
      }),
    onSuccess: (b) => {
      void client.invalidateQueries({ queryKey: ['batches'] })
      done?.()
      openBatch(b.id)
    },
  })
  const isReal = plan.driver && plan.driver !== 'mock'
  const driverLabel =
    plan.driver === 'protocol'
      ? '真实直连 Muse'
      : plan.driver === 'connector'
        ? '真实 Connector'
        : '本地模拟'
  return (
    <div className="well space-y-2.5">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2">
          <b className="text-[var(--ink)]">派发预览 · {plan.targets.length} 个账号</b>
          {plan.driver && (
            <span className={'rail-tag ' + (isReal ? 'warn' : '')}>{driverLabel}</span>
          )}
        </div>
        <small>{plan.route}</small>
      </div>
      <p className="text-[var(--ink)]">{plan.instruction}</p>
      {plan.attachments?.length ? (
        <div className="space-y-1.5">
          <small className="block text-[var(--ink-secondary)]">
            附带 {plan.attachments.length} 个多媒体附件
          </small>
          <AttachmentStrip attachments={plan.attachments} label="批次附带附件" />
        </div>
      ) : null}
      {plan.assignments?.length ? (
        <div className="space-y-1.5 max-h-44 overflow-auto pt-1">
          {plan.assignments.map((a) => {
            const acc = accounts.find((x) => x.accountId === a.accountId)
            return (
              <div
                key={a.accountId}
                className="flex items-start gap-2 px-2 py-1.5 rounded bg-[var(--surface-raised)] border border-[var(--hairline)] text-xs"
              >
                {acc && <MuseAvatar account={acc} now={now} size={18} />}
                <strong className="shrink-0 text-[var(--ink)]">{acc?.name ?? a.accountId}</strong>
                <span className="text-[var(--ink-secondary)] truncate">{a.instruction}</span>
              </div>
            )
          })}
        </div>
      ) : (
        <div className="flex flex-wrap gap-1.5 max-h-36 overflow-auto pt-1">
          {plan.targets.map((id) => {
            const acc = accounts.find((a) => a.accountId === id)
            return (
              <span
                key={id}
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[var(--surface-raised)] border border-[var(--hairline)] text-xs"
              >
                {acc && <MuseAvatar account={acc} now={now} size={18} />}
                {acc?.name ?? id}
              </span>
            )
          })}
        </div>
      )}
      <button
        className="primary w-full"
        disabled={dispatch.isPending || dispatch.isSuccess}
        onClick={() => dispatch.mutate()}
      >
        <UiIcon icon="lucide:check" size={14} />
        {dispatch.isSuccess ? '已派发' : '确认派发'}
      </button>
    </div>
  )
}

export function NewBatch({ draft, close }: { draft?: BatchDraft; close: () => void }) {
  const { accounts, now, notify } = useFleet()
  const presentDrivers = [...new Set(accounts.map((a) => a.driver))]
  const mixedDrivers = presentDrivers.length > 1
  const [strategy, setStrategy] = useState<DispatchStrategy>(draft?.strategy ?? 'broadcast')
  const [driverScope, setDriverScope] = useState<DriverKind>(() => {
    if (accounts.some((a) => a.driver === 'protocol' && a.connection === 'online')) return 'protocol'
    if (accounts.some((a) => a.driver === 'connector' && a.connection === 'online')) return 'connector'
    return presentDrivers[0] ?? 'mock'
  })
  const [tag, setTag] = useState(draft?.tag ?? '')
  const [accountIds, setAccountIds] = useState<string[] | undefined>(draft?.accountIds)
  const [instruction, setInstruction] = useState(draft?.instruction ?? '')
  const [itemsText, setItemsText] = useState((draft?.items ?? []).join('\n'))
  const [limit, setLimit] = useState(draft?.limit ? String(draft.limit) : '')
  const { attachments, uploading, addFiles, removeAttachment, clearAttachments } =
    useAttachments(notify)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const handleClose = () => {
    clearAttachments()
    close()
  }

  const parsedItems = itemsText
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)

  const aiPlan = useMutation({
    mutationFn: () =>
      api<PlanBatchResult>('batches/plan', {
        goal: instruction,
        maxShards: Math.max(2, Math.min(50, accounts.length || 5)),
      }),
    onSuccess: (res) => {
      setStrategy(res.strategy)
      setInstruction(res.instruction)
      if (res.items.length > 0) setItemsText(res.items.join('\n'))
      notify(res.reasoning)
    },
  })

  const preview = useMutation({
    mutationFn: () => {
      const lim = Number(limit)
      return api<BatchPreview>('batches/preview', {
        instruction,
        strategy,
        ...(accountIds?.length
          ? { accountIds }
          : { tag, ...(mixedDrivers ? { driver: driverScope } : {}) }),
        ...(strategy === 'shard' ? { items: parsedItems } : {}),
        ...(Number.isInteger(lim) && lim > 0 ? { limit: lim } : {}),
        ...(attachments.length ? { attachmentIds: attachments.map((a) => a.id) } : {}),
      })
    },
  })
  return (
    <Overlay title="新建批次" subtitle="支持广播、分片并发 (Map-Reduce) 与负载均衡路由" close={handleClose}>
      {preview.data ? (
        <>
          <Preview
            plan={
              preview.data.attachments?.length || !attachments.length
                ? preview.data
                : { ...preview.data, attachments }
            }
            done={handleClose}
          />
          <button className="link mt-3" onClick={() => preview.reset()}>
            修改计划
          </button>
        </>
      ) : (
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault()
            preview.mutate()
          }}
        >
          <div>
            <small className="block mb-1.5">调度策略</small>
            <div className="mode-seg w-full">
              {(
                [
                  ['broadcast', '广播下发'],
                  ['shard', '分片并发'],
                  ['least_busy', '均衡挑单'],
                ] as const
              ).map(([k, label]) => (
                <button
                  type="button"
                  key={k}
                  className={'flex-1 ' + (strategy === k ? 'active' : '')}
                  onClick={() => setStrategy(k)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <label>
            <div className="flex items-center justify-between gap-2 mb-1">
              <span>
                {strategy === 'shard' ? '指令模板（可用 {{item}} 代表每份分片）' : '任务指令 / 总目标'}
              </span>
              <button
                type="button"
                className="tiny-btn"
                disabled={aiPlan.isPending || !instruction.trim()}
                onClick={() => aiPlan.mutate()}
                title="调用已配置的 AI 模型自动将总目标拆解为多号分片计划（仍需人工确认后派发）"
              >
                <UiIcon icon="lucide:sparkles" size={11} />
                {aiPlan.isPending ? '拆解中…' : 'AI 拆解分片'}
              </button>
            </div>
            <textarea
              required
              maxLength={4000}
              rows={3}
              value={instruction}
              placeholder={
                strategy === 'shard'
                  ? '例如：调研 {{item}} 的核心定价与功能亮点'
                  : '输入希望 Muse 完成的任务…（复杂目标可点右上角「AI 拆解分片」）'
              }
              onChange={(e) => setInstruction(e.target.value)}
              onPaste={(e) => {
                const files = clipboardFiles(e.clipboardData)
                if (files.length > 0) {
                  e.preventDefault()
                  void addFiles(files)
                }
              }}
            />
          </label>

          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <input
                ref={fileInputRef}
                type="file"
                multiple
                hidden
                aria-hidden="true"
                tabIndex={-1}
                accept="image/*,video/*,audio/*,.pdf,.zip,.txt,.md,.csv,.json,.doc,.docx,.xls,.xlsx,.ppt,.pptx,*"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const files = Array.from(e.target.files ?? [])
                  e.target.value = ''
                  if (files.length) void addFiles(files)
                }}
              />
              <button
                type="button"
                className="tiny-btn"
                disabled={uploading}
                aria-label="添加附件（图/文件/视频）"
                title="添加图片、PDF、压缩包或视频（单文件最大 50 MB，最多 6 个）"
                onClick={() => fileInputRef.current?.click()}
              >
                <UiIcon icon="lucide:paperclip" size={12} />
                添加附件（图/文件/视频）
              </button>
              <small className="text-[11px] text-[var(--ink-secondary)]">
                支持图片、PDF、压缩包、视频（≤50 MB，最多 6 个），将一并下发给目标真实 Muse
              </small>
              {uploading && (
                <span
                  role="status"
                  className="inline-flex items-center gap-1 text-[11px] text-[var(--ink-secondary)]"
                >
                  <UiIcon icon="lucide:loader-2" size={11} className="animate-spin" />
                  上传中…
                </span>
              )}
            </div>
            {attachments.length > 0 && (
              <AttachmentStrip
                attachments={attachments}
                onRemove={removeAttachment}
                label="批次附件"
              />
            )}
          </div>

          {strategy === 'shard' && (
            <label>
              分片清单（每行一项，已识别 {parsedItems.length} 项）
              <textarea
                required
                rows={4}
                value={itemsText}
                placeholder={'竞品 A\n竞品 B\n竞品 C'}
                onChange={(e) => setItemsText(e.target.value)}
              />
            </label>
          )}

          {accountIds?.length ? (
            <div className="well space-y-2">
              <div className="flex items-center justify-between">
                <strong className="text-xs text-[var(--ink)]">
                  已指定目标账号 ({accountIds.length})
                </strong>
                <button
                  type="button"
                  className="link text-xs"
                  onClick={() => setAccountIds(undefined)}
                >
                  改为按分组选择
                </button>
              </div>
              <div className="flex flex-wrap gap-1.5 max-h-28 overflow-auto">
                {accountIds.map((id) => {
                  const acc = accounts.find((a) => a.accountId === id)
                  return (
                    <span
                      key={id}
                      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[var(--surface-raised)] border border-[var(--hairline)] text-xs"
                    >
                      {acc && <MuseAvatar account={acc} now={now} size={18} />}
                      {acc?.name ?? id}
                    </span>
                  )
                })}
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              {mixedDrivers && (
                <div>
                  <small className="block mb-1.5">目标环境隔离（禁止混派真实与模拟账号）</small>
                  <div className="mode-seg w-full">
                    {presentDrivers.includes('protocol') && (
                      <button
                        type="button"
                        className={'flex-1 ' + (driverScope === 'protocol' ? 'active' : '')}
                        onClick={() => setDriverScope('protocol')}
                      >
                        真实直连 Muse
                      </button>
                    )}
                    {presentDrivers.includes('connector') && (
                      <button
                        type="button"
                        className={'flex-1 ' + (driverScope === 'connector' ? 'active' : '')}
                        onClick={() => setDriverScope('connector')}
                      >
                        Connector
                      </button>
                    )}
                    {presentDrivers.includes('mock') && (
                      <button
                        type="button"
                        className={'flex-1 ' + (driverScope === 'mock' ? 'active' : '')}
                        onClick={() => setDriverScope('mock')}
                      >
                        本地模拟
                      </button>
                    )}
                  </div>
                </div>
              )}
              <div className="grid grid-cols-2 gap-3">
                <label>
                  目标分组
                  <select value={tag} onChange={(e) => setTag(e.target.value)}>
                    <option value="">全部空闲账号</option>
                    {[...new Set(accounts.flatMap((a) => a.tags))].map((t) => (
                      <option key={t}>{t}</option>
                    ))}
                  </select>
                </label>
                <label>
                  账号数上限（留空不限）
                  <input
                    type="number"
                    min={1}
                    max={500}
                    placeholder={strategy === 'least_busy' ? '例如 10' : '不限'}
                    value={limit}
                    onChange={(e) => setLimit(e.target.value)}
                  />
                </label>
              </div>
            </div>
          )}
          <small className="block">
            仅选择在线且无受控任务的真实协议、Connector 或模拟账号（同一批次不可混派不同驱动）。预览后需手动确认。
          </small>
          <button
            className="primary w-full"
            disabled={
              preview.isPending ||
              uploading ||
              !instruction.trim() ||
              (strategy === 'shard' && parsedItems.length === 0)
            }
          >
            预览目标账号
            <UiIcon icon="lucide:arrow-right" size={14} />
          </button>
        </form>
      )}
    </Overlay>
  )
}

export function NewAccount({ close }: { close: () => void }) {
  const { notify, openAccount } = useFleet()
  const [name, setName] = useState('')
  const [driver, setDriver] = useState<DriverKind>('protocol')
  const [tagsText, setTagsText] = useState('调研组')

  const create = useMutation({
    mutationFn: () => {
      const tags = tagsText
        .split(/[,，\s]+/)
        .map((s) => s.trim())
        .filter(Boolean)
      return api<Account>('accounts', { name: name.trim(), driver, tags })
    },
    onSuccess: (created) => {
      void client.invalidateQueries({ queryKey: ['accounts'] })
      notify(
        created.driver === 'protocol'
          ? '已创建真实 Muse 账号，请在右侧抽屉完成浏览器登录或导入 Cookie'
          : '已新增 Muse 账号',
      )
      close()
      if (created.driver === 'protocol') openAccount(created.accountId)
    },
  })

  return (
    <Overlay title="新增 Muse 账号" subtitle="注册新节点并分配稳定工位与专属形象" close={close}>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault()
          create.mutate()
        }}
      >
        <label>
          账号名称
          <input
            required
            maxLength={60}
            placeholder="例如：Muse 01（真实号）"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label>
          接入驱动
          <select value={driver} onChange={(e) => setDriver(e.target.value as DriverKind)}>
            <option value="protocol">真实 Muse 直连（一键浏览器登录 / Cookie 导入）</option>
            <option value="mock">MockDriver（本地仿真测试）</option>
            <option value="connector">ConnectorDriver（外部拉取回调模式）</option>
          </select>
        </label>
        <label>
          分组标签（空格或逗号分隔）
          <input
            placeholder="调研组"
            value={tagsText}
            onChange={(e) => setTagsText(e.target.value)}
          />
        </label>
        <button className="primary w-full" disabled={create.isPending || !name.trim()}>
          <UiIcon icon="lucide:user-plus" size={14} />
          {driver === 'protocol' ? '创建并去登录 / 绑定' : '创建账号'}
        </button>
      </form>
    </Overlay>
  )
}

const LLM_PRESETS = [
  { label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', useProxy: true },
  { label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', useProxy: false },
  { label: '硅基流动', baseUrl: 'https://api.siliconflow.cn/v1', model: 'Qwen/Qwen2.5-72B-Instruct', useProxy: false },
  { label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4o-mini', useProxy: true },
  { label: '本地 Ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:14b', useProxy: false },
] as const

export function Preferences({ settings, close }: { settings: Settings; close: () => void }) {
  const [tab, setTab] = useState<'general' | 'proxy' | 'dispatch'>('general')
  const [form, set] = useState({ ...settings, useProxy: settings.useProxy ?? true })
  const [key, setKey] = useState('')
  const [llmTestRes, setLlmTestRes] = useState<LlmTestResult | null>(null)
  const [fetchedModels, setFetchedModels] = useState<string[]>([])
  const { notify } = useFleet()

  const { data: proxyData } = useData<ProxySettings>('settings/proxy')
  const { data: sysCaps } = useData<SystemCapabilities>('system/capabilities')
  const vaultLabel = sysCaps?.vault.label ?? '本机安全凭据库'
  const { data: dispatchApi, refetch: refetchDispatchApi } = useData<DispatchApiStatus>('settings/dispatch-api')
  const [issuedDispatchToken, setIssuedDispatchToken] = useState<DispatchApiTokenResponse | null>(null)
  const [proxyMode, setProxyMode] = useState<ProxyMode>('direct')
  const [clashProxyUrl, setClashProxyUrl] = useState('http://127.0.0.1:7897')
  const [clashSubscriptionUrl, setClashSubscriptionUrl] = useState('')
  const [clashApiUrl, setClashApiUrl] = useState('http://127.0.0.1:9090')
  const [clashSecret, setClashSecret] = useState('')
  const [clashGroup, setClashGroup] = useState('')
  const [clashNode, setClashNode] = useState('')
  const [staticProxyUrl, setStaticProxyUrl] = useState('')
  const [staticUser, setStaticUser] = useState('')
  const [staticPass, setStaticPass] = useState('')
  const [testResult, setTestResult] = useState<ProxyTestResult | null>(null)
  const [clashParsed, setClashParsed] = useState<ClashSubscriptionParseResult | null>(null)

  useEffect(() => {
    if (!proxyData) return
    setProxyMode(proxyData.mode)
    setClashProxyUrl(proxyData.clashProxyUrl || 'http://127.0.0.1:7897')
    setClashApiUrl(proxyData.clashApiUrl || 'http://127.0.0.1:9090')
    setClashGroup(proxyData.clashGroup || '')
    setClashNode(proxyData.clashNode || '')
  }, [proxyData])

  const save = useMutation({
    mutationFn: () => api<Settings>('settings', { ...form, apiKey: key || undefined }, 'PUT'),
    onSuccess: (value) => {
      client.setQueryData(['settings'], value)
      void client.invalidateQueries()
      close()
      notify('设置已保存')
    },
  })

  const testLlm = useMutation({
    mutationFn: () =>
      api<LlmTestResult>('settings/llm/test', {
        baseUrl: form.baseUrl,
        model: form.model,
        useProxy: form.useProxy,
        ...(key.trim() ? { apiKey: key.trim() } : {}),
      }),
    onSuccess: (res) => {
      setLlmTestRes(res)
      notify(res.ok ? `模型连通成功 (${res.latencyMs}ms)` : res.error || '模型测试失败')
    },
  })

  const fetchLlmModels = useMutation({
    mutationFn: () =>
      api<LlmModelsResult>('settings/llm/models', {
        baseUrl: form.baseUrl,
        useProxy: form.useProxy,
        ...(key.trim() ? { apiKey: key.trim() } : {}),
      }),
    onSuccess: (res) => {
      if (res.ok && res.models.length > 0) {
        setFetchedModels(res.models)
        notify(`已拉取 ${res.models.length} 个可用模型`)
      } else {
        notify(res.error || '未拉取到模型列表，请手动填写模型名')
      }
    },
  })

  const issueDispatchKey = useMutation({
    mutationFn: () => api<DispatchApiTokenResponse>('settings/dispatch-api/token', {}),
    onSuccess: (res) => {
      setIssuedDispatchToken(res)
      void refetchDispatchApi()
      notify('已签发任务分发 API Key（仅展示一次）')
    },
  })

  const revokeDispatchKey = useMutation({
    mutationFn: async () => {
      const res = await fetch('/api/settings/dispatch-api/token', { method: 'DELETE' })
      if (!res.ok) throw new Error('撤销失败')
      return res.json()
    },
    onSuccess: () => {
      setIssuedDispatchToken(null)
      void refetchDispatchApi()
      notify('已撤销外部任务分发 API Key')
    },
  })

  const saveProxy = useMutation({
    mutationFn: () =>
      api<ProxySettings>(
        'settings/proxy',
        {
          mode: proxyMode,
          clashProxyUrl,
          clashApiUrl,
          clashGroup,
          clashNode,
          ...(clashSubscriptionUrl.trim() ? { clashSubscriptionUrl: clashSubscriptionUrl.trim() } : {}),
          ...(clashSecret.trim() ? { clashSecret: clashSecret.trim() } : {}),
          ...(staticProxyUrl.trim() ? { staticProxyUrl: staticProxyUrl.trim() } : {}),
          ...(staticUser.trim() ? { staticProxyUsername: staticUser.trim() } : {}),
          ...(staticPass ? { staticProxyPassword: staticPass } : {}),
        },
        'PUT',
      ),
    onSuccess: (value) => {
      client.setQueryData(['settings/proxy'], value)
      setClashSubscriptionUrl('')
      setClashSecret('')
      setStaticProxyUrl('')
      setStaticUser('')
      setStaticPass('')
      notify('代理网络配置已加密保存')
    },
  })

  const testProxy = useMutation({
    mutationFn: () =>
      api<ProxyTestResult>('settings/proxy/test', {
        mode: proxyMode,
        ...(proxyMode === 'clash' && clashProxyUrl.trim() ? { proxyUrl: clashProxyUrl.trim() } : {}),
        ...(proxyMode === 'static' && staticProxyUrl.trim()
          ? {
              proxyUrl: staticProxyUrl.trim(),
              ...(staticUser.trim() ? { username: staticUser.trim() } : {}),
              ...(staticPass ? { password: staticPass } : {}),
            }
          : {}),
      }),
    onSuccess: (res) => {
      setTestResult(res)
      notify(res.ok ? `代理连通成功 (${res.latencyMs}ms)` : res.error || '代理连通测试失败')
    },
  })

  const parseClash = useMutation({
    mutationFn: () =>
      api<ClashSubscriptionParseResult>('settings/proxy/clash/parse', {
        ...(clashSubscriptionUrl.trim() ? { subscriptionUrl: clashSubscriptionUrl.trim() } : {}),
      }),
    onSuccess: (res) => {
      setClashParsed(res)
      notify(res.total > 0 ? `已解析 ${res.total} 个 Clash 节点` : res.hint)
    },
  })

  const origin = typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:4317'
  const sampleToken = issuedDispatchToken?.token ?? '<YOUR_DISPATCH_API_KEY>'
  const curlExample = `curl -X POST "${origin}/api/dispatch/submit" \\\n  -H "Content-Type: application/json" \\\n  -H "X-Muse-Api-Key: ${sampleToken}" \\\n  -d '{"driver":"protocol","strategy":"shard","instruction":"调研 {{item}} 的最新动态","items":["主题A","主题B"],"dryRun":false}'`
  const mcpConfigExample = JSON.stringify(
    {
      mcpServers: {
        'muse-fleet': {
          command: 'pnpm',
          args: ['mcp'],
        },
      },
    },
    null,
    2,
  )

  const copyText = (text: string, label: string) => {
    void navigator.clipboard
      ?.writeText(text)
      .then(() => notify(`已复制${label}`))
      .catch(() => notify('无法自动复制，请手动选择'))
  }

  return (
    <Overlay title="工作区设置" close={close}>
      <div className="drawer-tabs mb-4">
        <button type="button" className={tab === 'general' ? 'active' : ''} onClick={() => setTab('general')}>
          AI 模型与常规
        </button>
        <button type="button" className={tab === 'proxy' ? 'active' : ''} onClick={() => setTab('proxy')}>
          代理网络
        </button>
        <button type="button" className={tab === 'dispatch' ? 'active' : ''} onClick={() => setTab('dispatch')}>
          任务分发接口
        </button>
      </div>

      {tab === 'general' ? (
        <form
          className="space-y-3.5"
          onSubmit={(e) => {
            e.preventDefault()
            save.mutate()
          }}
        >
          <label>
            报告时区
            <input
              required
              value={form.timezone}
              onChange={(e) => set({ ...form, timezone: e.target.value })}
            />
          </label>
          <hr className="border-[var(--hairline)]" />

          <div className="flex items-center justify-between gap-2 flex-wrap">
            <label className="flex gap-2 items-center m-0">
              <input
                type="checkbox"
                checked={form.enabled}
                onChange={(e) => set({ ...form, enabled: e.target.checked })}
              />
              启用 OpenAI 兼容 AI 模型
            </label>
            <label className="flex gap-1.5 items-center text-xs m-0 text-[var(--ink-secondary)]">
              <input
                type="checkbox"
                checked={form.useProxy}
                onChange={(e) => set({ ...form, useProxy: e.target.checked })}
              />
              海外接口走全局代理
            </label>
          </div>

          <div className="flex flex-wrap gap-1.5">
            {LLM_PRESETS.map((p) => (
              <button
                key={p.label}
                type="button"
                className="tiny-btn"
                onClick={() => {
                  set({ ...form, baseUrl: p.baseUrl, model: p.model, useProxy: p.useProxy })
                  setLlmTestRes(null)
                }}
              >
                {p.label}
              </button>
            ))}
          </div>

          <label>
            Base URL
            <input
              type="url"
              required
              value={form.baseUrl}
              onChange={(e) => set({ ...form, baseUrl: e.target.value })}
            />
          </label>

          <label>
            <div className="flex items-center justify-between mb-1">
              <span>模型名称</span>
              <button
                type="button"
                className="tiny-btn"
                disabled={fetchLlmModels.isPending || !form.baseUrl.trim()}
                onClick={() => fetchLlmModels.mutate()}
              >
                <UiIcon icon="lucide:list" size={11} />
                {fetchLlmModels.isPending ? '拉取中…' : '拉取模型列表'}
              </button>
            </div>
            <input
              required
              list="muse-llm-models"
              value={form.model}
              onChange={(e) => set({ ...form, model: e.target.value })}
            />
            {fetchedModels.length > 0 && (
              <datalist id="muse-llm-models">
                {fetchedModels.map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
            )}
          </label>

          <label>
            API Key（本机 Ollama 可留空）
            <input
              type="password"
              autoComplete="new-password"
              value={key}
              placeholder={
                settings.hasKey && form.baseUrl === settings.baseUrl
                  ? `已通过 ${vaultLabel} 加密保存，留空保留`
                  : '请输入 API Key（本地回环地址可留空）'
              }
              onChange={(e) => setKey(e.target.value)}
            />
          </label>

          {llmTestRes && (
            <div
              className="well text-xs space-y-1"
              style={
                llmTestRes.ok
                  ? { borderColor: 'var(--ok-border)', background: 'var(--ok-bg)' }
                  : { borderColor: 'var(--danger-border)', background: 'var(--danger-bg)' }
              }
            >
              <div className="flex items-center justify-between">
                <strong style={{ color: llmTestRes.ok ? 'var(--ok)' : 'var(--danger)' }}>
                  {llmTestRes.ok ? '模型连通成功' : '模型连通失败'} · {llmTestRes.viaProxy}
                </strong>
                <span className="font-mono">{llmTestRes.latencyMs} ms</span>
              </div>
              {llmTestRes.reply && <div>返回：{llmTestRes.reply}</div>}
              {llmTestRes.error && <div style={{ color: 'var(--danger)' }}>{llmTestRes.error}</div>}
            </div>
          )}

          <small className="flex items-center gap-1.5">
            <UiIcon icon="lucide:shield-check" size={14} />
            使用 {vaultLabel} 保护本地密钥；AI 仅用于问答、总结与分片拆解，严禁越权自动派单
          </small>

          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              disabled={testLlm.isPending || !form.baseUrl.trim() || !form.model.trim()}
              onClick={() => testLlm.mutate()}
            >
              <UiIcon icon="lucide:zap" size={14} />
              {testLlm.isPending ? '测试中…' : '测试连通性'}
            </button>
            <button className="primary" type="submit" disabled={save.isPending}>
              <UiIcon icon="lucide:save" size={14} />
              {save.isPending ? '保存中…' : '保存设置'}
            </button>
          </div>
        </form>
      ) : tab === 'dispatch' ? (
        <div className="space-y-4">
          <div className="well space-y-2.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <strong className="text-[var(--ink)]">受控外部任务分发 API（本机调用）</strong>
              <span className={'rail-tag ' + (dispatchApi?.enabled ? '' : 'warn')}>
                {dispatchApi?.enabled ? '已启用 API Key' : '未签发'}
              </span>
            </div>
            <p className="text-[var(--ink-secondary)]">
              签发专属分发 API Key 后，你的外部脚本、n8n 或其他 AI 编排器可直接调用{' '}
              <code className="font-mono">POST /api/dispatch/submit</code> 批量下发广播 / 分片 / 均衡任务，并保留真实/模拟隔离、单账号单任务与人工审批红线。
            </p>
            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                className="tiny-btn primary-mini"
                disabled={issueDispatchKey.isPending}
                onClick={() => issueDispatchKey.mutate()}
              >
                <UiIcon icon="lucide:key-round" size={11} />
                {dispatchApi?.enabled ? '轮换分发 API Key' : '签发分发 API Key'}
              </button>
              {dispatchApi?.enabled && (
                <button
                  type="button"
                  className="tiny-btn"
                  style={{ color: 'var(--danger)' }}
                  disabled={revokeDispatchKey.isPending}
                  onClick={() => revokeDispatchKey.mutate()}
                >
                  撤销 API Key
                </button>
              )}
            </div>
            {issuedDispatchToken && (
              <div className="p-2 rounded bg-[var(--surface-raised)] border border-[var(--hairline)] font-mono text-[11px] break-all space-y-1.5">
                <div className="flex items-start justify-between gap-2">
                  <span>Key: {issuedDispatchToken.token}</span>
                  <button
                    type="button"
                    className="tiny-btn shrink-0 font-sans"
                    onClick={() => copyText(issuedDispatchToken.token, '分发 API Key')}
                  >
                    复制 Key
                  </button>
                </div>
                <small className="block font-sans">
                  仅展示一次，哈希已通过 {vaultLabel} 加密存储。
                </small>
              </div>
            )}
          </div>

          <div className="space-y-1.5 text-xs">
            <div className="flex items-center justify-between">
              <strong className="text-[var(--ink)]">一键分发调用示例（REST API）</strong>
              <button
                type="button"
                className="tiny-btn"
                onClick={() => copyText(curlExample, 'curl 示例')}
              >
                <UiIcon icon="lucide:copy" size={11} />
                复制命令
              </button>
            </div>
            <pre className="p-2.5 rounded-lg bg-[var(--code-bg)] text-[var(--code-ink)] border border-[var(--code-border)] text-[11px] font-mono overflow-x-auto m-0">
              {curlExample}
            </pre>
            <div className="well text-[11px] space-y-1 font-mono text-[var(--ink-secondary)]">
              <div>GET  {origin}/api/accounts           # 查询全部 Muse 在线空闲态</div>
              <div>POST {origin}/api/batches/plan       # AI 拆解复杂目标为分片</div>
              <div>POST {origin}/api/dispatch/submit    # 携带 X-Muse-Api-Key 提交分发</div>
              <div>GET  {origin}/api/batches/:id        # 查询批次进度与结果</div>
              <div>GET  {origin}/api/tasks/:id          # 读取单任务结果与证据</div>
            </div>
          </div>

          <div className="space-y-1.5 text-xs">
            <div className="flex items-center justify-between">
              <strong className="text-[var(--ink)]">本机 MCP Server 接入（12 工具）</strong>
              <button
                type="button"
                className="tiny-btn"
                onClick={() => copyText(mcpConfigExample, 'MCP 配置')}
              >
                <UiIcon icon="lucide:copy" size={11} />
                复制配置
              </button>
            </div>
            <pre className="p-2.5 rounded-lg bg-[var(--code-bg)] text-[var(--code-ink)] border border-[var(--code-border)] text-[11px] font-mono overflow-x-auto m-0">
              {mcpConfigExample}
            </pre>
            <small className="block">
              注：MCP 工具调用真实账号时默认只预览、不暴露人工确认令牌；若需程序化自动派发，请使用上方签发的分发 API Key。
            </small>
          </div>
        </div>
      ) : (
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault()
            saveProxy.mutate()
          }}
        >
          <div>
            <small className="block mb-1.5">全局默认网络模式（单账号可在抽屉独立覆盖）</small>
            <div className="mode-seg w-full">
              {(
                [
                  ['direct', '本地直连'],
                  ['clash', 'Clash 订阅'],
                  ['static', '静态 IP 代理'],
                ] as const
              ).map(([m, label]) => (
                <button
                  type="button"
                  key={m}
                  className={'flex-1 ' + (proxyMode === m ? 'active' : '')}
                  onClick={() => {
                    setProxyMode(m)
                    setTestResult(null)
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {proxyMode === 'direct' && (
            <div className="well text-xs space-y-1">
              <strong className="text-[var(--ink)]">本地直连模式</strong>
              <p className="text-[var(--ink-secondary)]">
                显式清除子进程环境代理变量，所有未单独配置代理的 Muse 账号均使用本机网络直连。
              </p>
            </div>
          )}

          {proxyMode === 'clash' && (
            <div className="space-y-3">
              <label>
                本机 Clash / Mihomo 混合代理地址
                <input
                  required
                  placeholder="http://127.0.0.1:7897 或 socks5://127.0.0.1:7890"
                  value={clashProxyUrl}
                  onChange={(e) => setClashProxyUrl(e.target.value)}
                />
              </label>
              <label>
                Clash 订阅链接（可选，加密保存）
                <div className="flex gap-2">
                  <input
                    className="flex-1"
                    type="url"
                    placeholder={
                      proxyData?.hasClashSubscription
                        ? `已保存 (${proxyData.clashSubscriptionPreview})，留空保留`
                        : 'https://example.com/clash-sub?token=...'
                    }
                    value={clashSubscriptionUrl}
                    onChange={(e) => setClashSubscriptionUrl(e.target.value)}
                  />
                  <button
                    type="button"
                    className="tiny-btn shrink-0"
                    disabled={parseClash.isPending || (!clashSubscriptionUrl.trim() && !proxyData?.hasClashSubscription && !clashApiUrl.trim())}
                    onClick={() => parseClash.mutate()}
                  >
                    {parseClash.isPending ? '解析中…' : '解析订阅'}
                  </button>
                </div>
              </label>
              <div className="grid grid-cols-2 gap-2.5">
                <label>
                  Clash 控制 API（可选）
                  <input
                    placeholder="http://127.0.0.1:9090"
                    value={clashApiUrl}
                    onChange={(e) => setClashApiUrl(e.target.value)}
                  />
                </label>
                <label>
                  API Secret（可选）
                  <input
                    type="password"
                    placeholder={proxyData?.hasClashSecret ? '已加密保存，留空保留' : '留空表示无密钥'}
                    value={clashSecret}
                    onChange={(e) => setClashSecret(e.target.value)}
                  />
                </label>
              </div>
              {clashParsed && (
                <div className="well text-xs space-y-1.5">
                  <div className="flex items-center justify-between">
                    <strong>
                      解析结果：{clashParsed.total} 个节点 · {clashParsed.groups.length} 个策略组
                    </strong>
                    <span className={'rail-tag ' + (clashParsed.clashApiReachable ? '' : 'warn')}>
                      {clashParsed.clashApiReachable ? '本机 Clash API 在线' : '未检测到控制 API'}
                    </span>
                  </div>
                  <small className="block">{clashParsed.hint}</small>
                  {clashParsed.nodes.length > 0 && (
                    <div className="flex flex-wrap gap-1 max-h-24 overflow-auto pt-1">
                      {clashParsed.nodes.slice(0, 24).map((n, i) => (
                        <span
                          key={i}
                          className="px-1.5 py-0.5 rounded bg-[var(--surface-raised)] border border-[var(--hairline)] text-[11px]"
                        >
                          {n.name} ({n.type})
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {proxyMode === 'static' && (
            <div className="space-y-3">
              <label>
                静态 IP 代理地址（支持 http / https / socks5 / socks5h）
                <input
                  placeholder={
                    proxyData?.hasStaticProxy
                      ? `已加密保存 (${proxyData.staticProxyDisplay})，留空保留`
                      : 'socks5://1.2.3.4:1080 或 http://user:pass@1.2.3.4:8080'
                  }
                  value={staticProxyUrl}
                  onChange={(e) => setStaticProxyUrl(e.target.value)}
                />
              </label>
              <div className="grid grid-cols-2 gap-2.5">
                <label>
                  用户名（可选）
                  <input
                    placeholder="代理账号"
                    value={staticUser}
                    onChange={(e) => setStaticUser(e.target.value)}
                  />
                </label>
                <label>
                  密码（可选，加密保存）
                  <input
                    type="password"
                    autoComplete="new-password"
                    placeholder="代理密码"
                    value={staticPass}
                    onChange={(e) => setStaticPass(e.target.value)}
                  />
                </label>
              </div>
              <small className="block">
                不同静态 IP 代理自动归入独立的操作系统子进程桶，严格隔离出口 IP，绝不回退直连。
              </small>
            </div>
          )}

          {testResult && (
            <div
              className="well text-xs space-y-1"
              style={
                testResult.ok
                  ? { borderColor: 'var(--ok-border)', background: 'var(--ok-bg)' }
                  : { borderColor: 'var(--danger-border)', background: 'var(--danger-bg)' }
              }
            >
              <div className="flex items-center justify-between">
                <strong style={{ color: testResult.ok ? 'var(--ok)' : 'var(--danger)' }}>
                  {testResult.ok ? '代理测试通过' : '代理测试失败'} · {testResult.proxyDisplay}
                </strong>
                <span className="font-mono">{testResult.latencyMs} ms</span>
              </div>
              {testResult.exitIp && <div>出口 IP：<code className="font-mono">{testResult.exitIp}</code></div>}
              {testResult.error && <div style={{ color: 'var(--danger)' }}>{testResult.error}</div>}
            </div>
          )}

          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              disabled={testProxy.isPending}
              onClick={() => testProxy.mutate()}
            >
              <UiIcon icon="lucide:wifi" size={14} />
              {testProxy.isPending ? '测试中…' : '测试连通性'}
            </button>
            <button className="primary" type="submit" disabled={saveProxy.isPending}>
              <UiIcon icon="lucide:save" size={14} />
              {saveProxy.isPending ? '保存中…' : '保存代理配置'}
            </button>
          </div>
        </form>
      )}
    </Overlay>
  )
}

export function CommandPalette({ close }: { close: () => void }) {
  const {
    accounts,
    now,
    openAccount,
    openBatch,
    openFleet,
    openOverview,
    openBatches,
    openToday,
    openApprovals,
    openGroups,
    openNewGroup,
    openNetwork,
    openNewBatch,
    openNewAccount,
  } = useFleet()
  const { data: batches = [] } = useData<BatchPreview[]>('batches')
  const { data: groupList = [] } = useQuery<PhaseIGroup[]>({
    queryKey: groupKeys.all,
    queryFn: listGroups,
    staleTime: 4000,
  })
  const [query, setQuery] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    inputRef.current?.focus()
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close()
    }
    window.addEventListener('keydown', esc)
    return () => window.removeEventListener('keydown', esc)
  }, [close])

  const q = query.trim().toLowerCase()

  const actions = useMemo(
    () =>
      [
        { label: '新建批次任务', icon: 'lucide:plus', run: () => openNewBatch() },
        { label: '新增 Muse 账号', icon: 'lucide:user-plus', run: () => openNewAccount() },
        { label: '打开 群聊管理台', icon: 'lucide:users', run: () => openGroups() },
        { label: '新建群聊', icon: 'lucide:message-circle', run: () => openNewGroup() },
        { label: '打开 Muse Network 互联', icon: 'lucide:network', run: () => openNetwork() },
        { label: '切换到 运行总览', icon: 'lucide:gauge', run: () => openOverview() },
        { label: '切换到 舰队名册', icon: 'lucide:layout-grid', run: () => openFleet() },
        { label: '切换到 批次任务', icon: 'lucide:kanban', run: () => openBatches() },
        { label: '切换到 今日复盘', icon: 'lucide:calendar-days', run: () => openToday() },
        { label: '切换到 审批收件箱', icon: 'lucide:shield-check', run: () => openApprovals() },
      ].filter((a) => !q || a.label.toLowerCase().includes(q)),
    [q],
  )

  const matchedGroups = useMemo(
    () =>
      groupList
        .filter((g) => !q || groupSearchHaystack(g).includes(q))
        .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)))
        .slice(0, 6),
    [groupList, q],
  )

  const groups = useMemo(
    () =>
      [...new Set(accounts.map(primaryGroup))].filter(
        (g) => !q || groupLabel(g).toLowerCase().includes(q),
      ),
    [accounts, q],
  )

  const matchedAccounts = useMemo(
    () =>
      accounts
        .filter(
          (a) =>
            !q || [a.name, a.accountId, a.step, ...a.tags].join(' ').toLowerCase().includes(q),
        )
        .slice(0, 8),
    [accounts, q],
  )

  const matchedBatches = useMemo(
    () => batches.filter((b) => !q || b.instruction.toLowerCase().includes(q)).slice(0, 4),
    [batches, q],
  )

  return (
    <div
      className="overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close()
      }}
    >
      <div className="cmd-palette" role="dialog" aria-label="全局命令面板" aria-modal="true">
        <div className="cmd-input-row">
          <UiIcon icon="lucide:search" size={16} className="text-[var(--ink-muted)]" />
          <input
            ref={inputRef}
            placeholder="搜索 Muse 账号、分组、批次或操作…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <kbd>ESC</kbd>
        </div>
        <div className="cmd-body">
          {actions.length > 0 && (
            <div className="cmd-group">
              <div className="cmd-label">快捷操作</div>
              {actions.map((a) => (
                <button
                  key={a.label}
                  className="cmd-item"
                  onClick={() => {
                    close()
                    a.run()
                  }}
                >
                  <UiIcon icon={a.icon} size={14} />
                  <span>{a.label}</span>
                </button>
              ))}
            </div>
          )}

          {matchedGroups.length > 0 && (
            <div className="cmd-group">
              <div className="cmd-label">群聊</div>
              {matchedGroups.map((g) => (
                <button
                  key={g.id}
                  className="cmd-item"
                  onClick={() => {
                    close()
                    openGroups({ groupId: g.id })
                  }}
                >
                  <UiIcon icon="lucide:users" size={14} />
                  <span className="font-medium truncate">{g.name}</span>
                  {g.activeRunId && <i className="grp-dot" title="运行中" />}
                  <small className="truncate ml-auto">
                    {DRIVER_META[g.driver]?.short ?? g.driver} · {g.members.length} 人 ·{' '}
                    {g.messageCount} 条
                  </small>
                </button>
              ))}
            </div>
          )}

          {groups.length > 0 && (
            <div className="cmd-group">
              <div className="cmd-label">分组</div>
              {groups.map((g) => (
                <button
                  key={g}
                  className="cmd-item"
                  onClick={() => {
                    close()
                    openFleet({ group: g })
                  }}
                >
                  <UiIcon icon="lucide:folder" size={14} />
                  <span>{groupLabel(g)}</span>
                </button>
              ))}
            </div>
          )}

          {matchedAccounts.length > 0 && (
            <div className="cmd-group">
              <div className="cmd-label">Muse 节点</div>
              {matchedAccounts.map((a) => (
                <button
                  key={a.accountId}
                  className="cmd-item"
                  onClick={() => {
                    close()
                    openAccount(a.accountId)
                  }}
                >
                  <MuseAvatar account={a} now={now} size={22} />
                  <span className="font-medium">{a.name}</span>
                  <small className="truncate ml-auto">{a.step}</small>
                </button>
              ))}
            </div>
          )}

          {matchedBatches.length > 0 && (
            <div className="cmd-group">
              <div className="cmd-label">近期批次</div>
              {matchedBatches.map((b) => (
                <button
                  key={b.id}
                  className="cmd-item"
                  onClick={() => {
                    close()
                    openBatch(b.id)
                  }}
                >
                  <UiIcon icon="lucide:kanban" size={14} />
                  <span className="truncate">{b.instruction}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

type DisplayMessage = {
  id: string
  user?: boolean
  compact?: boolean
  message: string
  toolTrace?: ChatResponse['toolTrace']
  preview?: BatchPreview
  progress?: ChatResponse['progress']
  report?: ChatResponse['report']
  batchId?: string
  loadedSkills?: string[]
  appliedSteering?: string[]
  slashCommand?: string
  nodeId?: string
}

const SLASH_BUILTINS = [
  { cmd: '/fleet', desc: '查看按驱动分组的舰队总览' },
  { cmd: '/reconcile', desc: '立即对异常/过期账号执行状态对账' },
  { cmd: '/compact', desc: '压缩当前会话上下文为记忆检查点' },
  { cmd: '/inject ', desc: '一键生成指定提示词模板的批量注入预览' },
  { cmd: '/skill ', desc: '按需加载并激活一个 Pi Agent 技能' },
  { cmd: '/help', desc: '显示全部斜杠命令、模板与技能别名' },
]

export function AssistantDock({
  expanded,
  setExpanded,
  batchId,
  contextLabel,
  openPromptHub,
}: {
  expanded: boolean
  setExpanded: (v: boolean) => void
  batchId?: string
  contextLabel: string
  openPromptHub?: () => void
}) {
  const [sessionId, setSessionId] = useState('')
  const [forkParentId, setForkParentId] = useState<string | null>(null)
  const [treeOpen, setTreeOpen] = useState(false)
  const [pinnedSkills, setPinnedSkills] = useState<string[]>([])
  const [pendingUserMsg, setPendingUserMsg] = useState<string | null>(null)
  const [localError, setLocalError] = useState<string | null>(null)
  const [text, setText] = useState('')
  const { accounts, settings, openBatch, notify } = useFleet()
  const list = useRef<HTMLDivElement>(null)

  const { data: sessions = [], refetch: refetchSessions } = useQuery<AgentSession[]>({
    queryKey: ['agent/sessions'],
    queryFn: () => api<AgentSession[]>('agent/sessions'),
    staleTime: 5000,
    retry: false,
  })

  useEffect(() => {
    if (!sessionId && sessions.length > 0) {
      setSessionId(sessions[0].id)
    } else if (sessionId && sessions.length > 0 && !sessions.some((s) => s.id === sessionId)) {
      setSessionId(sessions[0].id)
    }
  }, [sessions, sessionId])

  const { data: treeData, refetch: refetchTree } = useQuery<AgentTreeResponse>({
    queryKey: ['agent/sessions', sessionId, 'tree'],
    queryFn: () => api<AgentTreeResponse>('agent/sessions/' + encodeURIComponent(sessionId) + '/tree'),
    enabled: Boolean(sessionId),
    staleTime: 2000,
    retry: false,
  })

  const { data: prompts = [] } = useQuery<PromptTemplate[]>({
    queryKey: ['prompts'],
    queryFn: () => api<PromptTemplate[]>('prompts'),
    enabled: expanded,
    staleTime: 15_000,
    retry: false,
  })

  const { data: skills = [] } = useQuery<AgentSkill[]>({
    queryKey: ['skills'],
    queryFn: () => api<AgentSkill[]>('skills'),
    enabled: expanded,
    staleTime: 15_000,
    retry: false,
  })

  const enabledSkills = useMemo(() => skills.filter((s) => s.enabled), [skills])

  const createSession = useMutation({
    mutationFn: (title?: string) => api<AgentSession>('agent/sessions', title ? { title } : {}),
    onSuccess: (s) => {
      setSessionId(s.id)
      setForkParentId(null)
      setTreeOpen(false)
      void refetchSessions()
    },
  })

  const switchLeaf = useMutation({
    mutationFn: (nodeId: string) =>
      api<AgentSession>(
        'agent/sessions/' + encodeURIComponent(sessionId),
        { activeNodeId: nodeId },
        'PATCH',
      ),
    onSuccess: () => {
      setForkParentId(null)
      void refetchTree()
      void refetchSessions()
    },
  })

  const compactSess = useMutation({
    mutationFn: () =>
      api<CompactSessionResponse>('agent/sessions/' + encodeURIComponent(sessionId) + '/compact', {}),
    onSuccess: (res) => {
      notify(`已压缩 ${res.compactedCount} 条历史记录为检查点`)
      void refetchTree()
      void refetchSessions()
    },
  })

  const steerMut = useMutation({
    mutationFn: (note: string) =>
      api<{ ok: boolean; pendingSteering: string[] }>(
        'agent/sessions/' + encodeURIComponent(sessionId) + '/steer',
        { note },
      ),
    onSuccess: () => {
      setText('')
      notify('已插入运行中纠偏指令，将在下一轮生效')
      void refetchTree()
    },
  })

  const chat = useMutation({
    mutationFn: (vars: {
      message: string
      sid?: string
      parentNodeId?: string | null
      activeSkills?: string[]
    }) =>
      api<ChatResponse>('agent/chat', {
        message: vars.message,
        ...(batchId ? { batchId } : {}),
        ...(vars.sid ? { sessionId: vars.sid } : {}),
        ...(vars.parentNodeId !== undefined ? { parentNodeId: vars.parentNodeId } : {}),
        ...(vars.activeSkills?.length ? { activeSkills: vars.activeSkills } : {}),
      }),
    onSuccess: (response) => {
      setPendingUserMsg(null)
      setLocalError(null)
      setForkParentId(null)
      if (response.sessionId && response.sessionId !== sessionId) {
        setSessionId(response.sessionId)
      }
      void refetchSessions()
      if (response.sessionId || sessionId) {
        void client.invalidateQueries({ queryKey: ['agent/sessions'] })
      }
    },
    onError: (err) => {
      setPendingUserMsg(null)
      setLocalError(err.message)
    },
  })

  const messages: DisplayMessage[] = useMemo(() => {
    const out: DisplayMessage[] = (treeData?.activePath ?? []).map((n: AgentNode) => ({
      id: n.id,
      nodeId: n.id,
      user: n.role === 'user',
      compact: n.role === 'compact',
      message: n.content,
      toolTrace: n.toolTrace,
      preview: n.preview,
      progress: n.progress,
      batchId: n.batchId,
      loadedSkills: n.loadedSkills,
      appliedSteering: n.appliedSteering,
      slashCommand: n.slashCommand,
    }))
    if (pendingUserMsg) {
      out.push({ id: 'pending-user', user: true, message: pendingUserMsg })
    }
    if (localError) {
      out.push({ id: 'local-err', message: localError })
    }
    return out
  }, [treeData, pendingUserMsg, localError])

  const slashSuggestions = useMemo(() => {
    const trimmed = text.trimStart()
    if (!trimmed.startsWith('/')) return []
    const q = trimmed.toLowerCase()
    const items = [
      ...SLASH_BUILTINS,
      ...prompts.map((p) => ({ cmd: `/${p.slug}`, desc: `一键注入：${p.name}` })),
      ...enabledSkills.map((s) => ({ cmd: `/skill ${s.slug}`, desc: `技能：${s.name}` })),
    ]
    return items.filter((item) => item.cmd.toLowerCase().includes(q) || item.desc.toLowerCase().includes(q)).slice(0, 7)
  }, [text, prompts, enabledSkills])

  function send(value: string) {
    const trimmed = value.trim()
    if (!trimmed) return
    setExpanded(true)
    if (chat.isPending) {
      if (sessionId) steerMut.mutate(trimmed)
      return
    }
    setLocalError(null)
    setPendingUserMsg(trimmed)
    setText('')
    chat.mutate({
      message: trimmed,
      sid: sessionId || undefined,
      parentNodeId: forkParentId !== null ? forkParentId : undefined,
      activeSkills: pinnedSkills.length ? pinnedSkills : undefined,
    })
  }

  useEffect(() => {
    if (list.current) list.current.scrollTop = list.current.scrollHeight
  }, [messages.length, expanded])

  const treeDepths = useMemo(() => {
    const map = new Map<string, number>()
    const nodes = treeData?.nodes ?? []
    const byId = new Map(nodes.map((n) => [n.id, n]))
    for (const n of nodes) {
      let d = 0
      let cur = n.parentId
      while (cur && d < 20) {
        d++
        cur = byId.get(cur)?.parentId ?? null
      }
      map.set(n.id, d)
    }
    return map
  }, [treeData?.nodes])

  return (
    <>
      {/* Collapsed 48px Bottom Studio Dock */}
      {!expanded && (
        <div className="master-dock">
          <div className="dock-brand">
            <span className="dock-brand-mark" aria-hidden="true">
              <svg width="13" height="13" viewBox="0 0 18 18" fill="none">
                <path
                  d="M2.2 14.5V3.5H5.2L9 9.2L12.8 3.5H15.8V14.5H13.1V7.7L9.6 12.9H8.4L4.9 7.7V14.5H2.2Z"
                  fill="currentColor"
                />
              </svg>
            </span>
            <strong>主控智能体</strong>
          </div>
          <form
            className="dock-input-form"
            onSubmit={(e) => {
              e.preventDefault()
              send(text)
            }}
          >
            <input
              aria-label="向主控智能体下达指令"
              placeholder={`向 ${accounts.length} 个 Muse 下达指令、输入 / 斜杠命令（当前上下文：${contextLabel}）…`}
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
          </form>
          <div className="dock-chips">
            {['总结进度', '舰队概览', '/linuxdo-277', '查待审批'].map((q) => (
              <button key={q} className="tiny-btn" disabled={chat.isPending} onClick={() => send(q)}>
                {q}
              </button>
            ))}
          </div>
          <button className="tiny-btn primary-mini" onClick={() => setExpanded(true)}>
            <UiIcon icon="lucide:panel-right-open" size={12} />
            展开对话
          </button>
        </div>
      )}

      {/* Expanded Right Pi-Style Agent Command Deck */}
      {expanded && (
        <aside className="agent-panel">
          <div className="agent-head">
            <span className="agent-badge">
              <UiIcon icon="lucide:bot" size={15} />
            </span>
            <div className="grow min-w-0">
              <h3>主控智能体</h3>
              <small className="block truncate">
                {settings?.enabled ? settings.model : '本地确定性引擎'} · {contextLabel}
              </small>
            </div>
            {openPromptHub && (
              <button
                className="tiny-btn"
                title="管理提示词一键注入与 Skills 技能库"
                onClick={openPromptHub}
              >
                <UiIcon icon="lucide:sparkles" size={11} />
                提示词
              </button>
            )}
            <button
              className="icon"
              aria-label="收起智能体"
              onClick={() => setExpanded(false)}
            >
              <UiIcon icon="lucide:panel-right-close" size={16} />
            </button>
          </div>

          {/* Pi-Style Persistent Session & Branch Tree Toolbar */}
          <div className="px-3 py-2 border-b border-[var(--hairline)] flex flex-wrap items-center gap-1.5 bg-[var(--surface-raised)]">
            <select
              aria-label="切换会话"
              className="flex-1 min-w-[110px] text-[11px] py-1 px-1.5"
              value={sessionId}
              onChange={(e) => {
                setSessionId(e.target.value)
                setForkParentId(null)
              }}
            >
              {sessions.length === 0 ? (
                <option value="">默认新会话</option>
              ) : (
                sessions.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.title} ({s.nodeCount})
                  </option>
                ))
              )}
            </select>
            <button
              className="tiny-btn"
              title="新建持久化会话"
              disabled={createSession.isPending}
              onClick={() => createSession.mutate(undefined)}
            >
              <UiIcon icon="lucide:plus" size={11} />
            </button>
            <button
              className={'tiny-btn ' + (treeOpen ? 'primary-mini' : '')}
              title="查看并切换会话分支树 (/tree)"
              disabled={!sessionId}
              onClick={() => setTreeOpen((v) => !v)}
            >
              <UiIcon icon="lucide:git-branch" size={11} />
              树{treeData ? `(${treeData.session.branchCount})` : ''}
            </button>
            <button
              className="tiny-btn"
              title="压缩当前会话历史 (/compact)"
              disabled={!sessionId || compactSess.isPending || messages.length < 2}
              onClick={() => compactSess.mutate()}
            >
              压缩
            </button>
            {sessionId && (
              <a
                className="tiny-btn"
                title="导出当前分支为 Markdown"
                href={`/api/agent/sessions/${encodeURIComponent(sessionId)}/export`}
                download
              >
                导出
              </a>
            )}
          </div>

          {treeOpen && treeData && (
            <div className="px-3 py-2 border-b border-[var(--hairline)] bg-[var(--surface-sunken)] max-h-48 overflow-y-auto space-y-1 text-[11px]">
              <div className="flex items-center justify-between text-[var(--ink-muted)] mb-1">
                <span>会话分支树（点击任意节点切换活跃分支）</span>
                <button className="tiny-btn" onClick={() => setTreeOpen(false)}>
                  收起
                </button>
              </div>
              {treeData.nodes.length === 0 ? (
                <div className="text-[var(--ink-muted)]">暂无节点</div>
              ) : (
                treeData.nodes.map((n) => {
                  const depth = Math.min(treeDepths.get(n.id) ?? 0, 8)
                  const isActive = treeData.session.activeNodeId === n.id
                  return (
                    <button
                      key={n.id}
                      className={
                        'w-full text-left flex items-center gap-1.5 px-2 py-1 rounded border text-[11px] ' +
                        (isActive
                          ? 'border-[var(--ink)] bg-[var(--surface-raised)] text-[var(--ink)] font-medium'
                          : 'border-transparent hover:border-[var(--hairline)] text-[var(--ink-secondary)]')
                      }
                      style={{ paddingLeft: 8 + depth * 12 }}
                      onClick={() => switchLeaf.mutate(n.id)}
                    >
                      <span className="font-mono text-[10px] opacity-70">
                        {n.role === 'user' ? 'U' : n.role === 'compact' ? 'C' : 'A'}
                      </span>
                      <span className="truncate">{n.content.replace(/\s+/g, ' ').slice(0, 48)}</span>
                    </button>
                  )
                })
              )}
            </div>
          )}

          <div className="conversation" ref={list}>
            <div className="intro">
              <h3>Pi 风格舰队主控台</h3>
              <p>
                支持多轮持久会话树与分支探索、按需加载 Skills、运行中 Steering 纠偏与{' '}
                <code>/</code> 斜杠命令一键注入提示词。
              </p>
            </div>
            {messages.map((m) => (
              <div
                className={
                  m.compact
                    ? 'rounded border border-dashed border-[var(--hairline)] bg-[var(--surface-sunken)] p-2.5 text-xs text-[var(--ink-secondary)] space-y-1'
                    : 'bubble ' + (m.user ? 'mine' : '')
                }
                key={m.id}
              >
                {m.compact && (
                  <div className="text-[10px] font-mono uppercase tracking-wider text-[var(--ink-muted)]">
                    ── 上下文压缩检查点 (/compact) ──
                  </div>
                )}
                {!m.user && ((m.toolTrace?.length ?? 0) > 0 || (m.loadedSkills?.length ?? 0) > 0 || (m.appliedSteering?.length ?? 0) > 0) && (
                  <div className="flex flex-wrap gap-1" aria-label="已调用工具">
                    {(m.toolTrace ?? []).map((t, idx) => (
                      <span
                        key={`${t.name}-${idx}`}
                        title={t.summary}
                        className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-mono border border-[var(--hairline)] bg-[var(--surface-raised)] text-[var(--ink-secondary)]"
                      >
                        {t.ok ? '✓' : '✗'} {t.name}
                      </span>
                    ))}
                    {(m.loadedSkills ?? []).map((sk) => (
                      <span
                        key={`sk-${sk}`}
                        className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-mono border border-[var(--hairline)] bg-[var(--surface-sunken)] text-[var(--ink)]"
                      >
                        ⚡ {sk}
                      </span>
                    ))}
                    {(m.appliedSteering ?? []).length > 0 && (
                      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-mono border border-[var(--hairline)] bg-[var(--surface-sunken)] text-[var(--ink)]">
                        🧭 纠偏×{m.appliedSteering!.length}
                      </span>
                    )}
                  </div>
                )}
                <p>{m.message}</p>
                {m.progress && <Meter p={m.progress} />}
                {m.preview && (
                  <Preview
                    plan={m.preview}
                    done={() => {
                      if (window.innerWidth < 1100) setExpanded(false)
                    }}
                  />
                )}
                {m.report && (
                  <details>
                    <summary>总结与证据</summary>
                    <p className="mt-1">{m.report.summary}</p>
                    <Evidence ids={m.report.evidence} />
                  </details>
                )}
                <div className="flex items-center justify-between gap-2 pt-0.5">
                  {m.batchId ? (
                    <button
                      className="link"
                      onClick={() => {
                        openBatch(m.batchId!)
                        if (window.innerWidth < 1100) setExpanded(false)
                      }}
                    >
                      查看批次
                      <UiIcon icon="lucide:arrow-right" size={13} />
                    </button>
                  ) : (
                    <span />
                  )}
                  {m.nodeId && !m.compact && (
                    <button
                      type="button"
                      className="text-[10px] text-[var(--ink-muted)] hover:text-[var(--ink)] inline-flex items-center gap-0.5"
                      title="从当前节点分叉出一条新对话路径"
                      onClick={() => setForkParentId(m.nodeId!)}
                    >
                      <UiIcon icon="lucide:git-branch-plus" size={10} />
                      从此分叉
                    </button>
                  )}
                </div>
              </div>
            ))}
            {chat.isPending && (
              <small className="flex items-center gap-1.5">
                <UiIcon icon="lucide:loader-2" size={13} className="animate-spin" />
                主控智能体执行中（可在下方输入实时纠偏指令）…
              </small>
            )}
          </div>

          <div className="composer relative">
            {forkParentId && (
              <div className="mb-1.5 flex items-center justify-between text-[11px] px-2 py-1 rounded border border-[var(--hairline)] bg-[var(--surface-sunken)] text-[var(--ink-secondary)]">
                <span>正在从节点 {forkParentId.slice(0, 8)} 创建新分支</span>
                <button className="tiny-btn" onClick={() => setForkParentId(null)}>
                  取消分叉
                </button>
              </div>
            )}

            {(treeData?.pendingSteering?.length ?? 0) > 0 && (
              <div className="mb-1.5 flex flex-wrap gap-1 text-[10px] font-mono text-[var(--ink-secondary)]">
                {treeData!.pendingSteering.map((note, idx) => (
                  <span
                    key={idx}
                    className="px-1.5 py-0.5 rounded border border-[var(--hairline)] bg-[var(--surface-sunken)]"
                  >
                    🧭 待生效纠偏：{note}
                  </span>
                ))}
              </div>
            )}

            {slashSuggestions.length > 0 && (
              <div className="mb-2 rounded-lg border border-[var(--hairline)] bg-[var(--surface)] shadow-lg overflow-hidden">
                {slashSuggestions.map((s) => (
                  <button
                    key={s.cmd}
                    type="button"
                    className="w-full text-left px-2.5 py-1.5 text-xs flex items-center justify-between gap-2 hover:bg-[var(--surface-raised)] border-b last:border-b-0 border-[var(--hairline)]"
                    onClick={() => setText(s.cmd)}
                  >
                    <code className="font-mono text-[var(--ink)]">{s.cmd}</code>
                    <span className="text-[11px] text-[var(--ink-muted)] truncate">{s.desc}</span>
                  </button>
                ))}
              </div>
            )}

            {enabledSkills.length > 0 && (
              <div className="flex flex-wrap gap-1 mb-2">
                {enabledSkills.slice(0, 6).map((sk) => {
                  const active = pinnedSkills.includes(sk.slug)
                  return (
                    <button
                      key={sk.id}
                      type="button"
                      className={'tiny-btn ' + (active ? 'primary-mini' : '')}
                      title={sk.description}
                      onClick={() =>
                        setPinnedSkills((prev) =>
                          prev.includes(sk.slug)
                            ? prev.filter((x) => x !== sk.slug)
                            : [...prev, sk.slug],
                        )
                      }
                    >
                      ⚡ {sk.name}
                    </button>
                  )
                })}
              </div>
            )}

            <div className="flex flex-wrap gap-1.5 mb-2">
              {['总结进度', '舰队概览', '/linuxdo-277', '查待审批', '全员对账'].map((t) => (
                <button
                  key={t}
                  className="tiny-btn"
                  onClick={() => send(t)}
                  disabled={chat.isPending}
                >
                  {t}
                </button>
              ))}
            </div>
            <div className="prompt">
              <textarea
                placeholder={
                  chat.isPending
                    ? '运行中：输入实时纠偏指令（Steering），按 Enter 插队生效…'
                    : '向主控智能体下达指令，输入 / 调出斜杠命令与一键提示词模板…'
                }
                rows={3}
                value={text}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Tab' && slashSuggestions.length > 0) {
                    e.preventDefault()
                    setText(slashSuggestions[0].cmd)
                    return
                  }
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault()
                    send(text)
                  }
                }}
              />
              <button
                className="primary"
                aria-label={chat.isPending ? '发送纠偏指令' : '发送'}
                disabled={!text.trim() || (chat.isPending && !sessionId)}
                onClick={() => send(text)}
              >
                <UiIcon icon={chat.isPending ? 'lucide:compass' : 'lucide:arrow-up'} size={15} />
              </button>
            </div>
            <small className="block text-center mt-1.5">
              派发与批量注入均需预览确认 · 输入 / 查看全部命令
            </small>
          </div>
        </aside>
      )}
    </>
  )
}
