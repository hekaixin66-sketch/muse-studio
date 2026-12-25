# Changelog

All notable changes to **Muse Fleet Manager (`MUSE // Fleet Studio`)** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/).

## [0.9.0] - 2026-12-25

### Added & Improved
- **Phase I — Standalone Group Chat Management Center & Collaboration Studio（「群聊」独立一级页面 + 群聊管理台 + 独立「互联」页）**:
  - **7-Tab Top Navigation & Modular Split (`apps/web/src/main.tsx`, `common.tsx`, `groups.tsx`, `groupRoom.tsx`, `groupAdmin.tsx`, `groupModel.ts`, `peers.tsx`, `networkShared.css`, `groups.css`, `peers.css`)**:
    - Separated **「05 群聊」** and **「06 互联」** into independent top-level pages while refactoring page state to semantic `PageId` and preserving **「07 审批箱」** as the final `<nav>` button (single-row header at `1280×800`, zero horizontal overflow at `390×844`).
    - Replaced the monolithic `network.tsx` with cleanly separated Group Chat and Native Muse Network modules + CSS layers.
    - Added cross-page entry points: Fleet Wall multi-select **「拉群协作」** button (2–12 same-driver guard -> pre-filled creation modal) and Command Palette (`Cmd/Ctrl+K`) live **「群聊」** search section & quick actions.
  - **Group Management Console（「群聊管理台」）**:
    - Flat KPI strip (active groups / running / member seats / cumulative messages, excluding archived), keyword search (name / description / member / role), status pills (`全部` / `运行中` / `已归档`), driver filter, sort (`置顶优先` / `最近活跃` / `名称` / `消息数`), and Card / Table view toggle.
    - Full lifecycle actions: Pin (`PIN`), Clone (`POST /api/groups/:id/clone`), Archive / Restore, Edit, and confirmed Delete.
  - **Immersive Collab Room & Collapsible Right-Side 「群管理面板」**:
    - Real-time **Run Progress Bar** (`runProgress`), relay **Round Focus Bar** (`全部 | 第 N 轮`), **Ghost Thinking Rows**, bottom-proximity smart auto-scroll (`↓ 有新消息`), inline **`@` Autocomplete Popover** (keyboard + IME composing safe, synced with member chips), keyword message filter, failed reply **Copy Error / Retry** (`retryOf` badge), disabled send during active runs (preserving editable drafts), and read-only restore banner for archived groups.
    - Right-side **「群管理面板」** (`≥1200px` push sidebar / `<1200px` overlay drawer / `<768px` full sheet) with 3 independent tabs:
      - **成员 Tab**: Live add/remove same-driver members (2–12), role dropdown + 4 presets, up/down reorder, Protocol `remoteSessionId`/`museId` inspection & 1-click **Reset Session** (`member` / `all`), with explicit abort confirmation if changed mid-run.
      - **设置 Tab**: Edit name, description (clearable), **Group Rules (`rules`, ≤2000 chars)** injected into every turn prompt and `.md` export, default mode/rounds, and context window (`historyLimit`, `0–30`) — isolated from `members` so edits never interrupt active runs — plus Danger Zone (Archive/Restore, **Clear Messages** with optional Protocol session reset, Delete).
      - **网络 Tab** (Protocol groups, lazily loaded): Clarifies that Native Muse Network is optional for group chat, displays member `museId`/online status & pairwise peer connectivity matrix (`GET /api/groups/:id/peers`), **1-click In-Group Auto-Mesh** (`POST /api/groups/:id/auto-mesh`), and deep-link to 「互联」 with members pre-selected.
  - **Backend Migration, Guards & Concurrency Hardening (`packages/shared/src/index.ts`, `apps/server/src/core/groups.ts`, `fleet.ts`, `routes/app.ts`)**:
    - Idempotent SQLite column migration (`rules`, `pinned`, `archivedAt`, `historyLimit`, `nextSeq`, `retryOf`) preserving v0.8.0 databases without touching `db/schema.ts`.
    - Fixed prompt history duplication (excluding current user message & failed turns), added `runId` fencing against stale writes after abort/edits, fixed `abortGroupRun` POST body bug, prevented deleted-group 404 refetches on active observers, and added 8 new Phase I server integration tests (`apps/server/test/phase_i_groups_management.test.ts`, **94/94** passing) + full Playwright E2E `apps/web/groups-smoke.mjs` (`pnpm test:groups-ui`).

