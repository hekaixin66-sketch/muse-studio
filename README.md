<div align="center">

<img src="assets/icon.svg" width="72" height="72" alt="MUSE Studio" />

# MUSE // Fleet Studio

**本地轻量化 50+ Meta Muse (`muse.ai`) 智能体舰队控制平面 · 黑白机能二次元实时指挥台**

**简体中文** · **[English](README.en.md)**

*Lightweight Local Control Plane, 60fps Monochrome ACG Office Canvas, AI Orchestrator, REST Dispatch API & MCP Server for Managing 50+ Meta Muse Agents.*

[![OS](https://img.shields.io/badge/OS-Windows%20%7C%20macOS%20%7C%20Linux-101010?style=flat-square)](docs/LOCAL.md)
[![Node.js >= 22.17](https://img.shields.io/badge/Node.js-%E2%89%A522.17-101010?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-101010?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![SQLite WAL](https://img.shields.io/badge/SQLite-WAL%20Built--in-101010?style=flat-square&logo=sqlite&logoColor=white)](https://nodejs.org/api/sqlite.html)
[![LINUX DO](https://img.shields.io/badge/LINUX%20DO-%E5%AD%A6AI%E4%B8%8AL%E7%AB%99-101010?style=flat-square)](https://linux.do)
[![License: MIT](https://img.shields.io/badge/License-MIT-101010?style=flat-square)](LICENSE)

</div>

---

## 视觉预览 / Preview

### 暗夜黑曜模式 · 实时 2D 办公室总览 (`Obsidian Noir`)
![MUSE Studio Dark Overview](assets/screenshots/overview-dark.png)

### 极白机能模式 · 千禧年科研所视图 (`Alabaster Mecha`)
![MUSE Studio Light Overview](assets/screenshots/overview-light.png)

### 舰队档案名册 (`Fleet Operative Roster`)
![MUSE Studio Fleet Roster](assets/screenshots/fleet-dark.png)

---

## 核心特性

- **极度轻量单进程控制面**：基于 Node.js 22 内置 `node:sqlite`（WAL 模式）与 Fastify + SSE，零常驻浏览器进程；50 账号并发压测 RSS 仅 **~85 MB**，空闲 CPU `< 2%`。
- **黑白双极 · 机能二次元界面**：一键无缝切换 **暗夜黑曜 (`dark`)** / **极白机能 (`light`)**，全站离线打包 `Oxanium + Space Grotesk + JetBrains Mono + Noto Sans SC` 字体栈，无任何外部 CDN 依赖。
- **60fps 实时 2D 二次元办公室**：
  - 确定性生成的 50 只可收藏手办级二次元 Muse（休眠 `Zzz` / 工作 / 忙碌 / 待审批 / 异常 / 离线动态表情与动作）；
  - 公共区排他占位 + 5 大专属工作区 + 午睡咖啡区 + Sentinel 审批台 + 机房检修角 + 平滑分组推镜聚焦 + 屏幕空间清晰名牌与去重任务气泡。
- **真实 Meta Muse (`muse.ai`) 原生接入**：
  - 独立 Python Sidecar（`muse-cli` + `curl_cffi`）按代理出口分桶隔离，支持全局 / 单账号 **直连 / Clash 订阅解析与节点选择 / 静态独享 IP**；
  - 支持 Chrome / Edge / Chromium / Brave 独立 Profile 扫码登录与手动 Cookie 导入（无桌面 Linux VPS 自动切换 Cookie 导入模式）；
  - 跨平台加密凭据保险库（AES-256-GCM 信封加密，主密钥自动托管于 **Windows DPAPI / macOS Keychain / Linux Secret Service**，Headless 服务器支持 `keyfile (0600)` / 环境变量 / `scrypt` 口令）；
  - 抽屉内建 **极速双向多媒体对话**（SQLite 本地快照 SWR 秒开 + SSE 静默刷新 + **Noise 隧道真多路复用** + 200 MiB 媒体磁盘 LRU 缓存 + 乐观发送 + `beforeSeq` 向上翻页 + 自适应轮询 + 悬停预热；支持发送图片/文件/视频、Markdown / HTTP `Range` 视频 / 音频 / 沙箱化 HTML 预览）、**原生连接器管理（「连接器」标签页：管理该 Muse 绑定的 Gmail / Calendar / GitHub / Slack / Notion 及自定义连接器的 OAuth 授权、多账号子账号、重连、Webhook 与断开）**与 **VM 实时浏览器画面**。
- **独立群聊管理中心 & Muse Network 原生互联（「05 群聊」+「06 互联」）**：
  - **群聊管理台 & 多 Muse 协作室（「群聊」）**：独立一级工作台，提供活跃统计、关键词搜索、运行中/已归档/驱动筛选、置顶（`PIN`）、克隆、归档/恢复、卡片与表格视图切换，以及从 **舰队墙多选「拉群协作」** 与 **`Cmd/Ctrl+K` 命令面板** 一键直达；
  - **沉浸式协作室 & 可折叠群管理面板**：支持 2–12 位同驱动 Muse 并发广播与 1–3 轮接力圆桌、实时进度条与轮次聚焦、Ghost 思考占位行、输入框 `@` 键盘/输入法安全补全、失败回复一键重试、右侧三 Tab 群管理面板（成员增删改角色调序 + Protocol 专用会话查看/重置、群规 `rules` 与上下文窗口 `historyLimit` 设置 + 清空记录、Protocol 群内互联状态矩阵与一键 Auto-Mesh）以及完整 `.md` 导出；
  - **Muse Network 原生互联独立页（「互联」）**：打通 `muse-cli` 原生 `peers.*` Trusted Network 协议，支持单账号 `muse_id`/已连 Peer/邀请链接/收件箱/待确认请求与动态管理，以及多选 2–20 个真实账号一键编排 Auto-Mesh 全互联网格。
- **多模型 AI 支持与 Pi 风格舰队主控智能体**：
  - 内置 **OpenAI / DeepSeek / 硅基流动 / OpenRouter / 本地 Ollama（免 Key）** 预设，支持 LLM 请求自动走全局代理、模型列表拉取与连通性测试；
  - 参考 **Pi Agent** 设计：支持 **一键提示词注入中心**（单号直注 / 全舰队批量注入 / `/模板别名` 快捷触发）、**按需加载 Skills 技能库**、**SQLite 持久化会话树与任意节点分叉 (`/tree` & Fork)**、**`/compact` 上下文压缩导出**与**运行中 Steering 实时纠偏**；
  - 新建批次内置 **AI 拆解分片（最高 50 路）**，支持 **广播 / 分片并发 (`{{item}}`) / 负载均衡挑单 (`least_busy`)**，以及确定性 SQL 指标 + 10 路分层 Map-Reduce 批次总结。
- **受控外部任务分发接口（REST API + Connector Hub v2 + 12 工具 MCP Server）**：
  - 签发本地加密保险库保护的专属分发密钥，供外部脚本、n8n 或其他 AI 编排器调用 `POST /api/dispatch/submit`（支持 `dryRun` 预演、`[API]` 审计标记与单账号串行防重）；
  - **Muse Connector Hub v2 & 零依赖 Worker SDK（`scripts/connector-worker.mjs`）**：支持长轮询即时唤醒（`waitSec=0..25`）、心跳续租与实时 SSE 流式输出、活跃任务取消、严格租约 `409` 保护、跨账号隔离的多模态附件直传下载，以及前端连接器实时控制台；
  - 内置标准 `stdio` MCP Server（12 工具）与定时巡检/自动日报归档。
- **安全与合规边界**：
  - 真实账号与模拟账号严格隔离，严禁跨驱动混发；
  - 严守 Sentinel 人工审批红线，绝不绕过验证码、登录校验或原生审批控制。

---

## 快速开始

### 环境要求
- **OS**：**Windows 10/11**、**macOS 13+**（Apple Silicon & Intel）、**Linux**（Ubuntu / Debian / Fedora / Arch 桌面端及 Headless VPS）
- **Node.js**：`>= 22.17`（内置 `node:sqlite`，全平台零 C++ 编译工具链）
- **pnpm**：`10.x`
- **Python 3.10+**（可选：仅接入真实 `muse.ai` 账号时需要）

### 1. 安装依赖并启动开发看板

```bash
pnpm install --frozen-lockfile
pnpm dev
```

访问 **http://127.0.0.1:5173** 即可进入 Muse Studio。

### 2. 初始化真实 `muse.ai` Python Sidecar（可选）

```bash
pnpm setup:python
```

脚本会在 `apps/server/python/.venv` 自动创建隔离虚拟环境并安装 `muse-cli` 与 `curl_cffi`（支持 Windows / macOS / Linux），不会污染全局 Python。完成后即可在前端「新增账号 → 真实账号」中通过浏览器登录或导入 Cookie 接入真实 Muse。

### 3. 单进程生产运行 & 跨平台开机自启

```bash
# 一键构建、启动并自动打开浏览器
pnpm launch

# 或手动构建启动
pnpm build
pnpm start

# 注册 / 查看 / 卸载当前用户开机自启（无需管理员权限）
# Windows: Startup 快捷方式 | macOS: LaunchAgents plist | Linux: systemd --user
pnpm startup:install
pnpm startup:status
pnpm startup:uninstall
```

生产界面与 API 统一监听 **`http://127.0.0.1:4317`**（仅回环地址）。若部署在无桌面 Linux VPS，推荐通过 SSH 隧道安全访问：`ssh -N -L 4317:127.0.0.1:4317 user@your-vps`。

---

## 外部任务分发接口（REST & MCP）

在右上角 **设置 → 任务分发接口** 中签发 `md_...` 分发密钥后，外部系统即可程序化调用：

```bash
# 1. 预演分片派单（dryRun: true 仅返回解析后的目标计划，不实际下发）
curl -X POST http://127.0.0.1:4317/api/dispatch/submit \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <YOUR_DISPATCH_API_KEY>" \
  -d '{
    "instruction": "调研 {{item}} 的最新动态并输出要点",
    "strategy": "shard",
    "items": ["OpenAI", "Anthropic", "Google DeepMind"],
    "dryRun": true
  }'
```

更多接口明细、AI 模型配置、Custom Connector 与 12 个 MCP 工具说明请参阅：
- 本地运行与运维指南：[docs/LOCAL.md](docs/LOCAL.md)
- 系统架构与三态领域模型：[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)

---

## 工程验证命令

```powershell
pnpm verify      # 一键运行 typecheck + build + 单元测试 + 50 账号压测
pnpm test:ui     # Fastify & Vite 双模式 Playwright 全流程冒烟（含黑白主题切换与移动端零溢出）
```

---

## 项目结构

```text
muse/
├── apps/
│   ├── server/           # Fastify 控制面、SQLite WAL、调度器、AI/MCP、Python Sidecar
│   └── web/              # React 19 + Vite + Tailwind v4 黑白机能二次元实时看板
├── packages/
│   └── shared/           # 前后端与 MCP 共享的 Zod Schema 与领域契约
├── scripts/              # 跨平台 Node 脚本：Python 初始化、一键启动与 Win/macOS/Linux 自启管理
├── docs/                 # 架构设计文档与本地运维手册
└── assets/               # 品牌图标与项目截图
```

---

## 升级迭代路线图 (Roadmap)

- **`v0.1.0`**：单进程控制面、真实 `muse.ai` Sidecar + 代理分桶、黑白双主题机能二次元前端、AI 多模型与分片拆解、受控分发 API + 12 工具 MCP Server。
- **`v0.2.0`（当前版 · 全平台原生支持）**：全面支持 **Windows / macOS / Linux（桌面 & Headless VPS）**；跨平台 AES-256-GCM 凭据保险库（DPAPI / Keychain / Secret Service / keyfile）；跨平台浏览器探测与 Headless 自动降级；Node 化统一脚本与 `launchd` / `systemd --user` / Startup 自启管理；3-OS GitHub Actions CI 全链路验证。
- **`v0.3.0`（多智能体协作编排与代理增强）**：DAG 多阶段任务流水线（上游 Muse 产出自动作为下游输入）、多代理订阅自动测速与故障转移、Webhook 回调通知（飞书 / 钉钉 / Discord / Telegram）、产物全文检索与版本对比。
- **`v1.0.0`（桌面端与生态）**：Tauri / Electron 轻量化托盘桌面安装包、插件化 Driver SDK、社区分享任务模板市场。

---

## 参考项目与致谢 (References)

本项目在真实 `muse.ai` 协议接入与多账号管理架构设计中参考并受益于以下优秀开源项目，特此致谢：

- **[Mengv0320/muse-hub](https://github.com/Mengv0320/muse-hub)** — 真实 Meta Muse 接入思路、会话交互与多账号连接方案的重要参考项目
- **[muse-cli](https://pypi.org/project/muse-cli/)** — 提供 `muse.ai` 底层网关协议与会话通信支持

---

## 社区推荐 · 学 AI 上 L 站

> **学 AI，上 L 站！** 欢迎加入 **[LINUX DO (linux.do)](https://linux.do)** —— 真诚、友善、团结、专业，一起探索 AI Agent、开源工具与前沿技术生态。

---

## 合作与联系 (Contact)

如有项目合作、定制开发、交流探讨或 Issue 反馈，欢迎通过邮件联系我：

- **Email**：[hekaixin66@gmail.com](mailto:hekaixin66@gmail.com)

---

## 安全与开源协议

- 请勿将 `data/` 目录、`.env` 或任何账号 Cookie / API Key 提交至 Git 仓库（已在 `.gitignore` 中默认拦截）。
- 安全问题报告请参阅 [SECURITY.md](SECURITY.md)；参与贡献请参阅 [CONTRIBUTING.md](CONTRIBUTING.md)。
- 本项目基于 [MIT License](LICENSE) 开源。
