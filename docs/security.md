# Security

FolderForge assumes the agent is capable but not fully trusted. Security is
enforced server-side; the agent can request anything, but the policy engine
decides.

## Policy modes

Set at startup via `policy.defaultMode` or changed at runtime through the dashboard admin endpoint `POST /policy/mode`. The frozen `policy_set_mode` definition is admin-only and is not exposed to agent MCP clients.

| Mode | Mutations | HIGH risk | CRITICAL |
| --- | --- | --- | --- |
| `readonly` | denied | denied | denied |
| `safe` | allowed (LOW/MEDIUM) | approval | denied |
| `dev` | allowed | approval | denied |
| `danger` | allowed | allowed without approval | allowed without approval |

`danger` is an explicit zero-manual-approval posture. After authorization and
hard-deny/containment checks pass, it bypasses `policy.requireApproval`, HIGH and
CRITICAL approval gates, policy-as-code `approval`, and session approvals.
Policy-as-code `deny`, blocked commands, path/workspace boundaries, denied globs,
Capsule containment, admin-only authorization, OAuth/scope checks, audit, and
genuine resource/protocol/integrity protections remain enforced. The P0 source
contract retires artificial usage controls across profiles, not only authenticated
managed trusted-host `danger` Fleets. The legacy `allowCriticalInDanger` setting is read
for compatibility but has no effect; `--dangerously-allow-critical` is a
deprecated no-op.

The decision logic lives in `PolicyEngine.evaluate` (`src/policy/policy-engine.ts`).
Use the `policy_explain` tool to dry-run any call and see the decision
(`allow`/`deny`/`approval`) and contributing factors **without** executing it or
creating an approval request (backed by `PolicyEngine.explain`).

## Path policy

`src/policy/path-policy.ts` guarantees that every file path:

1. resolves **inside** an allowed directory (`workspace.allowedDirectories`);
2. is **not** matched by a denied glob (`workspace.deniedGlobs`, e.g. `**/.env`,
   `**/*.pem`, `**/node_modules/**`);
3. does **not** escape via symlink (the nearest existing ancestor is
   `realpath`-resolved and re-checked);
4. does not touch protected credential folders (`~/.ssh`, `~/.aws`, `~/.gnupg`,
   `~/.config/gcloud`, `~/.kube`).

Violations throw `PathEscapeError` and surface as a structured tool error.

Agent-facing recursive walkers and scanners use `lstat`, do not follow symbolic
links, and re-apply `PathPolicy` before reading entries. This covers
`list_directory`, source search, `code_context`, project analysis, policy-as-code
loading, and the bundled Godot adapter. Directory copy rejects trees containing
symlinks or special filesystem entries rather than importing an alias into the
workspace. Patch transactions revalidate every path at preview, apply, rollback,
and recovery; `force=true` may override a content conflict but never a boundary
failure. Managed task worktrees likewise revalidate tracked and untracked source
and destination paths immediately before copy, removal, and rollback recovery.
These checks block static links and directory swaps observable between transaction
phases. As with path-based APIs generally, eliminating the final
kernel-level TOCTOU window against a hostile same-user process requires an
external OS/container boundary or descriptor-relative filesystem primitives.

## Command policy

`src/policy/command-policy.ts` classifies shell commands:

- **CRITICAL** (always blocked): `rm -rf /`, `sudo`, `mkfs`, `dd if=`,
  `chmod -R 777 /`, `curl ... | bash`, `git reset --hard`, `git push --force`,
  fork bombs, `docker system prune`, `kubectl delete`, `terraform apply`, ...
- **HIGH** (approval): `git push`, `git reset`, `docker rm`, `npm publish`,
  `rm -rf ...`.
- **MEDIUM** classifier matches include package installs, `docker compose up`, and builds.
- **LOW** classifier matches include commands with no known risky pattern.

For `shell_exec`, the classifier result has a runtime floor of **HIGH**. A host
shell is not a filesystem sandbox: an apparently benign command, script, or
interpreter can access paths outside `workspace.allowedDirectories` using the
FolderForge process user's OS permissions. Consequently every host-shell
invocation requires approval in `safe`/`dev`; known destructive patterns remain
hard denied.

