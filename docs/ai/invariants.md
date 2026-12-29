# Invariants and traps

Changing anything in the first four sections is a security change: add negative tests.

## Policy decision order

`PolicyEngine.evaluate` in `src/policy/policy-engine.ts`, first match wins:

1. Hard command deny, for `shell_exec` and `process_start` only.
2. `CRITICAL` risk outside `danger`: deny.
3. `readonly` mode and a mutating tool: deny (narrow owner containment actions excepted).
4. Policy-as-code `deny`: deny.
5. `danger` mode: allow. No approval of any kind applies.
6. `HIGH` risk, a `requireApproval` entry or a policy-as-code `approval` rule: approval
   required unless a matching session or one-time approval exists.
7. Otherwise allow. This includes mutating `MEDIUM` tools in `safe` and `dev`.

Workspace Capsules can deny a call before the policy engine runs.

In `danger`, shell and process commands still require a Docker or Podman sandbox unless
`terminal.sandbox.requireInDanger` is `false`.

Agents must not be able to approve their own requests or raise the policy mode. Keep such
tools `audience: 'admin'`.

## Paths

- Resolve every caller-supplied path with
  `ctx.container.policy.path.resolveSafe(input, ctx.projectRoot)`. The registry does not
  do this for handlers.
- It rejects paths outside allowed directories, denied globs, reserved `.folderforge/`
  control files and credential folders such as `.ssh`.
- Use `ctx.projectRoot`, not the process working directory.

## Commands and processes

- The destructive-command filter does not cover other tools that start processes. Pass
  argument arrays to a fixed executable, and never build a shell string from input.
- Honor `ctx.control?.signal` in long-running handlers and bound output size.
- Processes a component spawns must be stopped at shutdown, see `src/runtime/shutdown.ts`.

## Secrets, output and identity

- The registry redacts argument summaries in the audit log. It does not redact what a
  handler returns, so redact with `ctx.container.policy.secret.redactValue`.
- Identity comes from the transport through `ctx.control?.principal`, never from tool
  arguments.
- In stdio mode stdout is the protocol channel. Log through `src/core/logger.ts`.
- Non-loopback HTTP requires authentication. Port forwarding does not prove ownership.
- Operator state is owner-only. In `src/operator/trusted-host-store.ts` keep POSIX
  directory sync bounded at the filesystem root. Windows skips directory sync and
  still validates the store and its owner.
- Keep runtime state and environment files out of Git, npm and Docker independently.
  Before publishing, check the package and image inventories with synthetic files
  under `examples/` or `addons/` in a disposable copy. Never use actual credentials.

## Workspace state

Treat the active workspace as state that other calls may share, and use `ctx.projectRoot`
inside handlers. Activation is refused while project-bound operations are running
(`WORKSPACE_CONTEXT_BUSY`).

## Public contracts

- Native tool names, `mutates` and `risk`: `src/tools/schema-lock.ts`.
- MCP protocol behavior across versions: [compatibility notes](../mcp-protocol-compatibility.md).
- Published package contents: `files` in `package.json`.

## Traps

| Symptom | Cause and fix |
| --- | --- |
| Schema-lock test fails | New, renamed or reclassified tool. Update the lock on purpose. |
| Tool-count assertion fails | The exact count is also asserted in one unit test. |
| SPA change not visible | Check for a skipped Mission Control build. Install both lockfiles and rebuild from the root. |
| Dozens of files show as modified on Windows | Compare `git diff --summary` with `git -c core.filemode=false status -sb`. Inspect remaining content changes. |
| A test comparing exact file text fails only on Windows | Check `git ls-files --eol`. Preserve LF for POSIX launchers and CRLF for the batch file. |
| A launcher changes on checkout | `Start-FolderForge.sh` and `start-folderforge.sh` are different Git blobs. Inspect each with `git show HEAD:<name>`. Avoid bulk staging or restoring on case-insensitive disks. |
| Test uses stale code | Direct `vitest` runs skip the build that `npm test` performs. |
| Policy differs from the default | Check config, the CLI and persisted Mission Control state. See [startup order](architecture.md#entry-points). |

## Evidence

A local pass covers one operating system only. Platform claims need CI or direct evidence
for the exact revision. Skipped tests are not passing tests.
