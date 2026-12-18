# Muse Fleet Manager — 架构设计文档 (v1)

> 本地轻量化管理 50+ 个 Meta Muse (`muse.ai`) 个人智能体账号的控制平面、实时看板、今日足迹复盘与主控智能体调度系统。

## 1. 核心目标与验收指标

### 业务目标
1. **极度轻量地本地管理 50+ Muse 账号**（Windows 单机常驻，零常驻浏览器进程）。
2. **实时掌控全局**：看板一眼看清每个 Muse 此刻在干什么、处于什么状态、谁卡在人工审批、谁掉线。
3. **清晰复盘今日产出**：支持按单号查看「今日时间线（Today's Log）」、按批次对比 50 路结果、并生成可重算的「今日复盘」。
4. **一个主控智能体统一指挥**：支持在看板内或通过本地 MCP Server 派发批次任务，并基于数据库确定性指标 + 分层摘要（Map-Reduce）汇总整体进度。

### 性能与安全目标（50~100 账号）
- 常驻浏览器实例：`0`（仅人工登录/续期时按需呼出单窗口，结束后关闭）
- 后端静默内存占用：`≤ 250 MB`，空闲 CPU：`≤ 2%`
- 本地事件到看板刷新延迟：`P95 < 500 ms`
- 默认并发安全阈值：全局同时派发 `≤ 5`（含随机抖动），v1 单账号同时最多 `1` 个受控任务
- 凭据安全：Windows DPAPI (`CurrentUser`) 保护本地密钥/会话，严禁提交到 Git，日志自动脱敏
- 合规与审批边界：严格保留 Sentinel 人工审批机制（v1 为集中只读审批收件箱 + 跳转原生审批），不绕过验证码、登录校验或安全控制

---

## 2. 技术栈选型

| 层级 | 选型 | 说明 |
| :--- | :--- | :--- |
| 运行时 | Node.js LTS (v22+) + TypeScript + pnpm Workspace | 单进程事件循环管理 50+ 并发连接，前后端与 MCP 共享类型 |
| 后端服务 | Fastify + SSE (`Server-Sent Events`) + Zod | 低内存开销，实时事件流单向推送到看板 |
| 数据存储 | SQLite (WAL 模式) + 单写者串行/批处理管道 | 零外部数据库依赖，防 50 路并发写锁与日志膨胀 |
| 前端看板 | React + Vite + Tailwind CSS + TanStack Query | 轻量高密度运营看板，支持实时状态刷新 |
| 凭据保护 | Windows DPAPI (`CurrentUser`) | 保护本地凭据库密钥，不写明文秘钥 |
| 主控智能体 | OpenAI 兼容模型客户端（可选开关）+ 本地 MCP Server (`stdio`) | 确定性进度计算 + 可选 LLM 分层汇总 |

---

## 3. 系统架构与目录规划

```text
muse/
├── docs/
│   └── ARCHITECTURE.md          # 本架构设计文档
├── packages/
│   └── shared/                  # 前后端与 MCP 共享的 Zod Schema、三态类型、API/SSE/Driver 契约
├── apps/
│   ├── server/                  # Node.js + TypeScript 控制平面（Fastify + SSE + 调度器 + SQLite）
│   │   ├── src/
│   │   │   ├── db/              # SQLite WAL 初始化、Schema 迁移、单写者批处理引擎
│   │   │   ├── vault/           # Windows DPAPI 凭据加密存储
│   │   │   ├── drivers/         # MuseDriver 统一契约 + MockDriver(50号仿真) + ProtocolDriver(Phase 0脚手架) + ConnectorDriver预留
│   │   │   ├── core/            # 账号池、三态归约器、批处理派单(防重/抖动)、历史对账、SSE 事件总线、今日日报聚合
│   │   │   ├── agent/           # 确定性进度报告、TaskDigest 分层汇总、OpenAI 兼容主控智能体、MCP Server 入口
│   │   │   └── routes/          # Fastify REST API + SSE 流接口
│   └── web/                     # React + Vite + Tailwind 实时看板
└── data/                        # 运行时本地数据（SQLite DB、加密 Vault、产物目录，已加入 .gitignore）
```

---

## 4. 核心领域模型

### 4.1 三态分离模型（关键修正）
每个 Muse 账号的状态由三个正交维度表达，避免单一 `status` 掩盖真实情况：
- **Connection（连接态）**：`online` | `reconnecting` | `auth_required` | `unavailable`
- **Execution（执行态）**：`idle` | `queued` | `dispatching` | `running` | `waiting_approval` | `completed` | `failed` | `delivery_uncertain`
- **Freshness（观测新鲜度）**：`live` | `reconciled` | `stale` | `unknown`