In `danger`, `shell_exec` and `process_start` fail closed by default unless
`terminal.sandbox.mode` is `docker` or `podman`. The container uses a digest-pinned
pre-existing image, a read-only root, dropped capabilities, no-new-privileges,
resource limits, no network by default, and only the active workspace mounted
read-write at `/workspace`. `terminal.sandbox.requireInDanger: false` is an
explicit trusted-host compatibility escape hatch; it restores host execution but
does not bypass blocked commands or other hard boundaries. See [Sandboxing](sandbox.md).

Config `policy.blockedCommands` adds project-specific substring/wildcard rules
on top of the built-in regex set.

## Secret policy

`src/policy/secret-policy.ts` detects and redacts common credentials (OpenAI,
Anthropic, AWS, GitHub, Google, Slack tokens, private-key blocks, generic
`key=value` secrets). It powers:

- `secret_scan` for explicit scans;
- terminal env redaction when `terminal.envPolicy: redact`;
- output redaction before content leaves the server.

## Child and plugin sandboxing

Trusted adapters may continue to use `sandbox.mode: process`. Process mode is not
host isolation: code executes with the current user's operating-system privileges,
though plugin environment inheritance remains restricted.

Docker and Podman modes wrap the child in a real container boundary with
`--pull=never`, a digest-pinned image by default, dropped Linux capabilities,
`no-new-privileges`, a read-only root filesystem, bounded PID/CPU/memory/tmpfs,
and explicit bind mounts. Plugin files are read-only at `/plugin`; the project is
mounted only when declared and then only at `/workspace`; networking is disabled
unless declared. Only explicitly configured environment names are forwarded into
the container. Invalid configuration blocks the adapter rather than falling back
to process mode. `folderforge doctor` verifies the runtime and exact local image.

This boundary reduces damage from plugin code but does not authenticate the image
publisher, fix a vulnerable container runtime/kernel, or make unsafe writable
mounts harmless. Use reviewed digest-pinned images, patched rootless runtimes where
practical, and the smallest mount/network contract. See [Sandboxing](sandbox.md).

## Artifact integrity and privacy

Artifact objects are stored beneath `.folderforge/artifacts` under full SHA-256
identities with atomic mode-`0600` metadata and object writes, per-object payload
protection, and integrity verification on read. The directory is gitignored. Screenshots can
still be returned inline to the active MCP client; storing an artifact does not
redact visual content or make it safe to publish. Treat artifacts as project data,
delete sensitive evidence deliberately, and do not attach unreviewed artifacts to
public beta or benchmark reports.

## Distributed-worker boundary

The dedicated worker API is separate from MCP HTTP. Loopback may use HTTP for
local testing; non-loopback binds require an explicit TLS certificate and key.
Workers use short-lived signed bearer tokens plus Ed25519 result signatures.
Bearer tokens are never agent-visible, and worker private keys stay on the worker.
Jobs use encrypted-at-rest payloads, leases, monotonic fencing, bounded heartbeats,
and explicit `idempotent`/`no-replay` contracts. An acknowledged no-replay job
with an uncertain outcome becomes blocked rather than silently executing twice.
Remote workers execute only an explicit CLI allowlist through their own policy and
audit pipeline; admin, `distributed_*`, and `marketplace_*` recursion is rejected.
See [Distributed workers](distributed-workers.md).

The current coordinator is single-writer durable state, not active-active
consensus. Do not place it on an eventually consistent shared filesystem or claim
multi-tenant workload isolation without external identity, host sandbox/VM,
monitoring, and incident-response controls.

## Marketplace boundary

Marketplace metadata is immutable and Ed25519-signed by a locally trusted
publisher. Sync accepts bounded HTTPS/local sources, verifies signatures and
version conflicts, and never executes packages. Quarantine verifies package,
manifest, SBOM, provenance, and source digests; rejects traversal, links, devices,
nested archives, lifecycle scripts, secret findings, and extraction budgets; then
installs only in disabled state. Publisher revocation and local security holds
prevent further quarantine/install without rewriting signed evidence.

