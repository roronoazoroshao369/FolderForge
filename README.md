<div align="center">

# FolderForge

**Give your AI assistant a project folder. Choose what it can do. See what it did.**

[Get started](#quick-start) · [Connect your editor](#connect-your-editor) · [Hướng dẫn tiếng Việt](HUONG_DAN_CHAY_TOAN_TAP.md) · [Releases](https://github.com/roronoazoroshao369/FolderForge/releases)

[![CI](https://github.com/roronoazoroshao369/FolderForge/actions/workflows/ci.yml/badge.svg)](https://github.com/roronoazoroshao369/FolderForge/actions/workflows/ci.yml)
[![Node.js 22 or 24](https://img.shields.io/badge/Node.js-22%20%7C%2024-22865a)](docs/compatibility.md)
[![License Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-4263eb)](LICENSE)

</div>

FolderForge is a local MCP server for AI coding assistants. Start with a read-only folder in Cursor, Codex or Claude Desktop. Use **Mission Control** to manage multiple projects, review requests and inspect tool calls.

![Mission Control with tools grouped by preset and a sidebar for switching between projects, approvals and audit logs](docs/images/tools.png)

## Quick start

### From source

You'll need **Git** and **Node.js 22 or 24**. Run these commands in a terminal:

```sh
git clone https://github.com/roronoazoroshao369/FolderForge.git
cd FolderForge
node scripts/setup.mjs
node scripts/smoke-stdio.mjs
```

**Look for `"ok": true` and `"toolCall": "file_read"`.** You just tested a real MCP read in a temporary project. No AI account or API key is needed.

<details>
<summary>What gets installed? How do I update?</summary>

The [setup script](scripts/setup.mjs) builds the Git checkout locally. It uses npm bundled with Node to restore locked dependencies for the CLI and dashboard, replacing their `node_modules` folders. It doesn't install FolderForge globally or start a service.

To update a clean checkout on `main`, run `git pull --ff-only`, then rerun setup and the smoke test. For a fixed revision, check out a [release tag](https://github.com/roronoazoroshao369/FolderForge/tags) before setup.

</details>

## Mission Control (web UI)

Open the dashboard from the checkout:

```sh
node dist/main.js control start --project .
```

Use the private link printed in your terminal. Keep it out of screenshots and chat. Stop the dashboard with `node dist/main.js control stop --project .`.

| I want to… | Open | First action |
| --- | --- | --- |
| Check available tools | **Tools & Senses** | Search the tool catalog for `file_read`. |
| Set up a project | **Fleet → Advanced** | Pick a sample folder. Set preset and policy to `readonly`, choose token auth, then **Provision manually → Start local**. |
| Review a request | **Approvals** | Check the folder and arguments before deciding. |
| Check the result | **Audit** | Find the tool call and its matching result on that server. |

> [!WARNING]
> **Create & Start AI Fleet** runs directly on the host with owner access. Use the manual steps above for a read-only trial.

<details>
<summary>View the audit trail, automation recipes and mobile layout</summary>

**Audit** · The sample shows a successful read of `README.md`.

![Audit tool calls and results](docs/images/audit.png)

**Pipelines & Undo** · Review the inputs and output folder before running a recipe.

![Pipeline recipes for game assets](docs/images/pipelines.png)

**Mobile** · Tap the menu in the top left to switch screens.

<img src="docs/images/mobile.png" width="280" alt="Tools screen on a phone">

</details>

[Explore all ten screens in English and Vietnamese →](docs/mission-control.md)

## Connect your editor

For a local **stdio** connection, your editor starts the server itself. The dashboard is optional.
Create a sample folder with a file named `hello.txt`. Replace both paths below with absolute paths. On Windows you can use forward slashes, such as `C:/Projects/FolderForge/dist/main.js`.

### Claude Desktop or a generic MCP client

```json
{
  "mcpServers": {
    "folderforge": {
      "command": "node",
      "args": ["/path/to/FolderForge/dist/main.js", "--project", "/path/to/sample", "--stdio", "--policy", "readonly", "--tools-preset", "readonly", "--no-dashboard"]
    }
  }
}
```

### Cursor

Use the same JSON in your MCP configuration. If the file already contains servers, add only the `folderforge` entry inside `mcpServers`.

### Codex

```toml
[mcp_servers.folderforge]
command = "node"
args = ["/path/to/FolderForge/dist/main.js", "--project", "/path/to/sample", "--stdio", "--policy", "readonly", "--tools-preset", "readonly", "--no-dashboard"]
```

**Try asking:** “Use FolderForge to read hello.txt and tell me what's inside.” Compare the answer with your sample file.

## Explore further

[Tools](docs/tools.md) · [Security](SECURITY.md) · [All guides](docs/README.md) · [Changelog](CHANGELOG.md)

**Working on the code?** Start with [AGENTS.md](AGENTS.md), the [AI guide](docs/ai/README.md) and [current handoff](docs/ai/README.md#current-handoff).

The examples below use `folderforge` as shorthand for `node dist/main.js` from the checkout root.

<details>
<summary>Remote SSH and multi-project hosting</summary>

## Remote-SSH: authenticated owner one-click Fleet access

A Mission Control browser tab opened through **VS Code Remote-SSH → PORTS** is
**not automatically authorized** to execute commands on the VPS. Start the
Dashboard with explicit local owner authentication instead of disabling Origin
checks or trusting port forwarding as proof of host ownership.

### Single-command VPS / Remote-SSH AI Fleet quickstart

Run once on the **VPS** (not on the Mac), with a project root you control:

```bash
folderforge control start --no-open --project /home/devops
```

Token authentication is the default for a new Dashboard. FolderForge prints a signed Dashboard URL with an owner credential. The plane
listens on VPS loopback `127.0.0.1:7332`. Forward port `7332` with VS Code
Remote-SSH → PORTS, then open the signed URL through that forwarded port in
your local browser. Treat this signed link as a secret; the SPA retains its
credential only for the current browser tab and removes it from the address
bar after startup. Never publish the signed URL in logs or screenshots.

For an **already-running tokenless Dashboard**, upgrade its authentication
explicitly on the VPS rather than assuming `control start` will change a
running service's mode:

```bash
folderforge control auth token --project /home/devops
```

From the **authenticated owner** Dashboard, choose **Fleet**, select an allowed
folder, and click **Create & Start AI Fleet**. No separate Enable AI access
step is required for the default creation flow. The owner can
create/start/restart/revoke Fleet privileges without a VS Code extension.
The grant is scoped to the selected Fleet/workspace, subject to OS permissions,
hard command denials, audit, and the selected execution policy. A requested
start is **not** proof the child is healthy: check its runtime state.

**VSIX is optional.** The separate
[VS Code Remote-SSH verified workflow](packages/vscode-remote-ssh/README.md)
remains available for operators who prefer SSH-session-bound verification. It
is not a prerequisite for the authenticated Dashboard owner flow.
An anonymous PORTS-forwarded browser session cannot mint trusted-host grants.

To manage folders beyond `/home/devops`, explicitly pass approved roots such
as `--allow /srv` when starting the control plane. No command here grants root
privileges, bypasses sandbox policy, or publishes an MCP tunnel automatically.
Remote tunnels still require their separate authenticated configuration.

## Optional: multiple independent projects under one endpoint (F14 MVP)

An opt-in, loopback-only authenticated multi-project gateway accepts an owner
manifest and launches a separate bounded MCP worker for each authorized project.
Clients select a project during initialization. Ambiguous requests fail closed.
Optional F15 admission schedules concurrent project operations fairly, with
bounded in-flight requests and queues for resource safety, not cumulative usage.
The existing tunnel target and OS permissions are **not** changed by this
command. See [the gateway guide](docs/multi-project-gateway.md).

</details>

<details>
<summary>Dashboard commands, sharing and tunnels</summary>

## Share a temporary trial (one command)

`folderforge share` stands up a temporary single-project environment for the
current folder and prints ready-to-paste connection values — without touching
long-lived configuration:

```bash
cd /path/to/your/repo
folderforge share                          # auto tunnel (cloudflare when available)
folderforge share --tunnel none            # loopback only
folderforge share --tunnel openai          # OpenAI Secure MCP Tunnel (ChatGPT)
folderforge share --auth token             # default; oauth reuses project OAuth config
folderforge share --ttl 30                 # auto-teardown after 30 minutes (default 120; 0 disables)
folderforge share --tunnel cloudflare --named trial-mcp.example.com  # stable named tunnel (linked Cloudflare account)
folderforge share --json                   # machine-readable share.ready/ended/error lines
```

The command prints the MCP URL, a temporary bearer credential (in-memory only —
never written to disk, argv, or logs), and the tunnel id when `--tunnel openai`
is used (it delegates to the proven OpenAI supervisor, reusing the tunnel id and
key from `.folderforge/openai-tunnel-config.json` (0600) or
`CONTROL_PLANE_API_KEY`, with clear guidance when neither exists). Ctrl+C tears
everything down: the tunnel closes, the server stops, and the temporary
credential dies with the process.

### Dashboard commands

FolderForge ships a built-in web control plane so the whole machine can be run
from one dashboard instead of a terminal:

```bash
folderforge control start            # serves http://127.0.0.1:7332/app
folderforge control start --allow /home/you --allow /tmp
folderforge control status           # health + URL
folderforge control open             # start (if needed) and open the browser
folderforge control stop

# Dashboard token authentication is the default. Explicit none is opt-in. token/api-key
# mint a credential stored 0600 in .folderforge/control-auth.json (never in
# argv or control.json) and print a signed dynamic link (…/app?token=…):
folderforge control start --auth token        # or: api-key
folderforge control auth                      # show current mode (masked)
folderforge control auth api-key              # change later; restarts the plane
folderforge control auth none                 # back to open loopback

# ChatGPT without Cloudflare: supervise the OpenAI Secure MCP Tunnel alongside
# the plane — only the tunnel id and the API-key env-var NAME are persisted:
export CONTROL_PLANE_API_KEY='sk-...'
folderforge control start --openai-tunnel --tunnel-id tunnel_<32 hex>
```

Control state is per-project: every `control` command reads
`<projectRoot>/.folderforge/control.json`, and `--project` defaults to the
current working directory. Scripts and non-interactive shells must pass
`--project <dir>` explicitly — otherwise e.g. `control stop` from the wrong
directory reports "nothing to stop" while the plane keeps running.

The same ChatGPT tunnel can be configured from the app itself: **Tunnels →
ChatGPT tunnel (OpenAI)** saves the tunnel id + API-key env-var name (0600).
You can also paste the key itself (stored 0600 like the Cloudflare token,
shown only as a last-4 preview) instead of exporting the env var, and the
**Verify key** button probes the OpenAI API before anything is saved — an
in-app alternative to linking Cloudflare.

Opening `http://127.0.0.1:7332/` redirects to the Mission Control SPA at
`/app/`. The plane is loopback-only; for remote access set a token in
**Settings** or start a one-off public tunnel from the **Tunnels** screen.

**Fleet — one governed MCP per folder, as many as you need:**

1. **Fleet → Browse** to pick any folder inside the allowed roots (or create a
   new one with **New folder**).
2. Open **Advanced**. For a first run, select a sample project, set both the
   tool preset and policy to `readonly`, and choose bearer token authentication.
   **Create & Start AI Fleet** runs directly on the host with owner access.
3. Select **Provision manually**. Save the generated credential when shown.
   Choose **Start local** to serve `http://127.0.0.1:<port>/mcp`. Token/API-key modes
   require the issued credential, OAuth uses protected-resource discovery, and
   no-auth stays loopback-only.
4. Per instance you can **Configure** preset/policy, change **Auth**, rotate
   static credentials, toggle **auto-restart**, expose an authenticated instance
   with Cloudflare, or start the existing **OpenAI Secure MCP Tunnel** supervisor.
   The OpenAI control-plane API key is referenced by environment-variable name
   or pasted directly in the tunnel dialog (stored in the 0600 fleet state,
   injected into the supervisor's environment, never returned by the API), and
   a **Verify key** button probes the OpenAI API before starting.

The folder picker is restricted to the workspace plus every `--allow <dir>`
passed at `control start` (repeatable, persisted in `.folderforge/control.json`
and forwarded to the serving process). The same capabilities exist as MCP tools
(`provision_folder`, `provision_update`, `provision_rotate_token`, …) and as
governed dashboard routes (`POST /fleet/:id/policy`, `POST /fleet/:id/rotate-token`,
`POST /fleet/:id/tunnel`, `POST /fs/browse`, `POST /fs/mkdir`), all
policy-enforced and audit-logged.

To remove a single instance, use **Delete Fleet** on its card in the signed Dashboard
and type `DELETE FLEET`. To clean the entire inventory, use **Fleet → Delete all Fleets**
and type `DELETE ALL FLEETS`. The bulk operation confirms the exact list. Each deletion
attempts verified normal-service stops, removes managed credentials and revokes
scoped trusted-host grants. It never deletes project folders or source files.
Fleets with uncertain process state, tunnel teardown, or stale inventory remain
visible with their refusal reason; a failed batch is not reported as success.
After a control-plane restart, deletion compares the inventory actually read
from disk, not the reconciled in-memory PID/session fields. A stale child
such as a Fleet rooted in the Dashboard home cannot overwrite the parent
stop fence during shutdown. If
`FLEET_INVENTORY_STALE_WRITER` occurs, another writer changed the observed
inventory: stop any duplicate control plane, restart the Dashboard for its
original project root, refresh and retry. Never remove `fleet.json` manually
to bypass this guard. A live or unidentified prior process, or a lost PID,
can still yield `FLEET_PROFILE_STOP_UNVERIFIED`; verify termination before
retrying.

Free, Unlimited, Full Access is the P0 source contract across **all** profiles:
FolderForge does not meter authorized tool calls or cap total project, Fleet,
artifact or tool inventories. The upgrade retires old usage-control settings
without deleting existing user data. Hard command denies, policy, authentication,
audit and OS permissions remain in force. For longer commands use
`process_start` or an explicit `shell_exec.timeoutMs`; output, protocol and
process safety bounds still apply. Coordinate upgrades with the owner: existing
Trusted Host `vibe-lite` approval was bound to the previous tool surface and
requires a fresh signed owner grant before authorizing the expanded surface.
See [Goal Map](docs/strategy/UNIVERSAL_AGENT_GOALMAP_2026-11-15.md) and the exact
P0 integration receipt before claiming the contract is shipped.

**Reconnect recovery (lease fencing + orphan reaping):** every fleet/tunnel
start mints a fresh lease id, plane shutdown (SIGTERM/SIGINT or `control stop`)
stops the whole managed process tree (fleet instances, OpenAI tunnel
supervisors, tunnels, and spawned sessions), and a restarted plane reconciles
persisted pids against reality: verified orphans from a previous run are
reaped automatically on the next start, while a port held by a foreign
process yields an actionable error instead of a bare EADDRINUSE.

See [docs/adr-0012-mission-control-control-plane.md](docs/adr-0012-mission-control-control-plane.md)
for the design. The former [Agent Council](docs/agent-council.md) is historical, not an active runtime or independent review authority. Agent Loops and Responses orchestration are retired; legacy dashboard links redirect to Fleet. See the [December integration record](docs/continuation/CURRENT_CONTEXT.md) for historical evidence.

### ChatGPT through OpenAI Secure MCP Tunnel

For a private workstation or local project, provision an OpenAI tunnel and runtime API key once, then run:

```bash
export CONTROL_PLANE_API_KEY='sk-...'
folderforge connect chatgpt --openai-tunnel \
  --oauth \
  --tunnel-id tunnel_0123456789abcdef0123456789abcdef \
  --project /absolute/path/to/project
```

With `--oauth`, FolderForge reuses its Auth0/DCR lifecycle, starts a loopback-only OAuth resource server behind a separate per-run tunnel guard, verifies local discovery and the OAuth challenge, and supervises both processes until `Ctrl+C`. Omit `--oauth` to retain legacy static-token mode. After the first successful OAuth run, the same project normally needs only:

```bash
export CONTROL_PLANE_API_KEY='sk-...'
folderforge connect chatgpt --openai-tunnel
```

The API-key value is never persisted or placed in process argv. See [OpenAI Secure MCP Tunnel](docs/openai-secure-mcp-tunnel.md).

</details>

<details>
<summary>Browser, tools, security, HTTP and Godot</summary>

## Browser tools

Browser downloads are deliberately excluded from package installation. Set up
the package-compatible Chromium runtime explicitly:

```bash
folderforge setup browser --dry-run --json
folderforge setup browser
folderforge doctor
```

On supported Linux hosts that also need operating-system dependencies:

```bash
folderforge setup browser --with-deps
```

FolderForge resolves the Playwright runtime from its installed dependency tree;
the built-in adapter does not launch a mutable `npx` package. If Playwright or
Chromium is unavailable, FolderForge keeps non-browser tools usable and does not
advertise unusable `browser_*` wrappers. See
[Playwright setup and diagnostics](docs/playwright-macos.md).

## Core capabilities

- **Workspace:** activate one or more project roots and inspect health.
- **Files and code:** governed reads, writes, searches, diffs, code context, and
  transactional patches.
- **Commands and builds:** shell, managed processes, tests, builds, formatting,
  coverage, and package-manager operations.
- **Git:** status, diff, history, branches, commits, fetch/pull/push under policy.
- **MCP composition:** namespace or facade child MCP servers and local plugins,
  with optional digest-pinned Docker/Podman isolation.
- **Workflows:** persistent role-scoped plans with checkpoints and bounded
  evidence.
- **Mission Control:** local active-call/session/task/process/isolation view with
  persistent write freeze and governed containment actions.
- **Durable verification:** owner-bound typecheck/lint/test/build reports with
  explicit passed, failed, skipped, and unavailable evidence across restart.
- **Artifacts and UI quality:** content-addressed evidence, screenshot baselines,
  pixel comparison, bounded accessibility/contrast audit, device/network
  emulation, and governed composed UI flows.
- **Distributed workers:** TLS-gated remote worker API/CLI with short-lived
  identity, encrypted jobs, leases/fencing, artifact transfer, no-replay blocking,
  and signed completion evidence.
- **Verified marketplace:** Ed25519 publishers, immutable signed entries,
  SBOM/provenance binding, quarantine scans, moderation, and disabled installation.
- **Optional integrations:** Playwright browser tools, databases, OAuth/ChatGPT,
  and a shipped Godot 4 addon.

The exact CLI and tool reference lives in [the documentation index](docs/README.md)
rather than this landing page. Operational guides:

- [Browser emulation and flows](docs/browser-emulation-flows.md)
- [Distributed workers](docs/distributed-workers.md)
- [Verified marketplace](docs/marketplace.md)
- [Benchmark operations](docs/benchmark-operations.md)
- [Beta evidence and graduation](docs/beta-program.md)

## Safety model

FolderForge treats the agent as capable but not fully trusted.

- Paths must remain inside configured workspace roots and pass denied-glob,
  symlink/junction, and protected-directory checks.
- Commands and tools are classified by risk and evaluated under `readonly`,
  `safe`, `dev`, or `danger` policy.
- In `safe` and `dev`, `CRITICAL` actions are denied. `HIGH` actions require a
  matching approval. Explicit rules can deny calls or require approval at lower
  risk levels. Agent MCP clients cannot approve their own requests or elevate policy.
- Arguments, output, approvals, diagnostics, and audit records use bounded secret
  redaction.
- HTTP defaults to loopback. Non-loopback use requires explicit authentication.

`--policy danger` bypasses all manual approval requirements for authorized tools,
including HIGH and CRITICAL calls. Explicit denies, destructive-command blocks,
workspace/path/Capsule containment, authorization, audit, and genuine resource
and protocol safety protections remain enforced. `--dangerously-allow-critical` is retained only as a deprecated no-op.
Read [Security](SECURITY.md) and the [technical security model](docs/security.md)
before exposing FolderForge beyond a trusted local machine.

## Authenticated HTTP

Stdio is the recommended local MCP transport. HTTP is useful for a fixed trusted
client or an OAuth deployment.

Generate a strong token and start a loopback endpoint:

```bash
TOKEN="$(openssl rand -hex 32)"
folderforge --project . --http --auth token --require-auth \
  --host 127.0.0.1 --port 7331 --token "$TOKEN"
```

Call it with a bearer token:

```bash
curl -sS -X POST http://127.0.0.1:7331/mcp \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"example","version":"1.0.0"}}}'
```

If a tunnel client such as `cloudflared` or `ngrok` is running on the same
machine and actually publishes the port being bound, FolderForge refuses to
start an *unauthenticated* HTTP server on that port. Tunnels that only publish
unrelated ports no longer block the start (a warning names the detected
clients), while a tunnel whose published ports cannot be determined stays
conservative. Authenticate the server, or pass `--allow-unauthenticated-tunnel`
when the exposure is known to be intentional. See the [tunnel exposure guard](docs/security.md#tunnel-exposure-guard).

Static credentials never act as OAuth credentials. OAuth mode never falls back
to `X-API-Key`. For ChatGPT/Auth0 and external authorization-server setup, use:

- [ChatGPT connection guide](docs/chatgpt-connect.md)
- [OAuth deployment reference](docs/oauth.md)
- [OAuth architecture decision](docs/adr-0004-oauth-resource-server.md)


## CLI flags reference

| Flag | Alias | Description | Default |
|---|---|---|---|
| `--tools-preset <id>` | | Filter advertised tools: `vibe`, `vibe-lite`, `readonly`, `full`, `godot`, `adaptive` (small core + governed `call_runtime_tool` gateway) | `vibe` |
| `--http` | | Select HTTP transport. Mutually exclusive with `--stdio` | off |
| `--stdio` | | Enable stdio transport | on |
| `--port <n>` | | HTTP listen port | `7331` |
| `--host <h>` | | HTTP bind host | `127.0.0.1` |
| `--auth <mode>` | | Auth mode: `none`, `token`, `oauth` | `none` |
| `--token <value>` | | Static bearer token (used with `--auth token`) | — |
| `--api-key <csv>` | | One or more API keys accepted in `X-API-Key` header | — |
| `--require-auth` | | Refuse requests that have no valid credential | off |
| `--allow-unauthenticated-tunnel` | | Bypass the tunnel-exposure guard (see [Security](docs/security.md)) | off |
| `--policy <mode>` | | Risk policy: `readonly`, `safe`, `dev`, `danger` | `safe` |
| `--dangerously-allow-critical` | | Deprecated no-op retained for compatibility; `danger` already bypasses approvals | off |
| `--project <path>` | `-p` | Workspace root | `cwd` |
| `--config <path>` | `-c` | Config file path | auto-detect |
| `--no-dashboard` | | Disable the local dashboard server | off |
| `--dashboard-port <n>` | | Dashboard listen port | `7332` |
| `--version` | `-v` | Print version and exit | — |
| `--help` | `-h` | Print help and exit | — |

## Tool surface

Clients imposing their own tool-count limit can select a preset or the adaptive
surface. FolderForge presets select groups for relevance and policy, not a
fixed number of tools:

```bash
folderforge --project . --stdio --tools-preset vibe
folderforge --project . --stdio --tools-preset vibe-lite
folderforge --project . --stdio --tools-preset readonly
folderforge --project . --stdio --tools-preset full
folderforge --project . --stdio --tools-preset adaptive   # core + call_runtime_tool gateway
```

You can also enable groups or individual tools. Run `folderforge --help` and see
[Tools reference](docs/tools.md). ChatGPT connections also accept an explicit
`--tools-preset adaptive` when the external client's advertised list is too
large; selected policy and authorization continue to apply. Tool counts are intentionally not hard-coded
here because integrations and generated surfaces can change. Workflow,
verification and owner Folder Picker discovery expose continuation pages
instead of silently hiding records beyond a fixed first page. See
[Mission Control](docs/mission-control.md) for the API and UI behavior.

## Godot addon

The checkout includes `addons/folderforge_bridge`, the Godot 4 runtime bridge
used by FolderForge's live-game tools. Copy that directory into a Godot project,
enable the plugin, and follow [the Godot guide](docs/godot-mcp.md). The bridge
binds to loopback by default and does not replace FolderForge policy or approval
checks.

</details>

<details>
<summary>Developer checks and roadmap</summary>

Run the local checks before a review:

```bash
npm run verify
npm run docs:check
```

For [release verification](docs/releasing.md), `npm run release:check` also needs
network access, a clean checkout matching the canonical `origin/main` and an
annotated release tag. Platform claims require evidence for the exact revision.

The [Universal Agent Goal Map](docs/strategy/UNIVERSAL_AGENT_GOALMAP_2026-11-15.md),
[roadmap](docs/strategy/UNIVERSAL_AGENT_ROADMAP_2026-11-15.md) and
[task ledger](tasks/universal-agent-todo.md) describe product direction.
Full Access, desktop, Blender and independent ten-agent isolation still need
workflow-specific evidence.

</details>

## Documentation

Start at [docs/README.md](docs/README.md).

- [Getting started and compatibility](docs/README.md#getting-started)
- [Tools and adapters](docs/README.md#reference)
- [Security](docs/README.md#security)
- [Architecture](docs/README.md#architecture)
- [Migration](docs/README.md#migration)
- [Release process](docs/releasing.md)
- [Contributing](CONTRIBUTING.md)
- [Support](SUPPORT.md)

## Compatibility

FolderForge supports Node.js 22 and 24. The [CI matrix](.github/workflows/ci.yml)
runs on Linux x64. Windows CI is paused and macOS is unscheduled.
See [Compatibility](docs/compatibility.md) for evidence rules.

## Contributing

Issues and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md),
[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md), and [SUPPORT.md](SUPPORT.md) first.
Security vulnerabilities must follow [SECURITY.md](SECURITY.md), not a public
issue.

## License

Apache-2.0. See [LICENSE](LICENSE).
