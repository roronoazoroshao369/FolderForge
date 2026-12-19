# FolderForge Self-Host Guide (Linux / macOS / Windows)

This guide explains how to self-host **FolderForge** with **Mission Control Dashboard** and the **Streamable HTTP MCP endpoint** so Web AI Agents (ChatGPT, Claude Web, Gemini/custom MCP hosts) and CLI Agents (Claude Code, Cursor, Codex CLI) can safely use your machine as a full-capability parallel workstation.

---

## 1. Architecture Overview

| Service | Default Port | Endpoint | Purpose |
| --- | --- | --- | --- |
| **HTTP MCP Server** | `7410` | `http://127.0.0.1:7410/mcp` | Streamable HTTP MCP transport for Web & CLI AI Agents |
| **Mission Control Dashboard** | `7420` | `http://127.0.0.1:7420` | Web UI to inspect Host Capabilities, configure policy/tools, manage Fleet & Tunnels, and copy MCP client configs |
| **Multi-Project Gateway** *(optional)* | Manifest port | `http://127.0.0.1:<port>/projects/<id>/mcp` | Loopback gateway multiplexing isolated per-project workers with Bearer token or OAuth 2.1 |

---

## 2. Option 1 (Recommended — No Docker Required): 1-Click Launch on Windows, macOS & Linux

FolderForge runs **100% natively without Docker** on **Windows, macOS, and Linux** using governed `process` mode (enforcing workspace path boundaries, blocked command rules, secret redaction, and audit logging out of the box). Only **Node.js `>= 22.0.0` LTS** (`https://nodejs.org/`) is required.

### 1-Click Launchers (Auto-Install, Auto-Build, Auto-Sign-In & Open Browser)
Unzip the repository and launch directly for your OS:
- **Windows**: Double-click **`Start-FolderForge.bat`** in File Explorer.
- **macOS**: Double-click **`Start-FolderForge.command`** in Finder.
- **Linux**: Run `./start-folderforge.sh` (or double-click and choose *Run in Terminal*).
- **Any OS (Terminal)**:
  ```bash
  npm run quickstart
  ```

On the very first run, `scripts/quickstart.mjs` automatically installs root + Mission Control dependencies, compiles the TypeScript runtime and React SPA, generates a persistent `0600` credential in `.folderforge/quickstart-auth.json`, starts both **HTTP MCP (`:7410/mcp`)** and **Mission Control Dashboard (`:7420/app`)**, and **opens your default web browser already signed in**. Subsequent launches open the Dashboard in ~1 second.

### Check Host Capabilities (`doctor --json`)
```bash
node dist/main.js doctor --json
```
Automatically detects installed browsers and creative/media/office apps across standard Windows (`C:\Program Files\...`), macOS (`/Applications/...`, Homebrew), and Linux paths even when Docker is not installed.

---

## 3. Option 2 (Optional): Containerized Self-Host with Docker Compose

### Docker Prerequisites
- **Linux**: Docker Engine 24+ & Docker Compose v2
- **macOS**: Docker Desktop or OrbStack / Colima
- **Windows**: Docker Desktop with WSL 2 backend

### Step 1 — Configure `.env`
```bash
cp .env.example .env
```
Set a 32-byte hex `FOLDERFORGE_MCP_TOKEN` and point `FOLDERFORGE_HOST_WORKSPACE` to your host projects folder in `.env`.

### Step 2 — Launch Container
```bash
docker compose up -d --build
```
Then open `http://localhost:7420` in your browser and use **Settings -> Quick MCP Client Config** to copy ready-to-paste snippets for Web & CLI AI Agents.

---

## 4. Connecting Web AI Agents (Cloudflare Tunnel / OpenAI Tunnel / OAuth 2.1)

### Option A — Cloudflare Named Tunnel (Docker Profile)
1. Create a tunnel in Cloudflare Zero Trust pointing your hostname (e.g. `mcp.example.com`) to `http://folderforge:7410`.
2. Set `CLOUDFLARE_TUNNEL_TOKEN` in `.env`.
3. Start with the Cloudflare profile:
   ```bash
   docker compose --profile cloudflare up -d
   ```

### Option B — Manage Tunnels from Mission Control Dashboard
Open **Tunnels** in Mission Control (`http://localhost:7420/tunnels`) to:
- Start a quick `trycloudflare.com` tunnel or link your Cloudflare account for stable named subdomains.
- Link and supervise an **OpenAI Secure MCP Tunnel** for ChatGPT.
- Use **Copy MCP URL** / **Copy Web MCP JSON** on any active tunnel row.

### Option C — OAuth 2.1 Resource Server (Single-Project or Multi-Project Gateway)
- **Single-project HTTP MCP**: Set `FOLDERFORGE_AUTH_MODE=oauth`, `FOLDERFORGE_OAUTH_ISSUER`, and `FOLDERFORGE_OAUTH_RESOURCE` in `.env`.
- **Multi-Project Gateway**: Add an `oauth` block (`resource`, `issuer`, optional `scopes`, `readScope`, `writeScope`, `allowInsecureLoopbackHttp`) to your owner manifest JSON and launch:
  ```bash
  FOLDERFORGE_MULTI_PROJECT_GATEWAY_TOKEN="<32+ byte token>" \
    node dist/main.js multi-project serve --config /abs/path/projects.json
  ```
  The gateway serves RFC 9728 Protected Resource Metadata (`/.well-known/oauth-protected-resource`) and verifies OAuth 2.1 JWT access tokens in addition to (or instead of) the static gateway bearer token.

---

## 5. Security Checklist Before Exposing Publicly

1. Never bind unauthenticated endpoints to `0.0.0.0` or expose them over a tunnel (`--require-auth` is enabled by default in Docker Compose).
2. Keep `FOLDERFORGE_POLICY_MODE=dev` or `safe` unless a Docker/Podman sandbox is configured for `danger` mode.
3. Rotate `FOLDERFORGE_MCP_TOKEN` immediately if leaked.
4. Run `npm run verify` after applying patches or upgrading to confirm typecheck, lint, architecture checks, and unit tests all pass.