Static/quarantine scanning is not proof that code is harmless. A public hosted
marketplace additionally needs real publisher proofing, moderation, takedown,
legal/licensing, vulnerability response, hosting availability, and external beta
evidence. See [Verified marketplace](marketplace.md).

## Approvals

In `safe` and `dev`, HIGH actions and tools listed in
`policy.requireApproval` create a pending `ApprovalRequest`
(`src/policy/approvals.ts`); CRITICAL actions remain denied. In `danger`, once
hard-deny and authorization checks pass, all approval requirements are bypassed,
including policy-as-code `approval`, and no `ApprovalRequest` is created.
Agent-facing MCP clients may create and inspect requests but cannot approve,
deny, or elevate policy.
Resolution is restricted to the dashboard admin endpoints
`POST /approvals/:id/approve|deny`.

Every request records a requester principal and `expiresAt`; the default lifetime
is `policy.approvalTtlMs = 900000` (15 minutes). The requester cannot approve its
own request, even if the same credential is presented through another plane.
A distinct admin principal is recorded as `approverId` when resolving it.

Approvals are **persisted across restarts** in
`<project>/.folderforge/approvals.jsonl` (or the explicit
`FOLDERFORGE_APPROVALS_PATH` override). A `once` approval matches requester,
exact tool, and canonical arguments, is consumed by one retry, and cannot be
replayed or used by another principal. Exact matching uses a SHA-256 fingerprint
of the canonical unredacted arguments; persisted records retain only recursively
redacted argument evidence and are written mode `0600`. A `session` approval is
scoped to requester + tool for the current process and is not re-armed after
restart. Audit summaries use the same key-aware, regex, and entropy-based
redaction path.

## MCP HTTP authentication

`server.http.auth.mode` supports `none`, `token`, and `oauth`.

- `none` is accepted only on loopback.
- `token` accepts explicitly configured static credentials through
  `Authorization: Bearer` or `X-API-Key`; comparisons are constant-time.
- `oauth` accepts only a Bearer JWT from the configured external authorization
  server. Static token/API-key configuration is rejected rather than used as a
  fallback.

OAuth mode is a resource-server implementation, not a bundled identity
provider. Startup discovers the explicitly configured issuer, requires PKCE
`S256` support and the selected CIMD/DCR/predefined client strategy, validates
endpoint schemes, and constrains discovered JWKS to the issuer host or an
explicit trust configuration. Production issuer/resource/JWKS URLs require
HTTPS. The unsafe HTTP escape hatch permits loopback URLs only.

Every OAuth request verifies signature, allowed asymmetric algorithm, exact
issuer, exact resource audience, `exp`, `nbf`, access-token JWT type when present,
and scopes. Missing/invalid tokens
return `401` with RFC 9728 `resource_metadata`; insufficient transport scope
returns `403` with `error="insufficient_scope"`, the required scope, and the
same metadata URL. Tool-level step-up errors include
`_meta["mcp/www_authenticate"]` for ChatGPT.

**UA-003 request-binding increment (source candidate):** A legacy stateful
HTTP MCP session captures its verified authorization context at initialization.
Subsequent requests must match that context, including effective scope and
role claims, not just issuer/subject/client identity. Equivalent refreshed
tokens remain compatible; changed rights require a new session, and a context
mismatch is rejected before dispatch. On `auth.mode: none`, a caller-supplied
Authorization or API-key header never becomes an authenticated credential
principal. This does not establish complete Fleet-aware per-call binding,
stdio/tunnel authority, or evidence of the effective child executor profile.

Read-only tools require `folderforge:read`; mutating tools require both
`folderforge:read` and `folderforge:write`. Enforcement occurs before the tool
registry invokes the handler and is repeated inside the registry as defense in
depth. OAuth principals always have role `agent`. They cannot advertise or call
admin-only tools, approve their own requests, change policy mode, or inherit
dashboard authority.

FolderForge does not log or persist access/refresh tokens, authorization codes,
client secrets, private keys, PKCE verifiers, or cookies. OAuth request failures
return generic messages so crypto/discovery internals are not reflected to the
client. Issuer/resource URLs may appear in startup logs because they are public
metadata, not credentials.

