# Security Policy

## Security Architecture & Boundaries

Muse Fleet Manager is designed as a **localhost-only** (`127.0.0.1`) personal control plane across Windows, macOS, and Linux:

1. **Cross-Platform Credential Protection (`LocalVault`)**:
   - API keys, session cookies, Connector tokens, and Dispatch API keys are encrypted at rest with **AES-256-GCM** (random 96-bit IV, 128-bit auth tag, AAD bound to vault ID + key name) under `data/vault/` (excluded from Git via `.gitignore`).
   - Master keys are stored in native OS vaults whenever available: **Windows DPAPI (`CurrentUser`)**, **macOS Keychain** (written via `/usr/bin/security -i` stdin, never CLI argv), or **Linux Secret Service** (`secret-tool` over D-Bus). Headless Linux servers support `keyfile` (`0600` outside `data/`), `env` (`MUSE_VAULT_KEY`), or `passphrase` (`scrypt`).
   - POSIX runtimes enforce `umask(0o077)`, `0700` data/profile directories, and `0600` atomic secret writes. All `MUSE_VAULT_*` environment variables are stripped before spawning Python sidecar or browser child processes.
2. **Loopback-Only Transport**: The control plane binds strictly to `127.0.0.1`. On headless Linux VPS deployments, access the dashboard over an SSH tunnel (`ssh -N -L 4317:127.0.0.1:4317 user@host`) rather than exposing the port publicly.
3. **Human-in-the-Loop Sentinel Policy**: This project intentionally preserves Meta Muse's Sentinel approval controls and does **not** bypass CAPTCHAs, authentication gates, or native approval prompts.
4. **Real vs. Mock Isolation**: Batch dispatching strictly isolates real protocol/connector accounts from local mock simulation accounts.
5. **Sandboxed Preview**: Untrusted HTML artifacts from agents render inside `<iframe sandbox="allow-scripts">` without `allow-same-origin`, preventing access to localhost control plane APIs.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities, credential leaks, or sandbox escapes.

Instead, report vulnerabilities privately via GitHub Security Advisories (**Security → Advisories → Report a vulnerability**) with:
- A concise description of the issue and affected files/endpoints.
- Minimal reproduction steps.
- Any suggested remediation.

We aim to acknowledge reports within 72 hours and ship a fix promptly.