## [0.8.0] - 2026-12-22

### Added
- **Phase H — Native Muse Network (`peers.*`) & Multi-Muse Squad Group Chat（「群聊互联 / 拉群干活」）**:
  - **Multi-Muse Group Chat Orchestrator (`apps/server/src/core/groups.ts`, `apps/server/src/routes/app.ts`)**:
    - SQLite-backed squad rooms (`muse_groups`, `muse_group_members`, `muse_group_messages`) supporting 2–12 same-driver Muses (`protocol` / `mock` / `connector`) with strict driver isolation, role assignment & ordering, and automatic cleanup on account removal.
    - Dual collaboration modes: **Concurrent Broadcast** (`@mention` specific members or `@所有人`) and **Multi-Round Relay Roundtable** (1–3 rounds passing prior member outputs to the next Muse), plus multimodal attachment forwarding, live `group_update` SSE sync, mid-run `POST /api/groups/:id/abort`, per-member dedicated `session.start` group sessions on real Protocol accounts, and `.md` transcript export (`GET /api/groups/:id/export`).
  - **Native Meta Muse Trusted Network (`apps/server/python/muse_bridge.py`, `apps/server/src/drivers/muse/protocol.ts`, `apps/server/src/core/fleet.ts`)**:
    - Exposed native `muse-cli` `peers.*` RPCs over the multiplexed Noise Gateway (`peers.overview`, `peers.invite.create/accept/revoke`, `peers.inbox.accept/decline`, `peers.request.confirm`, `peers.request.sas`, `peers.disconnect`, `peers.reset_conversation`, `peers.activity.dismiss`).
    - Added REST endpoints `/api/accounts/:id/protocol/peers*` and **Fleet Auto-Mesh** (`POST /api/protocol/peers/auto-mesh`) that detects existing peer edges and orchestrates invite → accept → inbox accept → relationship confirmation across 2–20 selected Protocol accounts with per-pair status & SAS code reporting.
  - **Frontend 「群聊互联」 Workspace (`apps/web/src/network.tsx`, `apps/web/src/main.tsx`, `apps/web/src/style.css`)**:
    - New top-level 「群聊互联」 tab with dual sub-views: **「拉群干活」** (group creation modal with 4 role presets, member status dots, `@mention` pills, broadcast/relay & round toggles, attachments, stop run, `.md` export) and **「Muse Network 原生互联」** (fleet Auto-Mesh selector + per-account `muse_id`, invite link generator/accepter, connected peers, inbox, pending confirmation requests, and activity feed).
  - **Integration Tests (`apps/server/test/phase_h_network_groups.test.ts`)**: Comprehensive automated tests covering group CRUD, same-driver isolation, account cleanup, mock broadcast/`@mention`/relay/export, protocol dedicated `session.start` + attachments + abort, native `peers.*` RPCs, and fleet Auto-Mesh.

## [0.7.0] - 2026-12-21

### Added
- **Phase G — Native Meta Muse Connectors Management (Gmail / Calendar / GitHub / Slack / Notion / Custom Connectors)**:
  - **Python Gateway RPCs (`apps/server/python/muse_bridge.py`)**: Exposed native `muse-cli` connector routes over the multiplexed Noise Gateway: `connectors.list`, `connectors.get` (with multi-account `connectors.accounts`, `connectors.webhooks`, `connectors.permissions`, `connectors.connect_info`), `connectors.connect` (`accounts_link` for multi-account + OAuth URL extraction / API Key), `connectors.reconnect` (single & sub-account), `connectors.disconnect` (`accounts_unlink`), and `custom_connectors.list|register|delete`.
  - **Server SWR Cache & REST API (`apps/server/src/drivers/muse/protocol.ts`, `fleet.ts`, `routes/app.ts`)**: Added SQLite SWR cache (`protocol_connectors_cache`), single-flight deduplication, `Server-Timing` header, automatic cache invalidation on mutations, and 8 `/api/accounts/:id/protocol/connectors*` + `custom-connectors*` endpoints.
  - **Frontend Account Drawer 「连接器」 Tab (`apps/web/src/now.tsx`, `apps/web/src/api.ts`)**: Dedicated `ProtocolConnectorsPanel` inside every real `Protocol` Muse account drawer featuring search & status filters (`全部` / `已连接` / `需重连` / `未连接` / `自定义`), OAuth authorization popup & copyable banner, API Key connect box, multi-account sub-account link/reconnect/unlink, Webhook inspection, disconnect, and custom connector registration/deletion.
  - **Integration Tests (`apps/server/test/phase_g_muse_connectors.test.ts`)**: Verified SWR cache & `Server-Timing`, multi-account details & webhooks, OAuth & API-Key connect/reconnect/disconnect, custom connector CRUD, and non-protocol driver guard.