The Auth0/ChatGPT orchestrator follows the same boundary. It invokes Auth0 CLI and
tunnel processes with argument arrays and `shell: false`, validates tenant/public
URLs structurally, and never requests or stores the Auth0 Management API token.
Tenant overrides must already exist in the authenticated Auth0 CLI tenant list.
Authorization, token, registration, and JWKS metadata must remain on that tenant's
HTTPS origin; redirects are rejected and metadata responses are capped at 1 MiB.
Provisioning lists APIs before create, matches the exact resource identifier, and
uses a targeted Management API PATCH that preserves unrelated scopes and their
descriptions while appending only missing FolderForge scopes. A PID lock prevents
concurrent mutation; a failed attempt stops only processes it started. Disconnect
never deletes remote Auth0 resources automatically.

Generated config and receipts are mode `0600` on POSIX and ignored beneath
`.folderforge`. Receipt validation recursively rejects secret-shaped keys in
snake/camel/kebab variants and JWT-shaped values. Quick mode's open-DCR and
temporary-tunnel risk is displayed explicitly; secure mode fails closed without a
stable HTTPS public URL and predefined-client workflow.

See `docs/chatgpt-connect.md`, `docs/oauth.md` and `docs/adr-0004-oauth-resource-server.md` for deployment,
threat-model, and ChatGPT setup details.

## Tunnel exposure guard

Binding to `127.0.0.1` is not by itself a security boundary. A tunnel client
running on the same host can publish that loopback port to the public internet,
and an unauthenticated FolderForge server behind such a tunnel exposes the full
tool surface to anyone who learns the URL.

Before starting an unauthenticated HTTP transport, FolderForge inspects the local
process list for known tunnel clients (`cloudflared`, `ngrok`, `localtunnel`,
`tailscale funnel`/`serve`, `bore`, `frpc`). If one is running, startup fails:

```
Refusing to start without authentication: tunnel client(s) cloudflared are
running on this host, so the loopback bind may be reachable from the public
internet. Supply --api-key or --token, or pass --allow-unauthenticated-tunnel
to accept the risk.
```

The fix is to authenticate the server with `--token` or `--api-key`. Only when
the running tunnel is known to be unrelated to FolderForge should the check be
waived, with `--allow-unauthenticated-tunnel` or
`FOLDERFORGE_ALLOW_UNAUTHENTICATED_TUNNEL=1`. Detection is best-effort: it never
blocks an authenticated server, and a failure to read the process list is
treated as "no tunnel detected" rather than a hard error.

## Dashboard auth

The dashboard (`src/dashboard/server.ts`) is unauthenticated when bound to a
loopback host (`127.0.0.1`, `::1`, `localhost`), since that is same-machine
only. When bound to any **non-loopback** address it **requires a bearer token**:

- Set it explicitly via `server.dashboard.token`.
- Startup fails on a non-loopback dashboard bind when the token is absent; no credential is generated or printed.

Clients authenticate with `Authorization: Bearer <token>` or a `?token=<token>`
query parameter; the comparison is constant-time. Missing/invalid tokens get a
`401` with a `WWW-Authenticate: Bearer` header. Binding to a non-loopback host
with no token available is a startup error.

## Audit

Every new call, denial, approval, and terminal outcome is
persisted as a versioned hash-chained envelope in
`<project>/.folderforge/audit/audit.v2.jsonl` and kept as the original event in a
500-entry ring buffer for `audit_recent` and the dashboard `/audit` endpoint.
Tool argument summaries are bounded and redacted before recording; raw approval
arguments are not copied into audit summaries. The legacy v1 path
`.folderforge/audit/audit.jsonl` is read only for diagnostics or an explicit
migration and is never silently promoted to trusted v2 evidence.

Audit durability is explicit:

```yaml
audit:
  durability: best-effort # required | best-effort
  requireForHighRisk: true
  requireForAuthenticatedHttp: true
```

