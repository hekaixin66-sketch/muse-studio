# Muse Studio 本地运行与运维指南（Windows / macOS / Linux）

运行环境：**Windows 10/11**、**macOS 13+**（Apple Silicon & Intel）、**Linux**（桌面发行版 & Headless VPS），需 **Node.js 22.17+** 与 **pnpm 10**。SQLite 使用 Node 22 内置 `node:sqlite` 模块（全平台零 C++ 编译工具链）。

## 1. 开发与单进程部署

```bash
pnpm install --frozen-lockfile
pnpm dev
```

- 开发看板：`http://127.0.0.1:5173`（Vite 将 `/api` 代理到本机 `4317` 端口）。
- 单进程生产运行：

```bash
pnpm build
pnpm start
# 或一键检查构建、后台启动并打开浏览器
pnpm launch
```

生产入口位于 `http://127.0.0.1:4317`，仅监听本机回环地址。

### 常用环境变量
- `MUSE_PORT`：服务端口（默认 `4317`）
- `MUSE_DATA_DIR`：数据目录（默认 `data/`，存放 `fleet.db`、AES-256-GCM 加密凭据、设置与产物）
- `MUSE_SEED`：设为 `1` 时可在空库启动时生成 50 个模拟演示账号（默认不自动注入模拟账号）
- `MUSE_PYTHON`：手动指定 Python 解释器绝对路径（可选，默认自动使用 `apps/server/python/.venv`）
- `MUSE_CHROME_PATH`：手动指定 Chrome / Edge / Chromium / Brave 可执行文件路径（可选）

### 跨平台开机自启（无需管理员/root 权限）

```bash
pnpm startup:install    # 安装当前用户开机自启
pnpm startup:status     # 查看自启状态与配置文件路径
pnpm startup:uninstall  # 卸载开机自启
```

各平台底层实现：
- **Windows**：当前用户 Startup 文件夹快捷方式（`%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\Muse Studio.lnk`）
- **macOS**：`~/Library/LaunchAgents/com.muse-studio.server.plist`（通过 `launchctl bootstrap` 注册）
- **Linux**：`~/.config/systemd/user/muse-studio.service`（通过 `systemctl --user enable --now` 注册；Headless VPS 如需登出后常驻，可执行 `loginctl enable-linger $USER`）

### Headless Linux VPS 远程安全访问

控制面始终仅绑定 `127.0.0.1:4317`，**切勿直接暴露到公网**。推荐在本地电脑通过 SSH 隧道转发：

```bash
ssh -N -L 4317:127.0.0.1:4317 user@your-linux-vps
```

随后在本地浏览器访问 `http://127.0.0.1:4317` 即可安全操作远端舰队。

## 2. 跨平台凭据加密保险库 (`LocalVault`)

所有 API Key、真实账号 Cookie、Connector 令牌与 Dispatch 密钥均通过 **AES-256-GCM** 信封加密落盘于 `data/vault/*.vault`（AAD 绑定保险库 ID 与键名，防止密文跨键替换），主密钥默认由各平台原生密钥服务保管：

| 平台 | 默认主密钥后端 | 说明 |
| --- | --- | --- |
| Windows 10/11 | `dpapi`（Windows DPAPI `CurrentUser`） | 兼容读取旧版 `*.dpapi` 密文，零迁移无缝升级 |
| macOS 13+ | `keychain`（macOS Keychain） | 通过 `/usr/bin/security -i` stdin 安全写入，绝不出现在进程命令行 |
| Linux 桌面端 | `secret-service`（libsecret / GNOME Keyring / KWallet） | 自动检测 D-Bus 与 `secret-tool` 可用性 |
| Linux Headless VPS | `keyfile`（`0600` 独立主密钥文件） | 自动生成于 `$XDG_CONFIG_HOME/muse-studio/vault.key`（与 `data/` 分离存放） |

也可通过环境变量显式指定后端：
- `MUSE_VAULT_BACKEND`：`auto`（默认）| `dpapi` | `keychain` | `secret-service` | `env` | `passphrase` | `keyfile`
- `MUSE_VAULT_KEY`：`env` 后端使用，32 字节 Base64 或 64 位 Hex 密钥
- `MUSE_VAULT_PASSPHRASE_FILE` / `MUSE_VAULT_PASSPHRASE`：`passphrase` 后端使用（`scrypt` 派生）
- `MUSE_VAULT_KEY_FILE`：自定义 `keyfile` 路径

