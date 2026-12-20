import { randomUUID } from 'node:crypto'
import {
  AgentNode,
  type AgentSession,
  type AgentTreeResponse,
  type ChatHistoryItem,
  type UpdateAgentSession,
} from '@muse/shared'
import type { Store } from '../db/store.js'

const sessionQuery = `SELECT s.*, count(n.id) AS nodeCount,
  max(1, count(n.id) FILTER (WHERE NOT EXISTS (
    SELECT 1 FROM agent_nodes child WHERE child.parentId=n.id
  ))) AS branchCount
  FROM agent_sessions s LEFT JOIN agent_nodes n ON n.sessionId=s.id`

type NodeRow = Pick<AgentNode, 'id' | 'sessionId' | 'parentId' | 'role' | 'content' | 'createdAt'> & {
  label: string | null
  metaJson: string | null
}

function decode({ metaJson, label, ...row }: NodeRow): AgentNode {
  return { ...JSON.parse(metaJson ?? '{}'), ...row, ...(label ? { label } : {}) }
}

export class AgentSessionStore {
  private steering = new Map<string, string[]>()

  constructor(private readonly db: Store) {
    db.db.exec(`
      CREATE TABLE IF NOT EXISTS agent_sessions (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, activeNodeId TEXT, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agent_nodes (
        id TEXT PRIMARY KEY, sessionId TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
        parentId TEXT, role TEXT NOT NULL, content TEXT NOT NULL, metaJson TEXT, label TEXT, createdAt TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS agent_nodes_session ON agent_nodes(sessionId);
      CREATE INDEX IF NOT EXISTS agent_nodes_parent ON agent_nodes(parentId);
      CREATE TRIGGER IF NOT EXISTS agent_nodes_activate AFTER INSERT ON agent_nodes
      BEGIN
        UPDATE agent_sessions SET activeNodeId=NEW.id, updatedAt=NEW.createdAt WHERE id=NEW.sessionId;
      END;
    `)
  }

  pushSteering(sessionId: string, note: string) {
    this.requireSession(sessionId)
    const queue = [...this.peekSteering(sessionId), note].slice(-10)
    this.steering.set(sessionId, queue)
    return [...queue]
  }

  peekSteering(sessionId: string) {
    return [...(this.steering.get(sessionId) ?? [])]
  }

  drainSteering(sessionId: string) {
    const pending = this.peekSteering(sessionId)
    this.steering.delete(sessionId)
    return pending
  }

  listSessions() {
    return this.db.all<AgentSession>(
      sessionQuery + ' GROUP BY s.id ORDER BY s.updatedAt DESC, s.rowid DESC',
    )
  }

  private requireSession(id: string) {
    const session = this.db.one<AgentSession>(sessionQuery + ' WHERE s.id=? GROUP BY s.id', id)
    if (!session) throw new Error('主控会话不存在')
    return session
  }

  ensureSession(sessionId?: string, defaultTitle?: string) {
    return sessionId ? this.requireSession(sessionId) : this.createSession(defaultTitle)
  }

  createSession(title?: string) {
    const id = randomUUID()
    const now = new Date().toISOString()
    this.db.run(
      'INSERT INTO agent_sessions (id,title,createdAt,updatedAt) VALUES (?,?,?,?)',
      id,
      title?.trim().slice(0, 100) || '新会话',
      now,
      now,
    )
    return this.requireSession(id)
  }

  private validateNode(sessionId: string, nodeId: string | null) {
    if (
      nodeId !== null &&
      !this.db.one('SELECT 1 FROM agent_nodes WHERE sessionId=? AND id=?', sessionId, nodeId)
    ) {
      throw new Error('节点不属于当前会话')
    }
  }

  updateSession(id: string, patch: UpdateAgentSession) {
    const current = this.requireSession(id)
    const active = patch.activeNodeId === undefined ? current.activeNodeId : patch.activeNodeId
    this.validateNode(id, active)
    this.db.run(
      'UPDATE agent_sessions SET title=?, activeNodeId=?, updatedAt=? WHERE id=?',
      patch.title ?? current.title,
      active,
      new Date().toISOString(),
      id,
    )
    return this.requireSession(id)
  }