With the defaults, LOW/MEDIUM local stdio calls use best-effort logging, while
HIGH/CRITICAL operations and token- or OAuth-authenticated HTTP calls require a
durable audit write. Required writes are flushed before the handler starts. If
that write fails, the call returns `AUDIT_UNAVAILABLE` and the handler does not
run. If terminal evidence fails after a handler has started, FolderForge returns
`AUDIT_OUTCOME_UNCERTAIN`; clients must not retry that operation automatically.

Setting `audit.durability: required` also makes audit-storage preflight a startup
requirement. Preflight verifies the sequence, previous-record hash, canonical
record hash, and any known Ed25519 signature before required execution proceeds.
Modification, deletion, insertion, reordering, and incomplete trailing records are
reported explicitly. Best-effort mode logs storage failures and preserves the
in-memory event, but it does not provide durable evidence for the affected call.

Verify or migrate evidence offline with:

```bash
npm run evidence:verify -- --path .folderforge/audit/audit.v2.jsonl --json
npm run evidence:migrate -- --input .folderforge/audit/audit.jsonl
```

Migration records the legacy file digest and line provenance but never claims the
old log was historically untampered. See [ADR-0006](adr-0006-audit-durability.md)
for durability and [ADR-0007](adr-0007-evidence-store-v2.md) for integrity,
signatures, migration, and threat-model limits.

### Fleet Trusted Host: macOS/Linux operator-consent qualification (not released)

The per-instance Trusted Host flow is a **high-privilege, opt-in** capability.
An authenticated Mission Control Bearer request may create a short-lived,
instance-and-profile-bound **intent**, but neither a remote Dashboard request,
a URL query token, nor an MCP `provision_update` call may approve host shell
execution. The approval is performed only by an operator invoking
`folderforge operator trusted-host approve <request-id>` on the Linux or macOS host in
an interactive terminal. A TTY validates the interaction channel, **not**
physical presence, resistance to SSH forwarding, or isolation from malicious
processes with the same OS UID. The operator must verify the displayed
workspace, installation, instance, UID, auth mode and exact profile tuple.

The scope is bound to installation ID, service UID, canonical workspace,
instance ID, authentication mode, exact tuple, and a revocation generation.
Files are owner-only; the two-file Fleet profile update is a **journaled
transaction**, not an atomic multi-file rename. `PREPARED` recovery rolls
back both generated config and Fleet state; `COMMITTED` recovery validates
and rolls forward. Unknown PID, contested lock, malformed ownership/hash or
unrecoverable journal **blocks** further profile changes and child start.
On revocation, future elevated starts are denied immediately. A live child
cannot be called stopped until PID termination has been positively verified;
ambiguous revocation is shown as `REVOKED_EXECUTION_UNCERTAIN`.

**Running authority and workspace selection (UA-002/003):** A token/OAuth
HTTP listener is pinned to its configured canonical project. Switching the
active workspace does not retarget existing credentials or fresh connections
to that listener. Restore the bound workspace or use an independently
owner-authorized listener/configuration. The runtime fences changes to the
current workspace while a project-bound tool handler or resource read is in
flight (including async work). Concurrent same-root calls remain unlimited;
selecting a different workspace is an owner/local operation after the active
calls finish, not a way for a scoped remote caller to widen its grant. The
runtime uses the canonical execution path while pinned, retaining the lexical
path for display. This is in-process selection fencing, not an OS root fd,
whole-request grant/lease proof, or containment of subprocess descendants.

A running or termination-unverified Trusted Host Fleet (local or tunnel)
must be stopped and observed quiescent before changing its desired tool,
policy, terminal or authentication authority or rotating static credentials.
`FLEET_CHILD_TERMINATION_UNVERIFIED` means stop/verify first; do not keep
retrying starts or edit persisted state to clear the fence. The normal stop
path records STOPPING before signaling, preserves uncertain identities and
restores its cached stop fence if durable settlement fails. Observed recorded
supervisor absence alone does not prove process-tree or exposure teardown.
Credential rotation in the stopped state does not attest an applied running
configuration: reconnect under a newly started, reauthorized executor and
verify the actual runtime. The legacy direct sandbox profile behavior is not
an OS-isolation claim.

