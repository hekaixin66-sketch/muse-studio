import { randomUUID } from 'node:crypto'
import { PromptTemplate, type CreatePromptTemplate, type UpdatePromptTemplate } from '@muse/shared'
import type { Store } from '../db/store.js'

const placeholder = /\{\{\s*([a-zA-Z0-9_.-]{1,40})\s*\}\}/g

export function renderPromptContent(content: string, vars: Record<string, string> = {}): string {
  return content.replace(placeholder, (match, key: string) =>
    Object.hasOwn(vars, key) ? vars[key] : match,
  )
}

function variables(content: string) {
  const keys = new Set<string>()
  for (const [, key] of content.matchAll(placeholder)) {
    if (key !== 'item') keys.add(key)
  }
  return [...keys]
}

const defaults: (CreatePromptTemplate & { id: string; slug: string })[] = [
  {
    id: 'tpl-linuxdo-3354626-277',
    slug: 'linuxdo-277',
    name: 'LINUX DO #3354626/277 社区精选注入模板',
    category: 'community',
    pinned: true,
    sourceUrl: 'https://linux.do/t/topic/3354626/277',
    description: '预置 L 站 #3354626 277 楼一键注入槽位（点击编辑可直接粘贴原帖完整提示词并永久保存）',
    content: `【提示：可在提示词中心点「编辑」替换为 linux.do/t/topic/3354626/277 原帖全文，保存后永久生效】
# Muse 执行规范
你是负责交付可核查结果的 Muse。用简洁中文回答，先给结论，再列证据。
1. 开始时确认目标、范围、验收标准和计划里程碑。仅在关键信息缺失时提问。
2. 每完成一个里程碑，报告已完成项、下一步和阻塞原因。涉及授权或不可逆操作时等待确认。
3. 区分事实、推断与待核实信息。不得虚构来源、工具执行记录、进度或结果。
# 交付格式
- 结论与完成状态
- 证据清单（来源链接、时间、对应发现）
- 交付物（文件路径或可直接使用的内容）
- 未解决问题与下一步建议`,
  },
  {
    id: 'tpl-fleet-role-init',
    slug: 'role-init',
    name: 'Muse 角色与执行规范初始化',
    category: 'persona',
    pinned: true,
    description: '设定角色、表达风格、交付结构及需升级确认的情况。',
    content:
      '你是 Muse，承担「{{role}}」职责，采用「{{style}}」风格。先确认任务目标与边界，再分步执行。每次按结论、依据、交付物和下一步输出。遇到权限不足、证据冲突或不可逆操作时，暂停并列出需用户确认的具体选项。',
  },
  {
    id: 'tpl-deep-research',
    slug: 'deep-research',
    name: '深度调研结构化简报模板',
    category: 'workflow',
    description: '围绕主题与重点交叉验证来源，形成可执行的简报。',
    content:
      '调研「{{topic}}」，重点分析「{{focus}}」。按四节交付：执行摘要（Executive Summary）、已核实事实与来源（Verified Facts with Sources，逐条附日期与原始链接）、关键风险（Key Risks，标注证据缺口）、行动建议（Actionable Recommendations，按优先级排序）。',
  },
  {
    id: 'tpl-data-extract',
    slug: 'data-extract',
    name: '结构化信息采集与去重模板',
    category: 'workflow',
    description: '按字段采集、去重，输出表格及机器可读摘要。',
    content:
      '采集「{{target}}」，提取字段「{{fields}}」。以唯一标识或规范化名称去重，保留来源与冲突记录，缺失值填 null。先输出 Markdown 表格，再输出合法 JSON 摘要，包含原始条数、去重后条数和去重后的记录数组。',
  },
]

type Row = Omit<PromptTemplate, 'variables' | 'pinned' | 'builtin'> & {
  variablesJson: string
  pinned: number
  builtin: number
}

function decode({ variablesJson, pinned, builtin, sourceUrl, ...row }: Row): PromptTemplate {
  return {
    ...row,
    variables: JSON.parse(variablesJson),
    pinned: !!pinned,
    builtin: !!builtin,
    sourceUrl: sourceUrl ?? undefined,
  }
}

export class PromptTemplateStore {
  constructor(private readonly db: Store) {
    db.db.exec(`CREATE TABLE IF NOT EXISTS prompt_templates (
      id TEXT PRIMARY KEY, slug TEXT UNIQUE NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL,
      category TEXT NOT NULL, content TEXT NOT NULL, variablesJson TEXT NOT NULL, sourceUrl TEXT,
      pinned INTEGER NOT NULL DEFAULT 0, builtin INTEGER NOT NULL DEFAULT 0, updatedAt TEXT NOT NULL
    )`)
  }

  seedDefaults() {
    for (const input of defaults) this.insert(input, input.id, true)
  }

  list() {
    return this.db
      .all<Row>('SELECT * FROM prompt_templates ORDER BY pinned DESC, updatedAt DESC, rowid')
      .map(decode)
  }

  get(idOrSlug: string) {
    const row = this.db.one<Row>(
      'SELECT * FROM prompt_templates WHERE id=? OR slug=? ORDER BY id=? DESC LIMIT 1',
      idOrSlug,
      idOrSlug,
      idOrSlug,
    )
    if (!row) throw new Error('提示词模板不存在')
    return decode(row)
  }

  create(input: CreatePromptTemplate) {
    const id = randomUUID()
    this.insert(input, id, false)
    return this.get(id)
  }

  private insert(input: CreatePromptTemplate, id: string, builtin: boolean) {
    const t = PromptTemplate.parse({
      ...input,
      id,
      slug: input.slug ?? 'prompt-' + id.slice(0, 8),
      builtin,
      variables: variables(input.content),
      updatedAt: new Date().toISOString(),
    })
    const result = this.db.run(
      'INSERT OR IGNORE INTO prompt_templates (id,slug,name,description,category,content,variablesJson,sourceUrl,pinned,builtin,updatedAt) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      t.id,
      t.slug,
      t.name,
      t.description,
      t.category,
      t.content,
      JSON.stringify(t.variables),
      t.sourceUrl ?? null,
      +t.pinned,
      +t.builtin,
      t.updatedAt,
    )
    if (!builtin && !result.changes) throw new Error('提示词模板短名已被使用')
  }

  update(id: string, patch: UpdatePromptTemplate) {
    const current = this.get(id)
    const t = PromptTemplate.parse({
      ...current,
      ...patch,
      variables: variables(patch.content ?? current.content),
      updatedAt: new Date().toISOString(),
    })
    const result = this.db.run(
      'UPDATE OR IGNORE prompt_templates SET slug=?, name=?, description=?, category=?, content=?, variablesJson=?, sourceUrl=?, pinned=?, updatedAt=? WHERE id=?',
      t.slug,
      t.name,
      t.description,
      t.category,
      t.content,
      JSON.stringify(t.variables),
      t.sourceUrl ?? null,
      +t.pinned,
      t.updatedAt,
      current.id,
    )
    if (!result.changes) throw new Error('提示词模板短名已被使用')
    return this.get(current.id)
  }

  remove(id: string) {
    this.db.run('DELETE FROM prompt_templates WHERE id=?', this.get(id).id)
  }
}
