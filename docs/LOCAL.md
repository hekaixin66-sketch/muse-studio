# Muse Studio 本地运行与运维指南

运行环境：Windows 10/11、Node.js 22.17+、pnpm 10。SQLite 使用 Node 22 内置 `node:sqlite` 模块（无需本地 C++ 编译工具链）。

## 1. 开发与单进程部署

```powershell
pnpm install --frozen-lockfile
pnpm dev
```

- 开发看板：`http://127.0.0.1:5173`（Vite 将 `/api` 代理到本机 `4317` 端口）。
- 单进程生产运行：

```powershell
pnpm build
pnpm start
```

生产入口位于 `http://127.0.0.1:4317`，仅监听本机回环地址。可通过环境变量自定义：
- `MUSE_PORT`：服务端口（默认 `4317`）
- `MUSE_DATA_DIR`：数据目录（默认 `data/`，存放 `fleet.db`、DPAPI 加密凭据、设置与产物）
- `MUSE_SEED_MOCK`：设为 `1` 时可在空库启动时生成 50 个模拟演示账号（默认不自动注入模拟账号）

### Windows 快捷启动与开机自启（无需管理员权限）

```powershell
# 一键构建并启动 + 自动打开浏览器
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/start-muse.ps1

# 安装/卸载当前用户 Windows 开机自启快捷方式
pnpm startup:install
pnpm startup:uninstall
```

## 2. 真实 Meta Muse (`muse.ai`) 接入指南

### 2.1 初始化隔离 Python Sidecar

```powershell
pnpm setup:python
```

脚本会在 `apps/server/python/.venv` 安装 `muse-cli` 与 `curl_cffi`。

### 2.2 配置代理网络（可选）

打开右上角 **设置 → 代理网络**：
- **直连（`direct`）**：直接访问远端服务；
- **Clash 代理（`clash`）**：支持填入本地混合代理端口（如 `http://127.0.0.1:7897`）及可选 Clash 订阅链接/控制 API，支持一键解析节点与连通性测试；
- **静态独享 IP（`static`）**：支持为全局或单个账号配置独立 HTTP/SOCKS5 代理，不同静态 IP 自动分配到独立的 Python 子进程桶，严格隔离出口 IP 且绝不回退直连。

### 2.3 登录与接管真实账号

在 **新增账号 → 真实账号** 中支持两种接入方式：
1. **独立浏览器登录**：为每个账号启动隔离的 Chrome / Edge Profile 窗口完成登录，完成后自动同步会话并关闭窗口（零常驻浏览器）；
2. **手动导入 Cookie**：直接粘贴已登录会话 Cookie（加密存储于 Windows DPAPI Vault）。

接入成功后，在账号抽屉中即可直接进行 **实时对话**（支持 Markdown、图片、视频 HTTP `Range` 播放、音频及沙箱 HTML 预览）和查看 **VM 实时浏览器画面**。

## 3. AI 模型配置与智能分片

打开右上角 **设置 → AI 模型与常规**：
- 内置 **OpenAI / DeepSeek / 硅基流动 / OpenRouter / 本地 Ollama** 一键预设；
- 本地环回地址（如 `http://127.0.0.1:11434/v1`）支持免 API Key 保存启用；
- 勾选「LLM 请求走全局代理」后，外部模型接口会自动通过已配置的代理通道访问；
- 支持 **拉取模型列表** 与 **测试连通性**；在「新建批次」弹窗内可点击 **「AI 拆解分片」** 自动将复杂任务拆为多账号分片任务。

## 4. 受控外部任务分发接口（REST API）

打开 **设置 → 任务分发接口**，点击「签发分发 API Key」获取 `md_...` 密钥（仅签发时展示一次明文，服务端仅存 DPAPI 保护哈希）。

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

## 5. Custom Connector 接入与本机 MCP Server（12 工具）

### Custom Connector
1. 在「新增账号」中创建 `ConnectorDriver` 账号；
2. 打开该账号抽屉 →「账号信息」→ 生成接入令牌；
3. 携带 `Authorization: Bearer <token>` 调用：
   - `POST http://127.0.0.1:4317/api/connector/<accountId>/pull-task`
   - `POST http://127.0.0.1:4317/api/connector/<accountId>/report`

### 本机 MCP Server（12 工具）

```powershell
pnpm --silent mcp
```

已暴露 12 个共享调度器工具：`list_muses`、`get_muse_status`、`get_today_activity`、`preview_batch`、`dispatch_batch`、`get_batch_status`、`get_task_result`、`collect_and_summarize`、`suggest_followup_plan`、`list_pending_approvals`、`list_schedules`、`run_schedule`。

## 6. 全量工程验证命令

```powershell
pnpm pilot check-env
pnpm pilot verify-capabilities
pnpm pilot simulate-sleep-recovery
pnpm verify            # typecheck + build + 单元测试 + 50 账号压测门禁
pnpm test:ui           # Fastify & Vite 双模式 Playwright 全流程冒烟
```
