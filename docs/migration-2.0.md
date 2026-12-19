# Migrating to FolderForge 2.0

> **Historical / superseded usage-control references (2026-12-03):** preserve the original evidence and design discussion below as of its recorded baseline. P0 owner direction supersedes any artificial usage, tool-count or inventory ceiling and quota-management recommendation; use the current Universal Agent Goal Map and verified P0 receipt instead. This does not supersede authorization, isolation, integrity, or actual resource/protocol safeguards.

This historical migration guide covers the `2.0.0` stable release prepared from
the validated RC.2 line. GitHub Actions run `29161853457` passed the complete
supported matrix, and `2.0.0` was subsequently published. For a new installation,
use the current npm dist-tag selected by your deployment policy rather than
assuming the old RC remains the active upgrade target.

## Runtime requirements

- Node.js 22 or newer is required. The release matrix covers Node 22 and Node 24
  on Ubuntu, macOS, and Windows.
- Rebuild or reinstall FolderForge after switching versions so the CLI and
  generated `dist/` match `package.json`.
- Confirm with `folderforge --version` before starting an MCP client.
- FolderForge no longer downloads Chromium from an npm lifecycle script. Normal
  installation is browser-download-free. Run `folderforge setup browser` only on
  machines that need browser tools, or add `--with-deps` when supported Linux
  operating-system packages are also required.
- Run `folderforge doctor` after migration. A missing Chromium runtime is a
  warning when Playwright is disabled and a failure when the adapter is enabled.
- Windows shell execution now uses `cmd.exe /d /s /c` by default; PowerShell and
  POSIX shells use their native command switches. Existing explicit
  `terminal.shell` overrides remain supported.

## Configuration and state paths

- Current project state lives under `.folderforge/`.
- Persisted approvals live at `.folderforge/approvals.jsonl` unless
  `FOLDERFORGE_APPROVALS_PATH` is explicitly set.
- Legacy `.vibemcp` paths are not read as current configuration/state. Preserve
  old data separately before moving only the records you intentionally trust.

## Tool-surface changes

The audited candidate contains 269 native tools. Preset sizes are:

| Preset | Native tools |
| --- | ---: |
| `vibe` | 71 |
| `vibe-lite` | 50 |
| `readonly` | 42 |
| `full` | 269 |

`vibe-lite` intentionally does not force-add the workspace group. It pins the
workflow, agent, and browser capabilities while staying at the common 50-tool
client limit. Dynamic child/plugin tools may increase counts outside capped
presets.

## Approval behavior

- Agent-facing MCP clients can create and inspect approval requests, but cannot
  call `approval_approve`, `approval_deny`, or `policy_set_mode`; those tools are
  excluded from the agent surface.
- Resolve requests through the dashboard admin plane. The requester principal
  cannot approve its own request, and pending requests expire after
  `policy.approvalTtlMs` (15 minutes by default).
- A `once` approval is bound to requester + exact tool + canonical arguments, is
  consumed by one retry, and cannot be replayed or used by another principal.
- A `session` approval is bound to requester + tool for the current process.
  Persisted history remains after restart, but the allowance is not re-armed.
- Runtime policy elevation, including `danger`, is an admin-plane operation.

## Approval-state hardening

Approval JSONL remains backward-compatible. On load, legacy records receive a
conservative legacy requester identity and expiry, are fingerprinted/redacted,
and are atomically compacted. New records store requester/approver identity,
expiry, a canonical SHA-256 argument fingerprint, and redacted argument evidence.

## Local plugins

Local plugins remain an explicitly trusted-code feature. Manifest network and
filesystem permissions are review/audit metadata, not OS-enforced isolation.
Only enable packages whose source and prepared runtime you trust. New installs
and updates record a SHA-256 package-tree digest and reject later tampering, but
this is not a signature or publisher proof. Remote marketplace distribution,
verified publisher identity, signed provenance, and hard sandboxing are not part
of this candidate.

## Release verification

Contributors and release operators should run:

```bash
npm run release:check
```

The command validates source, tests, audits, build output, tarball installation,
CLI behavior, HTTP authentication, and MCP initialize/list/call behavior.

## Migrating HTTP authentication to explicit modes

Existing loopback and static credential configurations remain valid when
`server.http.auth.mode` is omitted. The legacy fields are still supported:

```yaml
server:
  http:
    token: "..."
    apiKeys: ["..."]
    requireAuth: true
```

For a clearer contract, set `auth.mode: token`. Do not place OAuth settings next
to `token`/`apiKeys`; mixed configuration now fails startup.

A security-related behavior changed: when HTTP or the dashboard binds to a
non-loopback host without a credential, FolderForge no longer generates and
prints one. Configure `server.http.token`/`apiKeys` or
`server.dashboard.token` explicitly through a secret manager/environment.

To migrate a ChatGPT-facing endpoint to OAuth:

1. provision an external IdP and canonical public HTTPS `/mcp` resource;
2. remove `server.http.token`, `server.http.apiKeys`, and `requireAuth` fallback;
3. set `server.http.auth.mode: oauth` and the OAuth block documented in
   `docs/oauth.md`;
4. verify metadata/challenge/JWT audience and scopes before exposing it;
5. keep dashboard authentication separate.

Rollback is explicit: restore `mode: token` plus static credentials. FolderForge
never silently falls back from a broken OAuth configuration to token or no-auth.