**Managed static Trusted Host launch (UA-002/003):** Normal Fleet token/API-key
Trusted Host launches require a current persisted owner grant (including legacy
opt-in configurations), direct Node child with private IPC, and byte-exact
generated configuration. Before runtime setup, the child proves the actual PID
and config snapshot digest to the parent; after setup it reports the loaded
canonical root, policy/preset/authorization profile and full credential digest.
The parent verifies the launch lease, session, persisted grant generation and
workspace fingerprint; `runtimeVerified` denotes this startup tuple, not health,
an immutable discovery inventory, descendant confinement or an external client
result. Managed config is parsed from that verified snapshot without inherited
credential/audit overrides; arbitrary edits to generated YAML fail closed. The
child does not recover, mutate or shut down the controller's Fleet inventory.
Use the owner-managed configuration path, obtain a fresh valid grant, and
perform verified stop before rotation/restart. No automatic live-host upgrade.

For managed HTTP, only verified static credentials and server-generated MCP
session identity enter the private broker. Current grant/lease/session/profile
and config identity are checked at request and dispatch boundaries, task
continuations and resource delivery. Revocation/reapproval cannot adopt old
task/session authority; stale results are suppressed and a mutation already
started may have an uncertain outcome. No request count or tool inventory cap
is introduced. OAuth/tunnel/standalone paths retain their separate semantics;
queued SSE, persistent workflows and non-cooperative descendants are not
covered by this bounded contract.

On Linux x64/arm64, managed `file_read` and `file_read_many` follow each requested
lexical path from a verified procfs root descriptor through held, same-device
directory identities. Symlink components are rejected. Both the initial leaf
descriptor and the data descriptor must identify a regular file on the root's
device with exactly one hard link before data I/O. The reader checks the held
data descriptor again after reading, before closing it. A process with directory
write access can change the link count between or after these checks. The root and
held intermediate directories are rechecked around the read and after awaited
authority checks. A denied descriptor read never falls back to a pathname
reader. Host-level isolation from same-UID processes and owner-host qualification
remain outstanding.

**Managed text mutations (UA-002).** On Linux x64/arm64, `file_write`,
`file_edit_block` and `file_patch` require a regular file on the workspace root's
device with one hard link. The handlers check the held inode before reading the
original text for an edit or diff, before truncating or writing, and before
returning the result. For exclusive creation, they check the new inode before
writing the payload and again before returning. If a check fails after a
directory or file may have been created or a file modified, the handlers return
`outcome_uncertain` and withhold the diff. Clients must avoid automatic retry or
rollback by pathname. A process with directory write access can still add or
remove a hard link between checks.