## [0.6.0] - 2026-12-21

### Added & Optimized
- **Phase F — Full-Stack Protocol Chat Loading Performance Overhaul**:
  - **Python Sidecar Noise Stream Multiplexing & Handshake Acceleration (`apps/server/python/muse_bridge.py`, `apps/server/python/test_phase_f.py`)**:
    - Replaced coarse per-account gateway blocking lock with a dedicated per-Gateway **Noise `stream_id` demux reader thread**, enabling concurrent `sessions.list`, `chat.history`, `approvals.list`, and `media.fetch` over one Noise WebSocket while keeping `chat.send` strictly single-shot.
    - Reused a persistent HTTP/2 `curl_cffi.requests.Session` (`discard_cookies=True` to guarantee zero cross-account cookie leakage), added 600s in-memory `access_token` caching (auto-invalidated on 401), and forwarded persisted SQLite `vmId` to skip redundant `GET /api/session` & `POST /api/auth/check` RTTs.
    - Upgraded connection pooling from fixed 240s expiry to **sliding idle TTL** (`900s` idle / `2700s` max age) and added background startup pre-importing of `muse_cli.gateway`.
  - **SQLite Snapshots, SWR Bootstrap, Single-Flight & 200 MiB Media Disk LRU (`apps/server/src/drivers/muse/protocol.ts`, `media-cache.ts`, `events.ts`, `routes/app.ts`)**:
    - Added `GET /api/accounts/:id/protocol/chat/bootstrap` returning local SQLite snapshots (`protocol_chat_cache`, `protocol_sessions_cache`) in **< 5 ms** while silently refreshing in the background and broadcasting coalesced `protocol_chat` SSE notifications (`Hub.protocolChat`).
    - Added Single-Flight deduplication across concurrent bootstrap/history/sessions calls, automatic cache backfill from `reconcile()`, `beforeSeq` upward pagination, atomic crash-safe 200 MiB disk LRU cache (`data/media-cache/`), and `Server-Timing` response headers.
  - **Frontend Instant UX (`apps/web/src/api.ts`, `now.tsx`, `main.tsx`, `overview.tsx`, `style.css`)**:
    - Switched `ProtocolLiveChat` to single-request `bootstrap` SWR with `placeholderData`, compact `Server-Timing` sync pill, `beforeSeq` upward pagination with scroll-anchor preservation, **Optimistic Send** (instant user bubble with rollback & deduplication), visibility-aware adaptive polling (`2.5s` active / `10s` idle / paused when hidden), card hover/focus prefetching, and lazy media loading (`decoding="async"`, `preload="none"`).

## [0.5.0] - 2026-12-21