> 安全保障：服务端在派生任何 Python Sidecar 或浏览器子进程前都会自动剔除所有 `MUSE_VAULT_*` 环境变量。

## 3. 真实 Meta Muse (`muse.ai`) 接入指南

### 3.1 初始化隔离 Python Sidecar

```bash
pnpm setup:python
```

脚本会在 `apps/server/python/.venv` 创建隔离虚拟环境并安装 `muse-cli` 与 `curl_cffi`。Linux 发行版如提示缺少 `venv` 模块，请先安装对应系统包（如 Debian/Ubuntu：`sudo apt install python3-venv`）。

### 3.2 配置代理网络（可选）

打开右上角 **设置 → 代理网络**：
- **直连（`direct`）**：直接访问远端服务；
- **Clash 代理（`clash`）**：支持填入本地混合代理端口（如 `http://127.0.0.1:7897`）及可选 Clash 订阅链接/控制 API，支持一键解析节点与连通性测试；
- **静态独享 IP（`static`）**：支持为全局或单个账号配置独立 HTTP/SOCKS5 代理，不同静态 IP 自动分配到独立的 Python 子进程桶，严格隔离出口 IP 且绝不回退直连。

### 3.3 登录与接管真实账号

在 **新增账号 → 真实账号** 中支持两种接入方式：
1. **独立浏览器登录**（桌面端可用）：自动发现本机 Chrome / Edge / Chromium / Brave，为每个账号启动隔离 Profile 窗口完成登录，完成后自动同步会话并关闭窗口（零常驻浏览器）；
2. **手动导入 Cookie**（全平台可用，无桌面 Linux VPS 自动默认展开）：在任意有桌面的设备登录 `muse.ai` 后复制 Cookie 粘贴导入，即可完成跨平台接管。

接入成功后，在账号抽屉中即可直接进行 **极速实时对话**（基于 SQLite 快照 SWR 秒开、Noise 多路复用并发通道、`vmId`/Token 复用与滑动长连接保活、200 MiB 本地媒体磁盘缓存 `data/media-cache/`、乐观发送与 `beforeSeq` 向上翻页；支持 Markdown、图片、视频 HTTP `Range` 播放、音频及沙箱 HTML 预览）、**原生连接器管理**（在「连接器」标签页查看/搜索并管理该 Muse 绑定的 Gmail、Calendar、GitHub、Notion、Slack 及自定义连接器，支持 OAuth 一键授权/重连、API Key 连接、多账号管理、Webhook 查看与断开）和查看 **VM 实时浏览器画面**。接口均输出标准 `Server-Timing` 响应头便于排查延迟。

### 3.4 群聊管理中心（「05 群聊」）与原生互联（「06 互联」）

顶部导航将 **「群聊」** 与 **「互联」** 拆分为两个独立一级工作台：
- **群聊管理台与协作室（`/api/groups*`）**：
  - 管理台支持关键词搜索、全部/运行中/已归档与驱动筛选、置顶（`PIN`）、克隆（`POST /api/groups/:id/clone`）、归档/恢复、卡片与列表切换；也可在 **舰队墙** 多选 2–12 个同驱动账号直接点击「拉群协作」，或在 **`Cmd/Ctrl+K` 命令面板** 搜索群聊直达；
  - 协作室提供实时进度条、轮次聚焦、思考占位行、输入框 `@` 补全、失败回复重试（`POST /api/groups/:id/messages/:messageId/retry`）、停止协作（`POST /api/groups/:id/abort`）与 `.md` 导出；
  - 右侧可折叠 **「群管理面板」** 分三个独立保存域：**成员**（实时增删改角色调序、查看/重置 Protocol `remoteSessionId`：`POST /api/groups/:id/sessions/reset`）、**设置**（名称/简介/群规 `rules`/默认模式与轮次/上下文窗口 `historyLimit`，以及归档/清空历史 `DELETE /api/groups/:id/messages`/删除）、**网络**（Protocol 群按需加载成员互联矩阵 `GET /api/groups/:id/peers` 与群内一键 Auto-Mesh `POST /api/groups/:id/auto-mesh`）。
- **Muse Network 原生互联（`/api/accounts/:id/protocol/peers*` & `POST /api/protocol/peers/auto-mesh`）**：独立一级页，对接 `muse-cli` 原生 `peers.*` Trusted Network 路由，支持单账号生成/接受邀请链接、收件箱接受/拒绝、关系代际 SAS 确认与断开连接，并支持多选 2–20 个在线 Protocol 账号一键编排全互联网格。