**Managed regular-file delete (UA-002, merged in #273).**
On Linux x64/arm64, managed delete pins an ordinary same-device single-link
regular leaf and its existing lexical directory chain. Recheck live grant
and hard path policy before unlink and before reporting success; verify the
held inode has zero links and the original name is absent. Reject aliases
and unsupported entries rather than falling back to legacy pathname
semantics. Once unlink may have started, any subsequent failure reports
`outcome_uncertain`; do not automatically retry or attempt pathname rollback.
Unmanaged and other-platform behavior is unchanged. This narrows asynchronous
broker/ancestor races and detects inconsistent outcomes; **unlink is still a
namespace operation, not an atomic compare-and-delete by inode**. A competing
same-UID process can replace the final name after the last check, and the
wrong entry may be unlinked; the final checks do not prove which entry was removed. No OS
containment, mount policy, or general namespace race immunity is claimed.

**Managed move (UA-002).** On Linux x64/arm64, managed `file_move` checks
both paths and returns `WORKSPACE_ROOT_MOVE_UNSUPPORTED` with
`execution: not_started` before filesystem mutation, including `overwrite=true`.
Holding a directory descriptor does not freeze its entries. Linux
`RENAME_NOREPLACE` protects an occupied destination but takes the source by
name. This backend lacks a primitive that also binds the rename to the
verified source inode. A successful managed move requires that guarantee or
effective exclusion of competing namespace writers. C0 remains HOLD.

For synchronous legacy MCP mutations and same-session replay, a failed final
managed-authority check after possible execution emits only a fixed
`outcome_uncertain` receipt (no original data, diff, operation ID or broker
error). Initial checks and known-not-started denial remain fail closed;
read delivery, modern read-only adapter and task augmentation are unchanged.
This is not durable replay across sessions or a delivery guarantee on a lost
transport.

**Managed regular-file and recursive directory copy (UA-002):** On
supported Linux x64/arm64, managed `file_copy` pins source/destination identities
and parent chains beneath the held workspace root, retaining hard path policy
and live broker/grant authority. Regular files require single-link leaves;
new regular-file destinations use exclusive creation and existing regular-file
overwrite behavior remains unchanged. Managed directory copy uses a descriptor-
anchored preflight and copy traversal, rejects symlinks, special entries,
hard-linked files, cross-device entries, denied paths, and source/destination
overlap, and requires existing parents plus a new destination directory. It does
not merge or overwrite an existing directory even when `overwrite=true`. Files
are streamed; ordinary permission bits are finalized without propagating
setuid/setgid/sticky bits, ownership, ACLs, extended attributes, sparse allocation layout, or timestamps. No artificial
file-count or byte ceiling is introduced. If failure occurs after destination
mutation starts, the result is `outcome_uncertain`; there is no blind retry or
pathname rollback. Managed attachments on unsupported platforms fail closed
rather than falling through to pathname-based copy; unmanaged behavior remains
unchanged. Managed move remains unsupported. Real-host writer fencing and
operational C0 are not certified. A held descriptor does not provide atomic
namespace CAS against hostile same-UID writers; same-device bind mounts are
not excluded by the device check. This is not a general OS isolation boundary.

**Historical regular-file copy slice (#272):** On supported Linux x64/arm64,
#272 restricted managed `file_copy` to regular single-link source leaves and
regular single-link existing overwrite destinations beneath existing parent
chains. New leaves used exclusive creation; ordinary destination permission
bits were narrowed before transfer and finalized without special bits. ACL,
ownership, and already-open descriptor isolation were not certified. Managed
focused suite: 68 PASS / 2 platform skips (70 total, exit 0); exact PR and main
CI completed 8/8. Historical internal reviews were not formal GitHub APPROVED.
Broader mount/hardlink, last-check, same-UID, and OS-containment claims remained
excluded. See the #272 PR receipt for integration evidence.

**Directory-bound scope migration (UA-002):** New scoped grants bind the
canonical path and directory filesystem fingerprint (device, inode, birth time).
Recreating another directory at the old pathname cannot inherit a grant.
Normal edits within the directory do not change its grant. Missing or
unverifiable attachment fails closed. This check is point-in-time, not an
OS sandbox or a guarantee against concurrent directory swaps. Legacy path-only
records remain readable for revocation, but do not authorize the new scope;
cancel/expire old pending intents and obtain fresh owner consent. Before
upgrading a live host, schedule a maintenance window: the revocation monitor
may stop children/tunnels whose old grants no longer validate. Do not deploy
this migration without owner coordination. The explicit legacy startup
opt-in remains separate; normal managed static launches require the persisted grant and IPC contract above.

**Tool-surface scope migration (P0):** The former fixed `vibe-lite` tool cap
must not be preserved or replaced. Removing count-based trimming widens the
actual selected tool surface; prior Trusted Host grants/pending approvals for
that exact preset must not authorize the widened surface automatically.
Require a new signed owner approval bound to the current surface revision.
Retain old grants for audit/revocation. Arrange an owner-approved maintenance
window before upgrading; affected old authority must fail closed, not bypass
the grant check. Other applicable security/profile controls remain intact.

#### Same-directory reattachment (UA-002 / #258 merged source)

A separate owner-authorized control operation preserves the Fleet ID when the
same directory is renamed. `POST /fleet/:id/reattach` accepts exactly the JSON
fields `previousRequestId` (the prior owner grant's request ID) and `projectPath`
(the new canonical absolute path). It requires an explicitly authenticated
loopback Control Dashboard (verified header Bearer credential, same-origin
mutation, authenticated bind/peer). This is delegated owner credential
authority, not proof of physical presence; neither unauthenticated local
tabs, query credentials, remote/SSH-only sessions nor agent MCP calls can use
it. Keep the owner credential private. The success response includes the
stopped Fleet's public metadata, a fresh static credential returned once and
a new `grantId`; the response is not cacheable. Protect the credential and
never copy it into logs, screenshots, audit evidence or PRs.

The old canonical path must be absent, the target must be the same directory
object (matching the prior directory fingerprint), and the original current
grant must match installation, service UID, Fleet ID, workspace, auth mode,
and profile. Reject aliases, replacement directories, overlapping owner
authority storage, duplicate attachments, stale inventory, unmanaged config,
and unverifiable process state. Only fully stopped Trusted Host Fleets with
static token/API-key auth are supported; any historical managed tunnel or
recorded Cloudflare exposure for the port is rejected, not automatically torn
down. Reattachment never starts a child or opens a tunnel. A prior grant is
evidence of directory identity, **not** authority at the new path.

Before revoking, persist a Fleet fence requiring real owner consent even
if legacy startup opt-in was enabled. Revocation uses a durable exclusive
per-identity lock and compares the exact old grant generation; a competing
newer generation is not adopted as approval. Issue a fresh owner grant bound
to the new path and exact advanced generation, then use the existing Fleet
JSON/YAML journal to publish the path and rotated credential. The grant store
uses file fsync, atomic publication and POSIX parent directory fsync. The
old grant and prior static credential are not valid authority at the new
attachment. The Fleet remains stopped, so an old live session cannot be
carried into a newly started child.

`PREPARED` recovery restores the prior path/credential configuration, but
**never** reactivates the revoked owner grant or removes the durable consent
fence. If the transaction fails before completion, the owner must inspect
recovery state, restore the same directory to the old canonical path when
appropriate, obtain a fresh owner grant and rotate the credential before
starting. A `COMMITTED` recovery retains the new attachment; if the one-time
credential response was lost, inspect the recovered state and perform owner
credential rotation rather than replaying reattachment. Never remove or
steal an abandoned revocation lock based on timeout or an unverified PID.
The lock deliberately denies authority until qualified owner-led investigation
and repair; no automated stale-lock recovery is claimed.

The directory fingerprint is checked at specific points, not through a
continuously held root fd. Concurrent adversarial path swaps, noncooperating
same-UID writers, independently created exposure and power-loss behavior on a
real host remain separate risks. Fixture transactions and source review are
not production attestation, full UA-002/003 completion, or C0/C1/C2 promotion.

**Linux requires independent host qualification:** Linux now has the same
per-instance consent path, using a root-owned sticky `/var/tmp` parent and
owner-private `/var/tmp/folderforge-operator-consent-<UID>` state outside
agent workspaces. A missing/unsafe parent or overlapping workspace fails
closed. Loss of operator state invalidates grants; the machine's tmpfiles
policy and `PrivateTmp` namespace must be considered. Windows remains unsupported. An existing **explicit**
operator-controlled parent startup opt-in is a separate legacy compatibility
path, not something the Dashboard can enable remotely. The per-instance
feature must not merge into a release before real macOS **and/or Linux**
owner/operator acceptance on each advertised target and the relevant
APFS/Linux crash-recovery durability evidence exist. CI filesystem primitive checks and synthetic TTY fixtures
are not sufficient. If they cannot be obtained, record `NOT_RUN`; do not
replace the gate with a simulation or weaken the approved spec.

#### Fleet directory-fsync platform boundary

The profile journal uses file `fsync` and directory `fsync` on
macOS/Linux to make the metadata ordering explicit. Windows rejects
directory `fsync` through Node with `EPERM`; on `win32` the code
retains file `fsync` and exclusive writer locks but omits unsupported
**directory-only** `fsync` calls. This is a compatibility guard for
the default sandbox-required Fleet management commands, **not** a
durability or Trusted Host qualification for Windows. Trusted Host
interactive on-host grants remain unsupported on Windows. The macOS
APFS crash/power-loss evidence gate remains NOT_RUN and is unaffected
by the Windows compatibility path.