  deleteSession(id: string) {
    if (!this.db.run('DELETE FROM agent_sessions WHERE id=?', id).changes)
      throw new Error('主控会话不存在')
    this.steering.delete(id)
  }

  appendNode(input: {
    sessionId: string
    parentId: string | null
    role: AgentNode['role']
    content: string
    meta?: Partial<AgentNode>
    label?: string
  }): AgentNode {
    this.validateNode(input.sessionId, input.parentId)
    const { meta, ...fields } = input
    const node = AgentNode.parse({
      ...meta,
      ...fields,
      id: randomUUID(),
      createdAt: new Date().toISOString(),
    })
    const { id, sessionId, parentId, role, content, createdAt, label, ...metadata } = node
    // The trigger advances the active pointer atomically with this insert.
    this.db.run(
      'INSERT INTO agent_nodes (id,sessionId,parentId,role,content,metaJson,label,createdAt) VALUES (?,?,?,?,?,?,?,?)',
      id,
      sessionId,
      parentId,
      role,
      content,
      JSON.stringify(metadata),
      label ?? null,
      createdAt,
    )
    return node
  }

  getTree(sessionId: string): AgentTreeResponse {
    const session = this.requireSession(sessionId)
    const nodes = this.db
      .all<NodeRow>('SELECT * FROM agent_nodes WHERE sessionId=? ORDER BY rowid', sessionId)
      .map(decode)
    const index = new Map(nodes.map((n) => [n.id, n]))
    const path: AgentNode[] = []
    let id = session.activeNodeId
    while (id) {
      const node = index.get(id)!
      path.push(node)
      id = node.parentId
    }
    return { session, nodes, activePath: path.reverse(), pendingSteering: this.peekSteering(sessionId) }
  }

  getContextHistory(sessionId: string, fromNodeId: string | null, maxTurns = 20): ChatHistoryItem[] {
    if (fromNodeId === null || maxTurns <= 0) return []
    this.validateNode(sessionId, fromNodeId)
    // Walk only this branch and stop at the most recent memory checkpoint.
    const rows = this.db.all<Pick<AgentNode, 'role' | 'content'>>(
      `WITH RECURSIVE path(parentId,role,content,depth) AS (
        SELECT parentId,role,content,1 FROM agent_nodes WHERE id=? AND sessionId=?
        UNION ALL
        SELECT n.parentId,n.role,n.content,p.depth+1 FROM agent_nodes n JOIN path p ON n.id=p.parentId
        WHERE p.role!='compact' AND p.depth<? AND n.sessionId=?
      ) SELECT role,content FROM path ORDER BY depth DESC`,
      fromNodeId,
      sessionId,
      maxTurns,
      sessionId,
    )
    return rows.map(({ role, content }) =>
      role === 'compact'
        ? { role: 'assistant', content: '【会话记忆】\n' + content }
        : { role, content },
    )
  }

  exportMarkdown(sessionId: string) {
    const { session, activePath } = this.getTree(sessionId)
    const headings = { user: '用户', assistant: '主控智能体', compact: '会话压缩检查点' }
    const lines = ['# ' + session.title, '']
    for (const node of activePath) {
      lines.push(`## ${headings[node.role]} · ${node.createdAt}`, '', node.content, '')
      for (const entry of node.toolTrace ?? []) {
        lines.push(`- 工具 ${entry.name}（${entry.ok ? '成功' : '失败'}）：${entry.summary}`)
      }
      if (node.preview) {
        const p = node.preview
        lines.push(`- 批次预览 ${p.id} · ${p.route} · ${p.targets.length} 个账号`, '', p.instruction)
      }
      if (node.toolTrace?.length || node.preview) lines.push('')
    }
    return lines.join('\n')
  }
}