### 4.2 统一 `MuseDriver` 契约与能力声明
驱动必须显式声明自身能力，看板据此诚实展示（例如拉取型驱动显示“3 分钟前同步”而非误导性的实时绿灯）：
- `capabilities()`: `{ liveEvents, threadedEvents, historyReconciliation, dedicatedConversations, remoteTaskIds, idempotentDispatch, approvalVisibility, cancellation }`
- `connect(accountId)` / `disconnect(accountId)` / `getIdentity(accountId)`
- `dispatch(request)` → 返回持久化回执；发后断联未确认则进入 `delivery_uncertain`，需先走 `reconcile` 核查再决定后续动作
- `subscribe(accountId, signal)` → `AsyncIterable<MuseEvent>`
- `reconcile(accountId, cursor)` → 历史消息与滞后产物对账
- `getPendingApprovals(accountId)` → 拉取待人工审批项

### 4.3 数据库 Schema（轻量事件日志 + 物化当前态）
所有时间字段统一存储 **UTC ISO 时间戳**，按可配置时区（默认 `Asia/Shanghai`）计算“今日”边界。

| 表名 | 职责 |
| :--- | :--- |
| `accounts` | 账号基础信息、显示名、标签、驱动类型、元数据配置 |
| `account_state` | 三态物化快照、当前任务 ID、当前步骤文案、最后活跃/同步时间 |
| `batches` | 批次主指令、路由策略、冻结的目标账号列表、创建时间 |
| `tasks` | 单个 Muse 领到的子任务、执行态、远端会话 ID、最终文本结果、版本号 |
| `dispatch_attempts` | 持久化派单流水、幂等键、远端确认回执（防止断网重复执行） |
| `events` | 有意义的活动日志（状态迁移、步骤变化、审批、终态）；**逐字流与心跳不落库** |
| `sync_cursors` | 每账号/每会话的历史对账游标 |
| `approvals` | 待处理与已处理的 Sentinel 审批元数据（v1 只读聚合 + 外部跳转） |
| `artifacts` | 任务产出文件引用（大文件落本地磁盘，库内存路径与校验和） |
| `task_digests` | 单任务结构化摘要（按结果 Hash + 模型/提示词版本缓存） |
| `daily_digests` | 每日每号汇总缓存（可从 `events` + `tasks` 随时重算） |
| `batch_summaries` | 批次分层汇总报告与证据引用 |

---

## 5. 主控智能体与 MCP 工具设计

### 确定性护栏
- **事实归数据库**：完成数、失败数、待审批数、不确定投递数、完成百分比全部由 SQLite 确定性计算。
- **解读归 LLM**：仅用于提炼多路结果结论、发现冲突点与异常项、生成可读简报（支持显式开启/关闭外部 LLM 调用）。
- **防提示词注入**：所有 Muse 回复均标记为不可信数据，绝不自动触发新派单或权限变更。

### 分层汇总（Map-Reduce）
`50 路原始输出 -> 50 份结构化 TaskDigest (~300 token/份) -> 按 10 份一组生成中间汇总 -> 最终带 SQL 指标与证据链接的总简报`

### 暴露的 9 个标准工具（看板内主控 & MCP Server 共用）
1. `list_muses`
2. `get_muse_status`
3. `get_today_activity`
4. `preview_batch`（先解析并冻结目标账号计划）
5. `dispatch_batch`（带幂等键执行已确认计划）
6. `get_batch_status`
7. `get_task_result`
8. `collect_and_summarize`
9. `list_pending_approvals`

---

## 6. 看板 4 大核心视图

1. **Now（实时舰队墙）**：50+ 账号紧凑卡片/表格切换，按三态筛选，展示此刻步骤、已耗时、新鲜度与连接健康度；点击展开右侧实时流 + 今日时间线抽屉。
2. **Batches（批次任务看板）**：按 `Queued → Running → Needs Approval → Completed / Failed / Review` 追踪批次进度，支持结果横向对比与 Markdown/CSV 导出。
3. **Today（今日足迹与全盘日报）**：按 `Asia/Shanghai` 切分今日，汇总每个 Muse 今天完成的任务、产出、异常与耗时，支持历史日期回溯。
4. **Approvals（集中审批收件箱）**：聚合全部待审批请求，清晰展示账号、操作内容、关联任务与发生时间，并提供跳转原生 Muse 审批页的入口。

---

## 7. 四阶段实施路线

- **Phase 0（协议可行性门禁）**：提供 `muse-pilot` 验证 CLI / `ProtocolDriver` 脚手架，先用 1~3 个授权测试号验证连通性、身份核验、实时事件、历史对账、滞后产物、审批可见性与 Windows 休眠恢复。
- **Phase 1（可用本地 MVP）**：交付完整单进程控制面 + SQLite WAL + 50 号高保真 `MockDriver` + 4 大视图实时看板 + 确定性批次/今日报告 + 可选 OpenAI 兼容主控智能体 + MCP Server 基础入口。
- **Phase 2（3 → 10 → 25 → 50 渐进扩量与压测）**：验证 24~72h 长稳运行、重连风暴抖动、过期续期队列、零错配与零误重发。
- **Phase 3（智能编排进阶）**：完善全量分层摘要、标签/空闲路由、任务分片、定时日报与可选 Tauri 桌面打包。