## 4. AI 模型配置与智能分片

打开右上角 **设置 → AI 模型与常规**：
- 内置 **OpenAI / DeepSeek / 硅基流动 / OpenRouter / 本地 Ollama** 一键预设；
- 本地环回地址（如 `http://127.0.0.1:11434/v1`）支持免 API Key 保存启用；
- 勾选「LLM 请求走全局代理」后，外部模型接口会自动通过已配置的代理通道访问；
- 支持 **拉取模型列表** 与 **测试连通性**；在「新建批次」弹窗内可点击 **「AI 拆解分片」** 自动将复杂任务拆为多账号分片任务。

## 5. 受控外部任务分发接口（REST API）

打开 **设置 → 任务分发接口**，点击「签发分发 API Key」获取 `md_...` 密钥（仅签发时展示一次明文，服务端仅存本地加密保险库保护的哈希）。

```bash
curl -X POST http://127.0.0.1:4317/api/dispatch/submit \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <YOUR_DISPATCH_API_KEY>" \
  -d '{
    "instruction": "调研 {{item}} 并输出 3 条核心结论",
    "strategy": "shard",
    "items": ["产品 A", "产品 B"],
    "dryRun": true
  }'
```

- 请求体上限 `512 KiB`，支持 `broadcast` / `shard` / `least_busy` 三种策略；
- 携带 `dryRun: true` 时仅返回目标预演计划而不实际下发；
- 正式下发会自动附加 `[API]` 审计前缀，并严格遵守单账号单任务队列、真实/模拟隔离与 Sentinel 审批红线。

## 6. Custom Connector Hub v2 接入与本机 MCP Server（12 工具）

### Custom Connector Hub v2 & 官方零依赖 Worker SDK
1. 在「新增账号」中创建 `ConnectorDriver` 账号；
2. 打开该账号抽屉 →「账号信息」→ **Connector 控制台** → 生成接入令牌（也支持批量签发 `POST /api/connector/batch-tokens` 与一键撤销 `DELETE /api/accounts/:id/connector-token`）；
3. 直接使用内置零依赖 Worker CLI（纯 Node 22 ESM，跨平台支持 Windows / macOS / Linux）：

```bash
# 快速回显测试（长轮询 20s + 心跳 10s + 自动下载附件）
node scripts/connector-worker.mjs \
  --url http://127.0.0.1:4317 \
  --account <accountId> \
  --token <mc_token> \
  --wait 20 --heartbeat 10 --download-dir ./worker-files --echo

# 接管真实外部命令（stdout 实时 SSE 流式回传，支持控制台一键取消）
node scripts/connector-worker.mjs \
  --account <accountId> \
  --token <mc_token> \
  --exec "node my-agent.mjs"
```

4. 如需自研第三方 Worker，携带 `Authorization: Bearer <token>` 调用以下协议端点：
   - `POST /api/connector/<accountId>/pull-task?waitSec=0..25`（长轮询领取租约与附件清单）
   - `POST /api/connector/<accountId>/heartbeat`（续期租约、上报主机元数据、推送实时 `delta` 流并接收 `cancelRequested`）
   - `GET /api/connector/<accountId>/attachments/<uploadId>`（带跨账号隔离校验的多模态附件下载）
   - `POST /api/connector/<accountId>/report`（支持严格 `leaseId` 校验防 `409` 冲突与 `artifacts` 产物回传）
   - 管理侧接口：`GET /api/accounts/<accountId>/connector/info`、`POST /api/accounts/<accountId>/connector/cancel`、`DELETE /api/accounts/<accountId>/connector-token`、`POST /api/connector/batch-tokens`。

### 本机 MCP Server（12 工具）

```bash
pnpm --silent mcp
```

已暴露 12 个共享调度器工具：`list_muses`、`get_muse_status`、`get_today_activity`、`preview_batch`、`dispatch_batch`、`get_batch_status`、`get_task_result`、`collect_and_summarize`、`suggest_followup_plan`、`list_pending_approvals`、`list_schedules`、`run_schedule`。

## 7. 全量工程验证命令

```bash
pnpm pilot check-env             # 体检 OS、加密保险库、Python Sidecar 与浏览器探测
pnpm pilot verify-capabilities
pnpm pilot simulate-sleep-recovery
pnpm verify                      # typecheck + build + 单元测试 + 50 账号压测门禁
pnpm test:ui                     # Fastify & Vite 双模式 Playwright 全流程冒烟
```
