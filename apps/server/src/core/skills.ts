import { randomUUID } from 'node:crypto'
import { AgentSkill, type CreateAgentSkill, type UpdateAgentSkill } from '@muse/shared'
import type { Store } from '../db/store.js'

const defaults: (CreateAgentSkill & { slug: string })[] = [
  {
    slug: 'fleet-diagnostics',
    name: '舰队健康排障与自愈',
    description: '定位离线、过时与投递待核查账号，按驱动恢复并复查。',
    triggers: ['离线', '排障', '对账', '恢复登录'],
    instructions: `先用 get_fleet_summary 和 list_muses 按驱动分组，分别检查连接异常、stale、delivery_uncertain。
对过时或投递不确定的账号调用 reconcile_muse，禁止重发待核查任务。对仍离线且已授权的账号用 restore_muse_auth 恢复会话。
用 get_muse_status 复查。按驱动报告根因、证据、恢复结果和仍需人工登录的账号，无法确认根因时明确标注。`,
  },
  {
    slug: 'shard-orchestrator',
    name: '50 路分片并发编排',
    description: '按可用容量均衡分片，在单一驱动内生成派发预览。',
    triggers: ['并发', '分片', '拆解任务'],
    instructions: `用 get_fleet_summary 查看容量，再用 list_muses 核对指定驱动与标签下的空闲账号。多驱动时先让用户选择范围。
调用 plan_batch 拆成独立、工作量相近的分片。用 preview_batch 指定单一 driver、strategy=shard、含 {{item}} 的指令与 items，limit 不超过空闲账号数和 50。
核对每个分片恰好分配一次，展示覆盖范围与负载，等待用户确认。`,
  },
  {
    slug: 'prompt-rollout',
    name: '提示词模板规范化注入',
    description: '核对模板变量和目标范围，生成待确认的注入卡片。',
    triggers: ['提示词', '注入', '模板'],
    instructions: `调用 list_prompt_templates 选择模板并检查变量清单。根据用户输入填写 {{variables}}，缺失必要值时先询问，不猜测。
用 list_muses 核对驱动、标签和账号，禁止混合驱动。将模板 ID、变量和限定范围传给 preview_prompt_injection，展示冻结的目标与内容，等待用户确认。`,
  },
  {
    slug: 'quality-audit',
    name: '批次结果交叉复核与日报复盘',
    description: '按任务证据核验批次成果，整理风险与跟进建议。',
    triggers: ['复核', '质检', '日报', '复盘'],
    instructions: `用 get_batch_status 核查完成度和异常，调用 collect_and_summarize 交叉比对结果。引用批次 ID、任务 ID 和来源，标出冲突或缺证结论。
用 suggest_followup_plan 建议复查范围，再用 get_today_activity 核对当日活动。按已证实发现、风险、待办输出，不自动派发。`,
  },
]

type Row = Omit<AgentSkill, 'triggers' | 'enabled' | 'builtin'> & {
  triggersJson: string
  enabled: number
  builtin: number
}

function decode({ triggersJson, enabled, builtin, ...row }: Row): AgentSkill {
  return { ...row, triggers: JSON.parse(triggersJson), enabled: !!enabled, builtin: !!builtin }
}

export class SkillStore {
  constructor(private readonly db: Store) {
    db.db.exec(`CREATE TABLE IF NOT EXISTS agent_skills (
      id TEXT PRIMARY KEY, slug TEXT UNIQUE NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL,
      triggersJson TEXT NOT NULL, instructions TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
      builtin INTEGER NOT NULL DEFAULT 0, updatedAt TEXT NOT NULL
    )`)
  }

  seedDefaults() {
    for (const skill of defaults) this.insert(skill, 'skill-' + skill.slug, true)
  }

  list() {
    return this.db.all<Row>('SELECT * FROM agent_skills ORDER BY updatedAt DESC, rowid').map(decode)
  }

  get(idOrSlug: string) {
    const row = this.db.one<Row>(
      'SELECT * FROM agent_skills WHERE id=? OR slug=? ORDER BY id=? DESC LIMIT 1',
      idOrSlug,
      idOrSlug,
      idOrSlug,
    )
    if (!row) throw new Error('技能不存在')
    return decode(row)
  }

  create(input: CreateAgentSkill) {
    const id = randomUUID()
    this.insert(input, id, false)
    return this.get(id)
  }

  private insert(input: CreateAgentSkill, id: string, builtin: boolean) {
    const s = AgentSkill.parse({
      ...input,
      id,
      slug: input.slug ?? 'skill-' + id.slice(0, 8),
      builtin,
      updatedAt: new Date().toISOString(),
    })
    const result = this.db.run(
      'INSERT OR IGNORE INTO agent_skills (id,slug,name,description,triggersJson,instructions,enabled,builtin,updatedAt) VALUES (?,?,?,?,?,?,?,?,?)',
      s.id,
      s.slug,
      s.name,
      s.description,
      JSON.stringify(s.triggers),
      s.instructions,
      +s.enabled,
      +s.builtin,
      s.updatedAt,
    )
    if (!builtin && !result.changes) throw new Error('技能短名已被使用')
  }

  update(id: string, patch: UpdateAgentSkill) {
    const current = this.get(id)
    const s = AgentSkill.parse({ ...current, ...patch, updatedAt: new Date().toISOString() })
    const result = this.db.run(
      'UPDATE OR IGNORE agent_skills SET slug=?, name=?, description=?, triggersJson=?, instructions=?, enabled=?, updatedAt=? WHERE id=?',
      s.slug,
      s.name,
      s.description,
      JSON.stringify(s.triggers),
      s.instructions,
      +s.enabled,
      s.updatedAt,
      current.id,
    )
    if (!result.changes) throw new Error('技能短名已被使用')
    return this.get(current.id)
  }

  remove(id: string) {
    this.db.run('DELETE FROM agent_skills WHERE id=?', this.get(id).id)
  }

  buildSkillCatalogText() {
    return this.list()
      .filter((s) => s.enabled)
      .map((s) =>
        `- ${s.slug} · ${s.name}：${s.description} ${s.triggers.join('、')}`.replace(/\s+/g, ' ').trim(),
      )
      .join('\n')
  }
}