### Added
- **Phase E — Muse Connector Hub v2 (Protocol Upgrade, Zero-Dependency Worker SDK & Live Control Panel)**:
  - **Long-Polling & Instant Wakeup (`POST /api/connector/:id/pull-task?waitSec=0..25`)**: In-memory per-account waiter wakeup triggered immediately by `dispatch()`, with automatic abort on client disconnect, token rotation/revocation, or server shutdown (default `waitSec=0` remains 100% backward-compatible).
  - **Heartbeat Lease Renewal, Live Streaming & Cancellation (`POST /api/connector/:id/heartbeat`)**: Renews active task leases, tracks worker telemetry (`hostname`, `platform`, `version`, `pid`, `lastSeenAt`), streams real-time stdout `delta` chunks directly into the SSE event hub, and delivers operator `cancelRequested` signals.
  - **Strict Lease Conflict Guard (HTTP 409) & Artifact Ingestion**: Validates `leaseId` on report/heartbeat to block stale or reclaimed workers (`409 Conflict`) and persists structured `report.artifacts` (`text` / `file` / `url`) into SQLite `artifacts`.
  - **Multimodal Attachment Passthrough & Cross-Account Isolation (`GET /api/connector/:id/attachments/:uploadId`)**: Exposes staged attachment metadata in leased tasks and streams files over Bearer-authenticated downloads with strict per-account ownership checks (`403` on cross-account access) and `nosniff` + `sandbox` + RFC 5987 `attachment` headers.
  - **Connector Management APIs**: Added `GET /api/accounts/:id/connector/info`, `DELETE /api/accounts/:id/connector-token`, `POST /api/accounts/:id/connector/cancel`, and `POST /api/connector/batch-tokens`.
  - **Official Zero-Dependency Worker SDK & CLI (`scripts/connector-worker.mjs`)**: Pure Node 22 ESM CLI supporting `--url`, `--account`, `--token`, `--wait`, `--heartbeat`, `--echo`, cross-platform `--exec` (PowerShell `-EncodedCommand` / POSIX `sh`), `--download-dir`, `--once`, live stdout delta streaming, cancellation termination, and graceful shutdown.
  - **Frontend Connector Control Panel (`apps/web/src/now.tsx`, `apps/web/src/api.ts`)**: Live 5s worker telemetry panel showing online badge, host/platform metadata, outbox queue counters, active lease countdown + cancel button, token issue/rotate/revoke actions, and 1-click copy helpers for Token, Worker CLI launch command, and `curl` test command.
  - **End-to-End Automated Tests (`apps/server/test/phase_e_connector.test.ts`)**: 7 new tests covering long-poll wakeup, heartbeat streaming & cancellation, 409 lease conflict & artifacts, attachment cross-account isolation, token revocation & batch issuance, and real subprocess E2E runs of `scripts/connector-worker.mjs` (`--echo` & `--exec`).

## [0.4.0] - 2026-12-20

### Added
- **Phase D — One-Click Prompt Injection Hub & Pi-Agent-Inspired Management Agent Upgrade**:
  - **Prompt Template Store & One-Click Injection (`apps/server/src/core/prompts.ts`, `apps/web/src/promptHub.tsx`)**:
    - SQLite-persisted prompt template library with automatic `{{variable}}` extraction, pinned community slot (`LINUX DO #3354626/277` editable & permanent), plus built-in role-init, deep-research, and structured data-extract templates.
    - One-click injection to a single real Muse (`POST /api/accounts/:id/protocol/inject` right inside `ProtocolLiveChat` drawer) OR across the entire fleet (`POST /api/prompts/:id/preview-inject` -> 1-click confirmation card) OR via `/` slash command (`/<template-slug>`, `/inject <slug>`).
  - **Pi-Style Modular Agent Skills (`apps/server/src/core/skills.ts`)**:
    - Progressive-disclosure skill catalog (`fleet-diagnostics`, `shard-orchestrator`, `prompt-rollout`, `quality-audit` + custom CRUD) loaded on demand via `load_skill` or `/skill <slug>` to keep system prompts lean.
  - **Persistent Session Tree, Branching, Compaction & Live Steering (`apps/server/src/core/sessions.ts`, `apps/server/src/agent/master.ts`, `apps/web/src/panels.tsx`)**:
    - SQLite DAG session trees (`agent_sessions` + `agent_nodes`) supporting arbitrary node branching/forking (`从此分叉`), inline `/tree` branch switcher, `/compact` checkpoint compression, and `.md` branch export.
    - Bounded 5-round multi-step tool loop draining a per-session mid-flight **Steering queue** (`POST /api/agent/sessions/:id/steer`) between tool rounds so operators can course-correct live without aborting.
    - Interactive `/` slash command autocomplete (`/fleet`, `/reconcile`, `/compact`, `/inject`, `/skill`, `/help`, plus dynamic template/skill slugs) and 6 new controlled tools (`list_prompt_templates`, `preview_prompt_injection`, `list_skills`, `load_skill`, `read_muse_chat`, `cancel_muse_chat`).

## [0.3.0] - 2026-12-18

