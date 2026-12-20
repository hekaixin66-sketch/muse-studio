# Changelog

All notable changes to **Muse Fleet Manager (`MUSE // Fleet Studio`)** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/).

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
