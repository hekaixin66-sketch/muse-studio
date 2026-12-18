# Contributing to Muse Fleet Manager

Thank you for your interest in contributing to **MUSE // Fleet Studio**!

## Local Development Setup

1. Ensure **Node.js `>= 22.17`** and **pnpm `10.x`** are installed.
2. Install dependencies:
   ```powershell
   pnpm install --frozen-lockfile
   ```
3. Start backend + frontend dev servers in parallel:
   ```powershell
   pnpm dev
   ```
   - Frontend: `http://127.0.0.1:5173`
   - Backend API: `http://127.0.0.1:4317`

## Quality Gates Before Opening a PR

All pull requests must pass the full verification suite:

```powershell
pnpm verify      # typecheck + build + unit tests + 50-account stress gate
pnpm test:ui     # Fastify & Vite dual-mode Playwright smoke tests (desktop + 390px mobile)
```

## Guidelines

- **Never commit secrets or runtime data**: Keep `data/`, `.env`, cookies, API keys, and `.venv/` out of commits.
- **Respect Safety Invariants**: Never weaken real/mock isolation, single-account task concurrency, idempotency keys, HTML iframe sandboxing, or human approval boundaries.
- **UI Consistency**: Preserve both Dark (`dark`) and Light (`light`) pure monochrome themes, AA text contrast (`>= 4.5:1`), `prefers-reduced-motion`, and zero horizontal overflow on `390×844` viewports.
- **Commit Messages**: Prefer concise conventional commits (e.g., `feat(web): ...`, `fix(server): ...`, `docs: ...`).