### Added
- **Phase C — Native Multimodal Sending to Meta Muse (Images / Files / Videos)**:
  - **Local Staged Upload Store (`apps/server/src/core/uploads.ts`)**: `POST /api/uploads` (supports zero-overhead raw binary `application/octet-stream` up to 50 MiB + JSON base64), `GET /api/uploads`, XSS-safe `GET /api/uploads/:id/content` (`nosniff` + forced download on HTML/SVG), and `DELETE /api/uploads/:id`.
  - **Native `muse.ai` Protocol Upload & Chunked Noise Transport (`apps/server/python/muse_bridge.py`)**:
    - Added outgoing `NoiseTransportFrame` multi-frame fragmentation (`<= 60 KiB`/frame) fixing `muse-cli 0.3.34`'s 65535-byte Noise send limit.
    - Inline native `image` / `file` items (`< 8 MiB`, 12 MiB total budget) and automatic 512 KiB chunked `fs.write` → `fs.stat` → `fs.rename` staging into `workspace/user/files/...` + `file_ref` items for large files/videos (live-verified against `muse.ai` gateway).
  - **Single-Muse Chat & One-Click Fleet Batch Attachments**: Send images, PDFs, ZIPs, audio, and videos (up to 6 attachments / 50 MiB each) via single-account `ProtocolLiveChat` (picker, `Ctrl+V` clipboard paste, drag & drop, attachment-only sends) AND via `NewBatch` / `POST /api/batches/preview` / `POST /api/dispatch/submit` to broadcast/shard across all selected Muses.

## [0.2.1] - 2026-12-18

### Added & Hardened
- **Phase A — 50-Muse Real-Time State & Protocol Scale Hardening**:
  - `BridgePool` (`apps/server/src/drivers/muse/bridge.ts`): default `maxBuckets` raised `16 -> 64` (`MUSE_BRIDGE_MAX_BUCKETS` configurable), never evicts buckets with in-flight pending RPCs, per-account bucket affinity for targeted `closeAccount`.
  - `muse_bridge.py`: configurable `MUSE_BRIDGE_WORKERS` (default `24`, clamped `4..64`) and single-flight per-account gateway creation lock preventing duplicate connections.
  - `RealProtocolDriver` & `Dispatcher`: pre-send vs post-send error classification (pre-send transient failures auto-requeue up to 3x instead of falsely trapping in `delivery_uncertain`), automatic pending approval closure when remote approvals clear or tasks finish, independent 15s approval polling + 10s step throttling.
  - `Fleet` & `Hub`: 12-way staggered protocol reconcile concurrency budget across 50 accounts, 3-strike consecutive failure degradation (`online -> unavailable/stale`) with exponential backoff reconnect, startup connect retry, idle `vm.health` `syncedAt` update, Connector idle-poll fsync throttling, and 250ms SSE snapshot / 1000ms daily refresh coalescing.
- **Phase B — Multi-Turn Master Agent & 50-Muse Frontend UX**:
  - Built-in Master Agent (`apps/server/src/agent/`): bounded 3-round multi-turn tool loop with `history` + live fleet composition context, `toolTrace` badges, 5 new fleet management tools (`get_fleet_summary`, `plan_batch`, `reconcile_muse`, `restore_muse_auth`, `tag_muse`), driver-aware `list_muses`/`get_muse_status` output, and explicit Chinese refusal for disallowed direct `dispatch_batch`/`run_schedule` calls.
  - Frontend (`apps/web/src/`): raised AI batch shard planner cap `20 -> 50`, added driver filter + `真实`/`CONN`/`模拟` badges in Fleet Roster, `sessionStorage` chat persistence + clear button + toolTrace chips in `AssistantDock`, memoized `FleetContext` + 2s clock tick, and paused-frame suppression + staggered pathfinding in `MuseOfficeCanvas`.

## [0.2.0] - 2026-12-18

