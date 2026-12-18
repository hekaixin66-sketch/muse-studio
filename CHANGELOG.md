# Changelog

All notable changes to **Muse Fleet Manager (`MUSE // Fleet Studio`)** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/).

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
