<div align="center">

<img src="assets/icon.svg" width="72" height="72" alt="MUSE Studio" />

# MUSE // Fleet Studio

**Lightweight Local Control Plane & Monochrome ACG Tactical Dashboard for 50+ Meta Muse (`muse.ai`) Personal AI Agents**

**[简体中文](README.md)** · **English**

[![Node.js >= 22.17](https://img.shields.io/badge/Node.js-%E2%89%A522.17-101010?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-101010?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![SQLite WAL](https://img.shields.io/badge/SQLite-WAL%20Built--in-101010?style=flat-square&logo=sqlite&logoColor=white)](https://nodejs.org/api/sqlite.html)
[![LINUX DO](https://img.shields.io/badge/LINUX%20DO-%E5%AD%A6AI%E4%B8%8AL%E7%AB%99-101010?style=flat-square)](https://linux.do)
[![License: MIT](https://img.shields.io/badge/License-MIT-101010?style=flat-square)](LICENSE)

</div>

---

## Visual Preview

### Obsidian Noir (`dark`) — Live 2D Anime Office Overview
![MUSE Studio Dark Overview](assets/screenshots/overview-dark.png)

### Alabaster Mecha (`light`) — Pure-White Tactical Lab View
![MUSE Studio Light Overview](assets/screenshots/overview-light.png)

### Fleet Operative Roster
![MUSE Studio Fleet Roster](assets/screenshots/fleet-dark.png)

---

## Key Features

- **Ultra-Lightweight Single-Process Control Plane**: Built on Node.js 22 native `node:sqlite` (WAL mode), Fastify, and SSE with **zero persistent browser processes**. 50-account stress test runs at **~83 MB RSS** and `< 2%` idle CPU.
- **Dual-Polarity Monochrome ACG Interface**: Instant switching between **Obsidian Noir (`dark`)** and **Alabaster Mecha (`light`)**, featuring locally bundled `Oxanium + Space Grotesk + JetBrains Mono + Noto Sans SC` typography with zero external CDN dependencies.
- **60fps Live 2D Anime Office Canvas**:
  - 50 deterministically generated collectible chibi Muse figurines reflecting real-time state (`sleeping Zzz`, `working`, `busy`, `waiting_approval`, `error`, `offline`);
  - Exclusive public-zone occupancy, 5 distinct workstation bays, nap & coffee lounge, Sentinel approval desk, IT server corner, smooth group camera focus, and crisp screen-space nameplates & deduplicated task bubbles.
- **Real Meta Muse (`muse.ai`) Native Connectivity**:
  - Isolated Python sidecar (`muse-cli` + `curl_cffi`) pooled strictly by proxy bucket — supports global & per-account **Direct / Clash subscription & node selector / dedicated Static IP** proxies without fallback leaks;
  - Isolated Chrome / Edge profile login & manual Cookie import, encrypted at rest with **Windows DPAPI (`CurrentUser`)**;
  - Built-in **Live Chat** (Markdown, images, HTTP `Range` video playback, audio, strictly sandboxed HTML iframe preview) and **VM Live Browser Viewer**.
- **Multi-Provider AI & Smart Orchestration**:
  - One-click presets for **OpenAI / DeepSeek / SiliconFlow / OpenRouter / local Ollama (no API key required)**, proxy-routed LLM calls, model listing, connection diagnostics, and **AI Shard Batch Planner** (`POST /api/batches/plan`);
  - Supports **Broadcast**, **Sharded Map-Reduce (`{{item}}`)**, and **Least-Busy Load Balancing**, plus deterministic SQL metrics paired with 10-way hierarchical batch summarization.
- **Controlled External Task Dispatch (REST API + 12-Tool MCP Server)**:
  - Issue DPAPI-hashed `md_...` Dispatch API keys for external scripts, n8n, or orchestrators to call `POST /api/dispatch/submit` (`dryRun` preview, `[API]` audit prefix, single-task-per-account queue);
  - Built-in local `stdio` MCP Server (12 tools) and scheduled daily digest / health check routines.
- **Security & Compliance Boundaries**:
  - Strict real vs. mock account isolation preventing cross-driver batch mixing;
  - Preserves Meta Muse's human-in-the-loop Sentinel approval controls — never bypasses CAPTCHAs, login verification, or native approval gates.

---

## Quick Start

### Prerequisites
- **OS**: Windows 10 / 11 (uses Windows DPAPI for local credential encryption)
- **Node.js**: `>= 22.17` (built-in `node:sqlite`, no native C++ toolchain required)
- **pnpm**: `10.x`
- **Python 3.10+** *(optional: required only for connecting real `muse.ai` accounts)*

### 1. Install & Run in Development

```powershell
pnpm install --frozen-lockfile
pnpm dev
```

Open **http://127.0.0.1:5173** in your browser.

### 2. Set Up Real `muse.ai` Python Sidecar *(Optional)*

```powershell
pnpm setup:python
```

This creates an isolated virtualenv at `apps/server/python/.venv` and installs `muse-cli` and `curl_cffi` without touching your global Python installation. Then add real accounts via **Add Account → Real Account** (Browser Login or Cookie Import).

### 3. Single-Process Production & Auto-Start

```powershell
pnpm build
pnpm start
# Or register Windows per-user auto-start (no admin rights required)
pnpm startup:install
```

Production UI & API listen exclusively on **`http://127.0.0.1:4317`** (loopback only).

---

## External Task Dispatch API (REST & MCP)

Issue a `md_...` key under **Settings → Task Dispatch API**, then invoke:

```bash
# Dry-run sharded dispatch preview (returns target plan without sending)
curl -X POST http://127.0.0.1:4317/api/dispatch/submit \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <YOUR_DISPATCH_API_KEY>" \
  -d '{
    "instruction": "Research latest updates from {{item}} and summarize key takeaways",
    "strategy": "shard",
    "items": ["OpenAI", "Anthropic", "Google DeepMind"],
    "dryRun": true
  }'
```

For full operational guides, Custom Connector endpoints, and all 12 MCP tools, see:
- Local Operations Guide: [docs/LOCAL.md](docs/LOCAL.md)
- System Architecture: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)

---

## Verification Commands

```powershell
pnpm verify      # typecheck + build + 24 unit/integration tests + 50-account stress gate
pnpm test:ui     # Dual-mode Fastify & Vite Playwright smoke test (dark/light + 390px mobile)
```

---

## Project Layout

```text
muse/
├── apps/
│   ├── server/           # Fastify control plane, SQLite WAL, scheduler, AI/MCP, Python sidecar
│   └── web/              # React 19 + Vite + Tailwind v4 monochrome ACG live dashboard
├── packages/
│   └── shared/           # Shared Zod schemas & domain contracts across server, web & MCP
├── scripts/              # Python setup, one-click launcher & Windows startup scripts
├── docs/                 # Architecture & local operations documentation
└── assets/               # Brand icon & showcase screenshots
```

---

## Roadmap

- **`v0.1.0` (Current Open-Source Release)**: Single-process control plane, real `muse.ai` Python sidecar + proxy bucketing, monochrome dark/light ACG dashboard, multi-provider AI + shard planner, REST dispatch API & 12-tool MCP Server.
- **`v0.2.0` (Cross-Platform & Proxy Intelligence)**: macOS Keychain & Linux Secret Service credential vaults, proxy subscription auto-benchmarking & failover, recurring Cron batch dispatch.
- **`v0.3.0` (Multi-Agent Collaboration)**: Multi-stage DAG pipelines (feeding outputs across Muses), Webhook notifications (Feishu / DingTalk / Discord / Telegram), full-text artifact search & diffing.
- **`v1.0.0` (Desktop & Ecosystem)**: Lightweight Tauri / Electron tray installer, pluggable Driver SDK, community task template hub.

---

## References & Acknowledgements

This project draws inspiration and builds upon the work of the following open-source projects:

- **[Mengv0320/muse-hub](https://github.com/Mengv0320/muse-hub)** — Key architectural inspiration for real Meta Muse integration and multi-account session management
- **[muse-cli](https://pypi.org/project/muse-cli/)** — Underlying `muse.ai` gateway protocol and session communication library

---

## Community · Learn AI at LINUX DO

> **Learn AI at LINUX DO!** Join **[LINUX DO (linux.do)](https://linux.do)** — an open, friendly, and high-signal developer & AI community.

---

## Contact & Collaboration

For collaborations, custom integrations, or inquiries, feel free to reach out via email:

- **Email**: [hekaixin66@gmail.com](mailto:hekaixin66@gmail.com)

---

## Security & License

- Never commit `data/`, `.env`, cookies, or API keys to Git (excluded by default in `.gitignore`).
- See [SECURITY.md](SECURITY.md) for security reporting and [CONTRIBUTING.md](CONTRIBUTING.md) for contribution guidelines.
- Licensed under the [MIT License](LICENSE).