### Added
- **Full Cross-Platform Support (Windows 10/11, macOS 13+, Linux Desktop & Headless VPS)**:
  - **Cross-Platform `LocalVault` (`apps/server/src/vault/`)**: AES-256-GCM envelope encryption (`*.vault`, AAD bound to vault ID + key name) with pluggable OS master-key backends — Windows DPAPI (`CurrentUser`, with zero-migration legacy `*.dpapi` read compatibility), macOS Keychain (`/usr/bin/security -i` stdin), Linux Secret Service (`secret-tool`), plus headless `keyfile` (`0600` outside `data/`), `env` (`MUSE_VAULT_KEY`), and `passphrase` (`scrypt`).
  - **System Capabilities API (`GET /api/system/capabilities`)**: Reports OS platform/arch, active vault backend & security tier, Python sidecar runtime, GUI availability, installed browsers (`chrome` / `edge` / `chromium` / `brave`), and auto-start status.
  - **Cross-Platform Node CLI Scripts**: `scripts/setup-python.mjs` (`.venv` provisioning across all 3 OSes), `scripts/start-muse.mjs` (`pnpm launch`), and `scripts/startup.mjs` (`pnpm startup:install/status/uninstall` supporting Windows Startup `.lnk`, macOS `LaunchAgents` plist, and Linux `systemd --user` service).
  - **3-OS GitHub Actions CI Matrix**: Automated `ubuntu-latest`, `macos-latest`, and `windows-latest` verification covering typecheck, build, unit tests, 50-agent stress gate, dual-mode Playwright UI smoke, and real Python sidecar bridge ping.

### Changed & Hardened
- **Python Sidecar & Process Lifecycle**: Cross-platform `.venv` discovery, `MUSE_VAULT_*` env sanitization before child spawn, POSIX process-group cleanup (`detached: true` + `SIGTERM`/`SIGKILL`), Windows `taskkill /T /F`, `stdin` error handling, LRU eviction fix, and `os._exit(0)` orphan prevention in `muse_bridge.py`.
- **Browser Login & Headless Fallback**: Cross-platform Chrome/Edge/Chromium/Brave discovery, instant fail-fast on headless Linux servers with UI auto-switching to Manual Cookie Import, cancel-during-launch race fix, 30s launch timeout, and structured `RefreshResult` handling (preventing false `auth_required` transitions on transient errors).
- **POSIX Security & Lock Hardening**: `umask(0o077)` on POSIX startup, `0700` directories, `0600` atomic writes, holder-UUID lock verification with atomic tombstone stale-lock recovery, and graceful idempotent shutdown across `SIGINT`/`SIGTERM`/`SIGHUP`/`SIGBREAK`.

## [0.1.0] - 2026-12-18

### Added
- **Local Control Plane (`@muse/server`)**: Node.js 22 built-in SQLite WAL single-process server with Fastify REST API, SSE live push, Windows DPAPI credential vault, directory locking, and 50-agent stress verification.
- **Real Meta Muse Connectivity**: Isolated Python sidecar (`apps/server/python/muse_bridge.py` + `muse-cli` + `curl_cffi`), per-proxy-bucket `BridgePool`, global & per-account proxy modes (`direct` / `clash` / `static`), Chrome/Edge isolated profile login, manual Cookie import, live Muse chat (Markdown, rich media with HTTP `Range`, sandboxed HTML iframe preview), and VM live browser viewer.
- **AI Support & External Dispatch API**:
  - OpenAI / DeepSeek / SiliconFlow / OpenRouter / local Ollama (no-key) presets, proxy-routed LLM API calls, model listing, connection diagnostics, and AI batch shard planner (`POST /api/batches/plan`).
  - Controlled external dispatch endpoint `POST /api/dispatch/submit` protected by DPAPI-hashed `md_...` API Key with `dryRun` preview and `[API]` audit prefix.
  - 12-tool local stdio MCP Server (`pnpm mcp`) and Custom Connector pull/report endpoints.
- **Monochrome ACG Tactical Dashboard (`@muse/web`)**:
  - Pure Black (`dark` 暗夜黑曜) & Pure White (`light` 极白机能) instant theme switching with bundled offline fonts (`Oxanium`, `Space Grotesk`, `JetBrains Mono`, `Noto Sans SC`).
  - 60fps 2D live anime office canvas with exclusive public-zone occupancy, screen-space crisp nameplates & deduplicated speech bubbles, 2.5D architectural bay props, collectible Muse figurines, Fleet Operative Roster, Avatar Matrix ID cards, Batches Kanban/Table, Today Review, and Approvals inbox.
- **Open-Source Foundation**: `README.md`, `LICENSE` (MIT), `CONTRIBUTING.md`, `SECURITY.md`, GitHub Actions CI workflow, and showcase screenshots.
