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

## 2. Quick Start with Docker Compose (Recommended — Linux, macOS, Windows)

### Docker Prerequisites
- **Linux**: Docker Engine 24+ & Docker Compose v2
- **macOS**: Docker Desktop or OrbStack / Colima
- **Windows**: Docker Desktop with WSL 2 backend

### Step 1 — Configure `.env`
```bash
cp .env.example .env
```

Generate a strong 32-byte token and set `FOLDERFORGE_MCP_TOKEN` in `.env`:

- **Linux / macOS**:
  ```bash
  openssl rand -hex 32
  ```
- **Windows (PowerShell)**:
  ```powershell
  -join ((1..32) | ForEach-Object { '{0:x2}' -f (Get-Random -Maximum 256) })
  ```

Update `FOLDERFORGE_HOST_WORKSPACE` in `.env` to point to the folder you want AI Agents to work in:
- **Linux**: `/home/<user>/projects`
- **macOS**: `/Users/<user>/projects`
- **Windows**: `C:/Users/<user>/projects`

### Step 2 — Launch FolderForge
```bash
docker compose up -d --build
```

Check health:
```bash
docker compose ps
docker compose logs -f folderforge
```

### Step 3 — Open Mission Control Dashboard
1. Open `http://localhost:7420` in your browser.
2. Go to **Settings** -> paste your `FOLDERFORGE_MCP_TOKEN` (or `FOLDERFORGE_DASHBOARD_TOKEN`) -> **Save & reload**.
3. Go to **Tools** -> review **Host Capabilities & Senses** (Playwright, Chromium, FFmpeg, Docker, Xvfb, GPU, etc.).
4. Go to **Settings -> Quick MCP Client Config** to copy ready-to-paste configs for ChatGPT/Web AI Agents, Claude Desktop, Cursor, or Codex CLI.

---

## 3. Native Host Mode (Maximum Hardware Access: GPU, Godot, Blender, GIMP, Local Docker)

When you want AI Agents to use native desktop apps installed directly on your host (Godot, Blender, GIMP, Inkscape, LibreOffice, native GPU, or Docker/Podman sandboxes):

### Native Host Prerequisites
- Node.js `>= 22.0.0`
- Run `npm ci && npm run build` once in the repo root.

### Check Host Capabilities (`doctor --json`)
```bash
node dist/main.js doctor --json
```
The `capabilities` field reports detected host tools and senses (`playwright`, `chromium`, `godot`, `blender`, `gimp`, `inkscape`, `ffmpeg`, `libreoffice`, `docker`, `podman`, `display`, `xvfb`, `gpu`).

### Start Mission Control + HTTP MCP
- **Linux / macOS**:
  ```bash
  export FOLDERFORGE_MCP_TOKEN="$(openssl rand -hex 32)"
  node dist/main.js --http --port 7410 --dashboard-port 7420 \
    --policy-mode dev --tools-preset full --require-auth \
    --token "$FOLDERFORGE_MCP_TOKEN"
  ```
- **Windows (PowerShell)**:
  ```powershell
  $env:FOLDERFORGE_MCP_TOKEN = -join ((1..32) | ForEach-Object { '{0:x2}' -f (Get-Random -Maximum 256) })
  node dist/main.js --http --port 7410 --dashboard-port 7420 `
    --policy-mode dev --tools-preset full --require-auth `
    --token $env:FOLDERFORGE_MCP_TOKEN
  ```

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
