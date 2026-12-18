# Security Policy

## Security Architecture & Boundaries

Muse Fleet Manager is designed as a **localhost-only** (`127.0.0.1`) personal control plane:

1. **Local Credential Protection**: API keys, session cookies, Connector tokens, and Dispatch API keys are encrypted at rest via Windows DPAPI (`CurrentUser`) under `data/vault/` (excluded from Git via `.gitignore`).
2. **Human-in-the-Loop Sentinel Policy**: This project intentionally preserves Meta Muse's Sentinel approval controls and does **not** bypass CAPTCHAs, authentication gates, or native approval prompts.
3. **Real vs. Mock Isolation**: Batch dispatching strictly isolates real protocol/connector accounts from local mock simulation accounts.
4. **Sandboxed Preview**: Untrusted HTML artifacts from agents render inside `<iframe sandbox="allow-scripts">` without `allow-same-origin`, preventing access to localhost control plane APIs.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities, credential leaks, or sandbox escapes.

Instead, report vulnerabilities privately via GitHub Security Advisories (**Security → Advisories → Report a vulnerability**) with:
- A concise description of the issue and affected files/endpoints.
- Minimal reproduction steps.
- Any suggested remediation.

We aim to acknowledge reports within 72 hours and ship a fix promptly.
