# Architecture map

## Entry points

`src/main.ts` parses the CLI. Subcommands dispatch to an execute function in their own module and exit.
Otherwise it loads config (`src/runtime/config.ts`), builds the `Container`
(`src/runtime/container.ts`), builds the tool registry (`src/tools/index.ts`), then starts
stdio or HTTP transport and, unless disabled, the dashboard.

For a standalone server, `loadConfig` checks `--config`, `FOLDERFORGE_CONFIG`,
`folderforge.yaml`, `.folderforge.yaml` and `.folderforge/config.yaml` in that order.
The first existing file overlays defaults. Environment overrides and CLI flags follow.
With no overrides the transport is stdio, the policy is `safe` and the preset is `vibe`.

## Request pipeline

```text
MCP client
  -> transport            src/server/transports/   (stdio, HTTP; auth builds the principal)
  -> MCP server           src/server/mcp-server.ts (tools/list, tools/call)
  -> ToolRegistry.call    src/tools/registry.ts
       audience check, classifyCall, OAuth scopes
       audit "tool_call"  -> authority and project-scope checks
       Workspace Capsule  -> PolicyEngine.evaluate (deny | approval | allow)
  -> tool handler(args, { config, projectRoot, container, control })
  -> audit result -> ToolResult { ok, data | error }
```

Child MCP tools and `call_runtime_tool` go through the same registry pipeline.

Trace `npm run smoke:stdio` in `scripts/smoke-stdio.mjs`. It initializes a client,
lists tools and calls `file_read`. The handler in `src/tools/file-tools.ts` resolves
the path against `ctx.projectRoot`. In `src/server/mcp-server.ts`, `toCallToolResult`
converts the internal result to MCP content. Check `isError` and the returned data
on the wire. A successful read can carry `data` without an `ok` field.

## Module map

### Core and request path

| Path | Responsibility |
| --- | --- |
| `src/core/` | Shared types, errors, logger, principal, process and path helpers. |
| `src/runtime/` | Config loading, dependency container, shutdown. |
| `src/server/` | MCP server, resources, prompts, tasks, transports, auth, protocol eras. |
| `src/tools/` | Native tool definitions, registry, presets, adaptive gateway, schema lock. |
| `src/policy/` | Risk table, policy engine, approvals, path, command and secret policy. |
| `src/adapters/` | Child MCP clients and facade, Blender runner. |

### Workspace, state and evidence

| Path | Responsibility |
| --- | --- |
| `src/workspace/` | Active workspaces, root handles, project memory, detection, undo vault. |
| `src/managers/` | Processes, database, LSP, patch transactions. |
| `src/audit/` | Audit event types and the audit log facade. |
| `src/evidence/` | Durable audit store, hash chain, migration. |
| `src/artifacts/` | Content-addressed artifact store. |
| `src/capsule/` | Workspace Capsules: deny-capable scope bound to a principal or task. |
| `src/isolation/` | Git worktree task isolation and health. |
| `src/workflows/` | Persisted role-scoped workflows and studio recipes. |
| `src/verification/` | Typecheck, lint, test and build verification reports. |
| `src/proof/` | Proof Packs for finished workflows. |

### Operations and remote access

| Path | Responsibility |
| --- | --- |
| `src/dashboard/` | Mission Control HTTP API and static SPA serving. |
| `src/control/` | `folderforge control`: dashboard lifecycle, auth store, service, origin. |
| `src/operator/` | Owner-only actions: trusted-host consent, SSH bridge, capability broker. |
| `src/provisioner/` | Fleet: one governed MCP instance per folder. |
| `src/multiproject/` | Multi-project gateway with a worker per project. |
| `src/distributed/` | Remote worker coordinator, HTTP API, worker runtime. |
| `src/tunnels/` | Public tunnel providers and reachability checks. |
| `src/cloudflare/` | Cloudflare account link and named tunnels. |
| `src/chatgpt/` | ChatGPT connection, Auth0 lifecycle, OpenAI Secure MCP Tunnel. |
| `src/share/` | `folderforge share`: temporary trial environment. |
| `src/sandbox/` | Docker and Podman launch wrapper. |

### Extensibility, setup and capabilities

| Path | Responsibility |
| --- | --- |
| `src/plugins/` | Plugin manager, plugin SDK CLI, curated MCP preset catalogs. |
| `src/marketplace/` | Signed plugin index, quarantine, install. |
| `src/agent/` | Project analysis and bounded code context. |
| `src/browser/` | Device and network emulation for Playwright. |
| `src/desktop/` | Virtual displays and desktop control. |
| `src/lsp/` | Language Server Protocol framing. |
| `src/doctor/` | `folderforge doctor` and the host capability manifest. |
| `src/onboarding/` | `init` and `connect` commands. |
| `src/setup/` | Browser setup and MCP client config installer. |

### Packages and other roots

| Path | Responsibility |
| --- | --- |
| `packages/mission-control/` | React SPA for the dashboard (Vite, own `package.json`). |
| `packages/adapter-godot/` | Godot adapter, imported as `#adapter-godot`. |
| `packages/vscode-remote-ssh/` | Optional VS Code extension for SSH-verified access. |
| `addons/folderforge_bridge/` | Godot 4 runtime bridge copied into game projects. |
| `scripts/` | Build, checks, smoke tests, benchmarks, release tooling. |
| `tests/` | `unit`, `integration`, `acceptance`, `contracts`, `fuzz`, `visual`. |

## Dependency rules

`npm run architecture:check` (`scripts/architecture-lib.mjs`) fails on:

- a runtime import cycle;
- `src/core/` importing a feature module;
- `src/tools/registry.ts` importing `src/runtime/container.ts`;
- `src/server/mcp-task-manager.ts` importing `src/tools/registry.ts`;
- a package importing from outside its own source folder.

## Runtime state

Per-project state lives in `.folderforge/` under the project root: config, approvals,
dashboard and Fleet state, credentials. Treat it as sensitive and never commit it.

## Large files

Several files run to thousands of lines, among them `src/dashboard/server.ts`,
`src/chatgpt/cli.ts`, and the larger `src/tools/*-tools.ts` modules. Search for the tool
name, route or function first, then read that region.
