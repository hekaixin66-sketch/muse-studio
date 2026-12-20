import { useMemo, useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import type { AgentSkill, BatchPreview, DriverKind, PromptTemplate } from '@muse/shared'
import { api, client, Overlay, UiIcon, useData, useFleet } from './common'
import { Preview } from './panels'

async function delApi(path: string): Promise<void> {
  const res = await fetch('/api/' + path, { method: 'DELETE' })
  if (!res.ok) {
    throw new Error((await res.json().catch(() => null))?.error ?? '删除失败')
  }
}

const categoryLabels: Record<PromptTemplate['category'], string> = {
  community: '社区精选',
  system: '系统准则',
  persona: '角色初始化',
  workflow: '任务规范',
  custom: '自定义',
}

export function PromptSkillHub({ close }: { close: () => void }) {
  const { accounts, notify } = useFleet()
  const { data: prompts = [] } = useData<PromptTemplate[]>('prompts')
  const { data: skills = [] } = useData<AgentSkill[]>('skills')
  const [tab, setTab] = useState<'prompts' | 'skills'>('prompts')

  // Prompt editing & creation
  const [editingPromptId, setEditingPromptId] = useState<string | null>(null)
  const [creatingPrompt, setCreatingPrompt] = useState(false)
  const [pName, setPName] = useState('')
  const [pSlug, setPSlug] = useState('')
  const [pDesc, setPDesc] = useState('')
  const [pCategory, setPCategory] = useState<PromptTemplate['category']>('custom')
  const [pSourceUrl, setPSourceUrl] = useState('')
  const [pPinned, setPPinned] = useState(false)
  const [pContent, setPContent] = useState('')

  // Fleet-wide 1-click injection panel
  const [injectingId, setInjectingId] = useState<string | null>(null)
  const [injectDriver, setInjectDriver] = useState<DriverKind | 'auto'>('auto')
  const [injectTag, setInjectTag] = useState('')
  const [injectVars, setInjectVars] = useState<Record<string, string>>({})
  const [injectPreview, setInjectPreview] = useState<BatchPreview | null>(null)

  // Skill editing & creation
  const [editingSkillId, setEditingSkillId] = useState<string | null>(null)
  const [creatingSkill, setCreatingSkill] = useState(false)
  const [sName, setSName] = useState('')
  const [sSlug, setSSlug] = useState('')
  const [sDesc, setSDesc] = useState('')
  const [sTriggers, setSTriggers] = useState('')
  const [sInstructions, setSInstructions] = useState('')
  const [sEnabled, setSEnabled] = useState(true)

  const allTags = useMemo(
    () => [...new Set(accounts.flatMap((a) => a.tags))].sort((a, b) => a.localeCompare(b, 'zh')),
    [accounts],
  )

  const savePrompt = useMutation({
    mutationFn: async () => {
      const payload = {
        name: pName.trim(),
        ...(pSlug.trim() ? { slug: pSlug.trim().toLowerCase() } : {}),
        description: pDesc.trim(),
        category: pCategory,
        content: pContent.trim(),
        ...(pSourceUrl.trim() ? { sourceUrl: pSourceUrl.trim() } : {}),
        pinned: pPinned,
      }
      if (editingPromptId) {
        return api<PromptTemplate>('prompts/' + encodeURIComponent(editingPromptId), payload, 'PATCH')
      }
      return api<PromptTemplate>('prompts', payload)
    },
    onSuccess: (saved) => {
      void client.invalidateQueries({ queryKey: ['prompts'] })
      setEditingPromptId(null)
      setCreatingPrompt(false)
      notify(`已保存提示词模板：${saved.name}`)
    },
  })

  const removePrompt = useMutation({
    mutationFn: (id: string) => delApi('prompts/' + encodeURIComponent(id)),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['prompts'] })
      notify('已删除提示词模板')
    },
  })

  const previewInject = useMutation({
    mutationFn: (tpl: PromptTemplate) =>
      api<BatchPreview>('prompts/' + encodeURIComponent(tpl.id) + '/preview-inject', {
        variables: injectVars,
        ...(injectDriver !== 'auto' ? { driver: injectDriver } : {}),
        ...(injectTag ? { tag: injectTag } : {}),
      }),
    onSuccess: (plan) => setInjectPreview(plan),
  })

  const saveSkill = useMutation({
    mutationFn: async () => {
      const triggers = sTriggers
        .split(/[,，\s]+/)
        .map((s) => s.trim())
        .filter(Boolean)
      const payload = {
        name: sName.trim(),
        ...(sSlug.trim() ? { slug: sSlug.trim().toLowerCase() } : {}),
        description: sDesc.trim(),
        triggers,
        instructions: sInstructions.trim(),
        enabled: sEnabled,
      }
      if (editingSkillId) {
        return api<AgentSkill>('skills/' + encodeURIComponent(editingSkillId), payload, 'PATCH')
      }
      return api<AgentSkill>('skills', payload)
    },
    onSuccess: (saved) => {
      void client.invalidateQueries({ queryKey: ['skills'] })
      setEditingSkillId(null)
      setCreatingSkill(false)
      notify(`已保存技能：${saved.name}`)
    },
  })

  const toggleSkill = useMutation({
    mutationFn: (s: AgentSkill) =>
      api<AgentSkill>('skills/' + encodeURIComponent(s.id), { enabled: !s.enabled }, 'PATCH'),
    onSuccess: () => void client.invalidateQueries({ queryKey: ['skills'] }),
  })

  const removeSkill = useMutation({
    mutationFn: (id: string) => delApi('skills/' + encodeURIComponent(id)),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['skills'] })
      notify('已删除技能')
    },
  })

  function startEditPrompt(t: PromptTemplate) {
    setCreatingPrompt(false)
    setInjectingId(null)
    setInjectPreview(null)
    setEditingPromptId(t.id)
    setPName(t.name)
    setPSlug(t.slug)
    setPDesc(t.description)
    setPCategory(t.category)
    setPSourceUrl(t.sourceUrl ?? '')
    setPPinned(t.pinned)
    setPContent(t.content)
  }

  function startCreatePrompt() {
    setEditingPromptId(null)
    setInjectingId(null)
    setInjectPreview(null)
    setCreatingPrompt(true)
    setPName('')
    setPSlug('')
    setPDesc('')
    setPCategory('custom')
    setPSourceUrl('')
    setPPinned(false)
    setPContent('')
  }

  function startInjectPrompt(t: PromptTemplate) {
    setEditingPromptId(null)
    setCreatingPrompt(false)
    setInjectPreview(null)
    setInjectingId((cur) => (cur === t.id ? null : t.id))
    const initVars: Record<string, string> = {}
    for (const v of t.variables) initVars[v] = ''
    setInjectVars(initVars)
  }

  function startEditSkill(s: AgentSkill) {
    setCreatingSkill(false)
    setEditingSkillId(s.id)
    setSName(s.name)
    setSSlug(s.slug)
    setSDesc(s.description)
    setSTriggers(s.triggers.join(', '))
    setSInstructions(s.instructions)
    setSEnabled(s.enabled)
  }

  function startCreateSkill() {
    setEditingSkillId(null)
    setCreatingSkill(true)
    setSName('')
    setSSlug('')
    setSDesc('')
    setSTriggers('')
    setSInstructions('')
    setSEnabled(true)
  }

  return (
    <Overlay
      title="提示词一键注入 & Pi 技能库"
      subtitle="管理预设提示词模板、一键注入单号或全舰队，并维护主控 Agent 按需加载技能"
      wide
      close={close}
    >
      <div className="space-y-3">
        {/* Sub-tabs */}
        <div className="flex items-center gap-2 pb-2 border-b border-[var(--hairline)]">
          <button
            className={'tiny-btn ' + (tab === 'prompts' ? 'primary-mini' : '')}
            onClick={() => setTab('prompts')}
          >
            <UiIcon icon="lucide:zap" size={12} />
            提示词一键注入 ({prompts.length})
          </button>
          <button
            className={'tiny-btn ' + (tab === 'skills' ? 'primary-mini' : '')}
            onClick={() => setTab('skills')}
          >
            <UiIcon icon="lucide:cpu" size={12} />
            Agent Skills ({skills.filter((s) => s.enabled).length}/{skills.length})
          </button>
          <div className="ml-auto">
            {tab === 'prompts' ? (
              <button className="tiny-btn" onClick={startCreatePrompt}>
                <UiIcon icon="lucide:plus" size={12} />
                新建模板
              </button>
            ) : (
              <button className="tiny-btn" onClick={startCreateSkill}>
                <UiIcon icon="lucide:plus" size={12} />
                新建技能
              </button>
            )}
          </div>
        </div>

        <div className="space-y-3">
          {tab === 'prompts' && (
            <>
              <div className="well text-xs text-[var(--ink-secondary)]">
                支持将常用系统规则、角色设定或社区精选提示词（如置顶的{' '}
                <strong className="text-[var(--ink)]">LINUX DO #3354626/277</strong> 槽位，可点「编辑」粘贴原帖全文并永久保存）一键注入到单台或全舰队 Muse，也可在主控智能体输入框打{' '}
                <code className="font-mono text-[var(--ink)]">/linuxdo-277</code> 或{' '}
                <code className="font-mono text-[var(--ink)]">/inject 模板名</code> 直接触发。
              </div>

              {(creatingPrompt || editingPromptId) && (
                <div className="rounded-lg border border-[var(--hairline)] bg-[var(--surface-raised)] p-3.5 space-y-2.5">
                  <div className="flex items-center justify-between">
                    <strong className="text-xs text-[var(--ink)]">
                      {editingPromptId ? '编辑提示词模板' : '新建提示词模板'}
                    </strong>
                    <button
                      className="tiny-btn"
                      onClick={() => {
                        setEditingPromptId(null)
                        setCreatingPrompt(false)
                      }}
                    >
                      取消
                    </button>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    <input
                      placeholder="模板名称（如：L 站 277 楼核心提示词）"
                      value={pName}
                      onChange={(e) => setPName(e.target.value)}
                    />
                    <input
                      placeholder="斜杠别名 slug（如 linuxdo-277）"
                      value={pSlug}
                      onChange={(e) => setPSlug(e.target.value)}
                    />
                    <select
                      value={pCategory}
                      onChange={(e) => setPCategory(e.target.value as PromptTemplate['category'])}
                    >
                      {Object.entries(categoryLabels).map(([k, v]) => (
                        <option key={k} value={k}>
                          {v}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <input
                      placeholder="一句话简介（可选）"
                      value={pDesc}
                      onChange={(e) => setPDesc(e.target.value)}
                    />
                    <input
                      placeholder="来源链接（可选，如 https://linux.do/t/topic/3354626/277）"
                      value={pSourceUrl}
                      onChange={(e) => setPSourceUrl(e.target.value)}
                    />
                  </div>
                  <textarea
                    rows={8}
                    className="w-full font-mono text-xs"
                    placeholder="粘贴或编写完整提示词内容… 支持 {{role}}、{{topic}} 等变量占位符"
                    value={pContent}
                    onChange={(e) => setPContent(e.target.value)}
                  />
                  <div className="flex items-center justify-between gap-2">
                    <label className="flex items-center gap-1.5 text-xs text-[var(--ink-secondary)]">
                      <input
                        type="checkbox"
                        checked={pPinned}
                        onChange={(e) => setPPinned(e.target.checked)}
                      />
                      置顶展示
                    </label>
                    <button
                      className="primary"
                      disabled={!pName.trim() || !pContent.trim() || savePrompt.isPending}
                      onClick={() => savePrompt.mutate()}
                    >
                      {savePrompt.isPending ? '保存中…' : '保存模板'}
                    </button>
                  </div>
                </div>
              )}

              <div className="space-y-2.5">
                {prompts.map((t) => (
                  <div
                    key={t.id}
                    className="rounded-lg border border-[var(--hairline)] bg-[var(--surface-raised)] p-3 space-y-2"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      {t.pinned && <span className="rail-tag">置顶</span>}
                      <span className="rail-tag">{categoryLabels[t.category] ?? t.category}</span>
                      <strong className="text-sm text-[var(--ink)]">{t.name}</strong>
                      <code className="text-[11px] font-mono text-[var(--ink-muted)]">/{t.slug}</code>
                      {t.sourceUrl && (
                        <a
                          href={t.sourceUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="text-[11px] underline text-[var(--ink-secondary)]"
                        >
                          原帖链接
                        </a>
                      )}
                      <div className="ml-auto flex items-center gap-1.5">
                        <button
                          className="tiny-btn primary-mini"
                          onClick={() => startInjectPrompt(t)}
                        >
                          <UiIcon icon="lucide:zap" size={11} />
                          一键注入舰队
                        </button>
                        <button className="tiny-btn" onClick={() => startEditPrompt(t)}>
                          编辑
                        </button>
                        {!t.builtin && (
                          <button
                            className="tiny-btn"
                            disabled={removePrompt.isPending}
                            onClick={() => removePrompt.mutate(t.id)}
                          >
                            删除
                          </button>
                        )}
                      </div>
                    </div>

                    {t.description && (
                      <p className="text-xs text-[var(--ink-secondary)]">{t.description}</p>
                    )}

                    <pre className="text-[11px] font-mono whitespace-pre-wrap break-words rounded border border-[var(--hairline)] bg-[var(--surface-sunken)] p-2.5 max-h-32 overflow-y-auto text-[var(--ink-secondary)]">
                      {t.content}
                    </pre>

                    {t.variables.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1 text-[11px] text-[var(--ink-muted)]">
                        <span>变量：</span>
                        {t.variables.map((v) => (
                          <code
                            key={v}
                            className="px-1.5 py-0.5 rounded bg-[var(--surface-sunken)] border border-[var(--hairline)] font-mono"
                          >
                            {`{{${v}}}`}
                          </code>
                        ))}
                      </div>
                    )}

                    {injectingId === t.id && (
                      <div className="mt-2 pt-2.5 border-t border-[var(--hairline)] space-y-2.5">
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          <label className="text-xs space-y-1">
                            <span className="text-[var(--ink-secondary)]">目标驱动范围</span>
                            <select
                              className="w-full"
                              value={injectDriver}
                              onChange={(e) => setInjectDriver(e.target.value as DriverKind | 'auto')}
                            >
                              <option value="auto">自动（同驱动单类型时免选）</option>
                              <option value="protocol">真实直连 Muse (protocol)</option>
                              <option value="connector">真实 Connector</option>
                              <option value="mock">本地模拟 (mock)</option>
                            </select>
                          </label>
                          <label className="text-xs space-y-1">
                            <span className="text-[var(--ink-secondary)]">按分组筛选（可选）</span>
                            <select
                              className="w-full"
                              value={injectTag}
                              onChange={(e) => setInjectTag(e.target.value)}
                            >
                              <option value="">全部在线空闲账号</option>
                              {allTags.map((tag) => (
                                <option key={tag} value={tag}>
                                  {tag}
                                </option>
                              ))}
                            </select>
                          </label>
                        </div>

                        {t.variables.length > 0 && (
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                            {t.variables.map((v) => (
                              <label key={v} className="text-xs space-y-1">
                                <span className="font-mono text-[var(--ink-secondary)]">
                                  {`{{${v}}}`}
                                </span>
                                <input
                                  className="w-full"
                                  placeholder={`填写 ${v} 的值`}
                                  value={injectVars[v] ?? ''}
                                  onChange={(e) =>
                                    setInjectVars((prev) => ({ ...prev, [v]: e.target.value }))
                                  }
                                />
                              </label>
                            ))}
                          </div>
                        )}

                        <div className="flex items-center gap-2">
                          <button
                            className="primary"
                            disabled={previewInject.isPending}
                            onClick={() => previewInject.mutate(t)}
                          >
                            {previewInject.isPending ? '生成预览中…' : '生成一键注入预览'}
                          </button>
                          <button
                            className="tiny-btn"
                            onClick={() => {
                              setInjectingId(null)
                              setInjectPreview(null)
                            }}
                          >
                            收起
                          </button>
                        </div>

                        {injectPreview && (
                          <div className="pt-1">
                            <Preview plan={injectPreview} done={close} />
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </>
          )}

          {tab === 'skills' && (
            <>
              <div className="well text-xs text-[var(--ink-secondary)]">
                参考 Pi Agent 渐进式披露设计：主控智能体默认只读取已启用技能的极简索引，按任务动态调用{' '}
                <code className="font-mono text-[var(--ink)]">load_skill</code> 按需装载指令，或在对话框直接输入{' '}
                <code className="font-mono text-[var(--ink)]">/skill 技能名</code> 显式激活。
              </div>

              {(creatingSkill || editingSkillId) && (
                <div className="rounded-lg border border-[var(--hairline)] bg-[var(--surface-raised)] p-3.5 space-y-2.5">
                  <div className="flex items-center justify-between">
                    <strong className="text-xs text-[var(--ink)]">
                      {editingSkillId ? '编辑 Agent 技能' : '新建 Agent 技能'}
                    </strong>
                    <button
                      className="tiny-btn"
                      onClick={() => {
                        setEditingSkillId(null)
                        setCreatingSkill(false)
                      }}
                    >
                      取消
                    </button>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <input
                      placeholder="技能名称（如：跨账号交叉复核）"
                      value={sName}
                      onChange={(e) => setSName(e.target.value)}
                    />
                    <input
                      placeholder="技能 slug（如 cross-audit）"
                      value={sSlug}
                      onChange={(e) => setSSlug(e.target.value)}
                    />
                  </div>
                  <input
                    className="w-full"
                    placeholder="一句话描述适用场景（主控 Agent 按此决定是否按需加载）"
                    value={sDesc}
                    onChange={(e) => setSDesc(e.target.value)}
                  />
                  <input
                    className="w-full"
                    placeholder="触发关键词（逗号分隔，如：排障, 离线, 异常）"
                    value={sTriggers}
                    onChange={(e) => setSTriggers(e.target.value)}
                  />
                  <textarea
                    rows={6}
                    className="w-full font-mono text-xs"
                    placeholder="编写该技能的详细作业步骤与工具调用规范…"
                    value={sInstructions}
                    onChange={(e) => setSInstructions(e.target.value)}
                  />
                  <div className="flex items-center justify-between">
                    <label className="flex items-center gap-1.5 text-xs text-[var(--ink-secondary)]">
                      <input
                        type="checkbox"
                        checked={sEnabled}
                        onChange={(e) => setSEnabled(e.target.checked)}
                      />
                      启用技能
                    </label>
                    <button
                      className="primary"
                      disabled={!sName.trim() || !sDesc.trim() || !sInstructions.trim() || saveSkill.isPending}
                      onClick={() => saveSkill.mutate()}
                    >
                      {saveSkill.isPending ? '保存中…' : '保存技能'}
                    </button>
                  </div>
                </div>
              )}

              <div className="space-y-2.5">
                {skills.map((s) => (
                  <div
                    key={s.id}
                    className="rounded-lg border border-[var(--hairline)] bg-[var(--surface-raised)] p-3 space-y-2"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="rail-tag">{s.enabled ? '已启用' : '已停用'}</span>
                      <strong className="text-sm text-[var(--ink)]">{s.name}</strong>
                      <code className="text-[11px] font-mono text-[var(--ink-muted)]">
                        /skill {s.slug}
                      </code>
                      <div className="ml-auto flex items-center gap-1.5">
                        <button className="tiny-btn" onClick={() => toggleSkill.mutate(s)}>
                          {s.enabled ? '停用' : '启用'}
                        </button>
                        <button className="tiny-btn" onClick={() => startEditSkill(s)}>
                          编辑
                        </button>
                        {!s.builtin && (
                          <button
                            className="tiny-btn"
                            disabled={removeSkill.isPending}
                            onClick={() => removeSkill.mutate(s.id)}
                          >
                            删除
                          </button>
                        )}
                      </div>
                    </div>
                    <p className="text-xs text-[var(--ink-secondary)]">{s.description}</p>
                    {s.triggers.length > 0 && (
                      <div className="flex flex-wrap gap-1">
                        {s.triggers.map((tr) => (
                          <span key={tr} className="rail-tag">
                            {tr}
                          </span>
                        ))}
                      </div>
                    )}
                    <details className="text-xs">
                      <summary className="cursor-pointer text-[var(--ink-muted)]">查看技能指令</summary>
                      <pre className="mt-1.5 text-[11px] font-mono whitespace-pre-wrap break-words rounded border border-[var(--hairline)] bg-[var(--surface-sunken)] p-2.5 text-[var(--ink-secondary)]">
                        {s.instructions}
                      </pre>
                    </details>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      </div>
    </Overlay>
  )
}
