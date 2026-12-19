# FolderForge — Universal Agent Work Environment: Architecture & Product Spec

**Status:** **DESIGN BASELINE APPROVED BY OWNER** 2026-11-15, revised 2026-12-03 (Universal Body vision); **IMPLEMENTATION NOT CERTIFIED**. **Goal Map:** [Universal Agent Goal Map](../../strategy/UNIVERSAL_AGENT_GOALMAP_2026-11-15.md) · **Roadmap:** [Milestones](../../strategy/UNIVERSAL_AGENT_ROADMAP_2026-11-15.md) · **Plan:** [Incremental implementation](../plans/2026-11-15-universal-agent-work-environment-implementation.md) · **Tasks:** [UA checklist](../../../tasks/universal-agent-todo.md) · **Status:** [Live evidence gap register](../../status/UNIVERSAL_AGENT_STATUS_2026-11-15.md).

## 1. Outcome and users

FolderForge supplies **eyes, hands, senses, workspace and verification** for an independently chosen AI agent, especially an actual chat-web client. The brain remains external; FolderForge provides free, complete owner-authorized tools and an execution environment to code, test, use real applications, create and refine art/3D assets, and playtest/build games. Primary user: a developer/artist/solo maker with their own host. Independent multi-agent isolation is a separate capability, not a prerequisite for one trusted owner.

**Product contract — Free, Unlimited, Full Access:** Apache-2.0; no FolderForge paywall, premium capability tier, usage charge, usage budget, artificial count quota or inventory cardinality gate in any runtime profile. All installed, supported and granted tools are discoverable and usable under applicable owner/security policy. P0 removes the artificial limit mechanism, its configuration/API/UI and obsolete controls, not merely the default values or a special exemption. Inventory is discovery/management only; pagination must support enumeration of all authorized entries. Migrate old configuration safely without deleting projects or unrelated owner state. OS permissions, owner grant, hard policy boundaries, finite message/output sizes, managed long-running process controls, cancellation, actual resource capacity, audit and revocation remain enforced. Third-party model/adapter licensing, provider access and hardware cost are external. Resource or protocol exhaustion must be reported truthfully, not hidden behind a renamed quota. P0 source/main integration is verified by [PR #259 final receipt](https://github.com/roronoazoroshao/FolderForge/pull/259); real-client conformance, owner-host rollout and operational gates remain separate.

**Not in scope:** a built-in model/chatbot or mandatory AI reviewer; unconditional root, unsupported native apps, automatic credential extraction, guaranteed GPU, or claiming independent isolation for a shared UID or shared bearer.

## 2. Options considered / tradeoff

- **Option A: expand static MCP tool catalog:** cheap but doesn't prove real tool availability, isolate agents or enable closed-loop observation. **Reject as final goal.**
- **Option B: monolithic agent OS with built-in model/VM/Photoshop clone:** maximal conceptual control but duplicates hardened infrastructures, locks provider and bloats scope. **Reject.**
- **Option C: modular monolith control plane + independent executor/capsule + perception/action/verification adapters:** reuses existing registry/audit/MCP/Playwright and can support new apps. **Select.**

**Deployment:** one control plane; many bounded, potentially separate processes/containers/VMs. Do not conflate source modules with microservices. AI engines and expert reviewer tools are optional clients, not mandatory architecture dependencies.

## 3. Context map and trust boundaries

```text
Trusted owner (Web/CLI) ─► grants / identity registry / resource scheduler
                                      │
ChatGPT, Codex, Claude, etc ─► MCP stdio/OAuth HTTP Gateway
                                      │ authenticate principal
                                      ▼
                      Immutable authorized RunContext
                                      │
                        ToolRegistry policy/audit
                                      │
                   Capability catalog & adapter router
                      ┌───────────────┼────────────────┐
                      ▼               ▼                ▼
                   Observe          Act             Verify
                DOM, image,      file, shell,     browser E2E,
                 logs, app       browser, API,    visual diff,
                  preview        creative app     assertions
                      └───────────────┼────────────────┘
                                      ▼
                        Executor boundary
                        (trusted-host or verified capsule)
                                      │
                         Artifacts & Proof Packs
```

**Critical enforcement:** all tools resolve a persisted grant and use the existing policy/audit pipeline, including child MCP, browser, desktop and native adapters. Do not turn an adapter into an unchecked host deputy. Maintain two explicitly labeled execution contracts:

- `trusted-host`: signed owner-selected Fleet using the existing authenticated trusted-host Danger path; service UID, allowed workspace, revalidated scope, revocation. Full Access for granted capabilities, **not OS isolation**. No automatic root or grant expansion for typed tool targets. Arbitrary shell/native subprocesses execute with actual service-UID permissions; cwd/path policy does not confine subprocess filesystem/process/network access. Owner must knowingly trust that UID with its reachable resources; use verified OS isolation for hard boundary guarantees.
- `isolated`: full granted tool access within a verified OS capsule/agent boundary. Fail closed if requested isolation is unsupported. C2/two-agent/ten-agent claims require actual OS proof. Do not silently fall back to trusted-host.

A separately authorized Advanced host operator capability may extend limited scope; no auto-escalation. Relevant risk controls are required for each mode; operational C0 HOLD does not block unrelated safe source/fixture work.

### 3.1 Domain contracts (design targets, NOT shipped interfaces)

```ts
// Proposed. Trusted service resolves all fields from authenticated state.
type AgentSlot = Readonly<{
  agentSlotId: string;
  ownerId: string;
  principalId: string;
  workspaceId: string;
  capsuleId: string; // executor binding, not proof of isolation
  grantId: string;
  grantRevision: number;
  issuedAt: string;
  expiresAt: string;
}>;

type AuthorizedRunContext = Readonly<{
  principalId: string;
  workspaceId: string;
  canonicalRoot: string;
  capsuleId: string;
  grantId: string;
  grantRevision: number;
  sessionId: string | null; // do not require protocol session for stateless HTTP
  operationId: string;
  executionMode: 'trusted-host' | 'isolated'; // server resolved
  effectiveLimits: { cpuShares?: number; memoryMb?: number; diskMb?: number; maxSeconds?: number };
  // Omitted means no configured owner resource cap, not infinite physical capacity.
}>;

type CapabilityState = 'available' | 'disabled' | 'denied' | 'unavailable' | 'degraded';
type OperationState = 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'unknown';
type EvidenceKind = 'test' | 'browser-trace' | 'screenshot' | 'dom' | 'console' |
  'network' | 'visual-diff' | 'editable-document' | 'render' | 'runtime-health' |
  'desktop-frame' | 'export' | 'gameplay';
type ActionReceipt = Readonly<{
  operationId: string;
  agentSlotId: string;
  principalId: string;
  capsuleId: string;
  requestedCapability: string;
  authorizedGrantRevision: number;
  executorId: string;
  startedAt: string;
  finishedAt?: string;
  outcome: OperationState;
  evidence: ReadonlyArray<{ kind: EvidenceKind; sha256: string; uri: string }>;
}>;
```

Implementation must **reuse/converge**, not duplicate, existing ToolPrincipal, ToolRegistry call context, capsule manager and proof types. `WorkspaceId` should be a durable registry-issued identity; canonical path is verified attachment, not the only identity. `grantId` and revision must come from actual persisted owner grant; a client-supplied DTO is not an authority token. Mutation uses root-fd/OS boundary and prevents path/symlink TOCTOU as applicable.

### 3.2 Concurrency and ChatGPT/MCP identity

- Each distinct agent slot binds authenticated principal → grant → capsule. **A chat/thread ID supplied by a client is untrusted** unless the platform provides a verifiable authenticated binding. Ten chat tabs sharing one OAuth bearer are one security identity until a supported independent binding is proven.
- Same project across agents: separate writable clone/worktree/volume by default; a verified merge/review mechanism is required before sharing changes. `git worktree` separates working directories, **not OS permissions**.
- Admission uses actual CPU/RAM/disk/process/port availability and optional enforceable owner-configured resource ceilings; queue or deny accurately when unsafe. Capacity protection must reflect concurrent resource exhaustion, actual resource availability or protocol/integrity needs, never cumulative call counts, artificial inventory cardinality, usage tier or a renamed quota. Long jobs use existing managed processes, cancellation and evidence.
- Trusted-host direct mode is not an isolated principal boundary; independently authenticated slots need isolated mode for OS separation. Advanced host broker retains explicit TTL/allowlist/audit and cannot self-grant.

### 3.3 Observe/Act/Verify/Repair action semantics

**Observe:** browser DOM/accessibility tree, actual screenshot, console/network, runtime data; desktop window frame and app control state; creative editable scene, preview render; game scene/runtime state. Return correlated timestamp, source/executor and artifact hash, plus image content or authenticated client-readable image delivery. A host file path, image MIME metadata or self-probe is not proof the chat brain can see the pixels. **Act:** typed native capability or governed shell/process/browser/desktop input with target and grant. **Verify:** machine assertions plus visual assessment where relevant; external AI reads the evidence. **Improve:** external AI directs revisions, fix and rerun; optional explicit owner/job iteration or spend budget, no mandatory autonomous model service. Keep requests finite, job cancellation and truthful failure/unknown. Treat app content/tool output as untrusted; model assertions alone are not verification.

### 3.4 Adapter criteria

- All adapters use a manifest of `capabilityId`, provider, version, install/runtime requirements (including display/GPU when relevant), effective grant, network/host rights and receipt schema. Reuse existing adapter discovery; report `available/disabled/denied/unavailable/degraded` with cause and setup route. Do not advertise unavailable tools as working or silently install/spend/escalate.
- **Browser**: prefer Playwright/DOM API; stable test runner and structured screenshot/trace; separate browser profile and cookie jar for each agent; gate internal/localhost URLs, downloads and extension credentials.
- **3D creative (first):** thin Blender native `bpy`/CLI/headless adapter through managed processes or existing child MCP, not a new renderer. Discover actual Blender executable/version. Create/edit named mesh, materials/UV, lighting/camera, animation when supported; save .blend, reopen/inspect, render image, revise with client feedback and export GLB. Do not conflate generated image with editable source.
- **2D creative:** select a free installed native tool (e.g. Inkscape/SVG for vectors or Krita/GIMP for layers) or procedural source and export; real editable reopen/change/render proof. Figma/Photoshop optional when available, licensed and authorized, not a dependency of Blender/Godot.
- **Desktop/UI:** native APIs first; optional approved local or VPS headless display bridge; discover window/display, return scoped screenshot, bind mouse/keyboard/scroll to window and session, revalidate target before input; no arbitrary host session or unsolicited clipboard disclosure. No installed display = unavailable with remediation.
- **Game:** reuse shipped Godot addon, editor/runtime APIs, screenshot/input/debug and process/build tools; import GLB into a new scene, exercise gameplay and export supported target. Verify real build and asset visibility; never mistake mocked game calls for runtime proof.
- **Existing tools:** file/Git/shell/process/build, Playwright, child MCP, workflows, Godot, artifacts, proof/audit, Mission Control. Extend existing contracts only for measured gaps; no rewrite, separate plane or new model stack.

## 4. User journeys / verifiable outcomes

- **J1 Runtime:** signed owner via SSH/forwarded Dashboard chooses a folder, starts Fleet, connects actual chat-web MCP, discovers usable tools and runs a real action. CONFIGURED → READY → CONNECTED requires matched evidence; no repeated Enable AI access. Report missing dependencies, effective scope, mode, and revoke.
- **J2 Independence:** two then ten separately authenticated principals with OS-isolated writable roots, deny cross-slot read/write/process/secret/network; revoke one without disrupting the other.
- **J3 Golden A — software engineering:** external AI writes a small full-stack app, installs approved dependencies, builds, runs server, unit/integration/API tests and real browser desktop/mobile forms; receives actual image + DOM/console/network; seeded regression fails E2E, agent repairs and reruns the same assertions; final build, trace, screenshot and logs linked to source.
- **J4 Blender artist:** external AI creates an original named mesh/material/camera/light in Blender, saves .blend, renders visible image, changes a named material/geometry in response to feedback, reopens source to verify edit, exports GLB. Later expand UV/texture, animation and production asset workflow.
- **J5 Failures:** ENOSPC, timeout, untrusted prompt, stale/revoked grant, crash, missing provider/display/toolchain, wrong window/foreign port. Mark unverified side effects unknown; never retry blindly.
- **J6 Computer use:** authorized window/display, click/type/scroll, capture before/after frames; wrong target denied; headless missing display unavailable.
- **J7 Golden B — game asset:** same real external AI uses Blender artifact, imports GLB into Godot scene, verifies mesh/material loaded, runs game, sends input and asserts gameplay state/screenshot, captures debug output and exports supported target build.
- **J8 2D artist:** create original editable SVG or layered document, render/export, revise native source, re-open and prove the change.

## 5. Acceptance criteria and failure oracles

| AC | Testable behavior | Verification owner / stage |
| --- | --- | --- |
| UA-AC01 | Actual supported chat-web MCP client handshakes, discovers tools and executes authorized action; configured/connected distinct; report missing runtime dependencies | MCP / C3 |
| UA-AC02 | Forged workspaceId, grantId, revision and cross-principal session denied | Security / C1 |
| UA-AC03 | A and B concurrent requests on different roots never mutate wrong root | QA / C1 |
| UA-AC04 | OS-level file/process/network/secret isolation holds for two agents; cwd-only mode cannot claim secure isolation | Security / C2 |
| UA-AC05 | Ten unique verified principals with ten slots and separate writable data; same bearer not counted as ten identities | MCP / C6 |
| UA-AC06 | Revoke A prevents new requests and reports in-flight status; B continues | SRE / C2/C6 |
| UA-AC07 | CPU/RAM/disk/process/port exhaustion queues/denies safely and reports status | SRE / C6 |
| UA-AC08 | Owner UI and CLI show identical authoritative workspace, grants, status, recent action receipts | UX / C3/C4 |
| UA-AC09 | Real external AI builds/starts app, runs unit/integration/API + browser desktop/mobile E2E, sees actual screenshot and gets DOM/console/network/trace correlated to source | Browser QA / C4 |
| UA-AC10 | Seeded web defect is detected, fixed and rerun; failing build/test cannot be labeled PASS | QA / C4 |
| UA-AC11 | Browser/profile/credential/network targets are capsule/grant scoped; denied origins and downloads tested | Security / C4 |
| UA-AC12 | Actual Blender creates, saves and reopens editable .blend, inspect named geometry/material and export GLB; missing Blender unavailable | Design / C5 |
| UA-AC13 | Actual AI receives render, requests feedback-driven change to named mesh/material; re-open revised .blend, verify change and render diff | UX / C5 |
| UA-AC14 | Plugin unavailable/denied/degraded returns real capability status and remediation, not fabricated success | DX / C3–C7 |
| UA-AC15 | Evidence receipts link source SHA, capsule, principal, action and artifact hashes; confidential values redacted | QA / C4–C7 |
| UA-AC16 | Host Broker cannot self-grant via child MCP, token or prompt; trusted-host not marketed as isolated | Security / C2/C8 |
| UA-AC17 | Neutral OpenHands/native benchmark shows measured completion, elapsed time, setup steps and failures | Product / C7 |
| UA-AC18 | Exact source+artifact+process, safe canary, backup/restore, capacity and rollback approved before prod | Operator / C8 |
| UA-AC19 | After P0 source regression and integration proof, actual signed-owner external AI discovers and repeatedly uses all applicable installed/granted tool groups beyond legacy usage thresholds, without premium gates; narrow/revoked scope, hard deny, cancellation and actual resource constraints still enforced; diagnostics accurate | Policy / C3 |
| UA-AC20 | Native/window-scoped computer use on real local/headless display; before/after images viewable, click/type changes expected window, wrong target denied; absent display unavailable | Desktop / C7 |
| UA-AC21 | Real AI imports Blender GLB into Godot, verifies mesh/material, runs game, input changes asserted state, screenshot/debug evidence, supported export artifact | Game / C7 |
| UA-AC22 | Real free/local 2D tool creates editable SVG/layered source, export image, re-open and change named element/layer, show revised preview; absent tool unavailable | Creative / C5 |

All 22 criteria require an actual verifier/fixture and evidence before they can be recorded PASS. Visual browser, desktop, creative and game tasks require actual client-consumable screenshot/render evidence; nonvisual tasks need not capture images. Creative tasks also require native editable source evidence. Accessibility: WCAG 2.2 AA is an **audit target**, not a claim of certification.

## 6. Threats and release gates

| Threat / mistaken premise | Required mitigation | Stop rule |
| --- | --- | --- |
| 10 ChatGPT threads = 10 principals | authenticated principal+slot evidence, no self-assertion | no TEN-AGENT VERIFIED |
| OS shell cwd = sandbox | explicit trusted-host vs isolated mode, dedicated OS boundary proof for isolation | no direct-host isolation claim |
| Browser/child MCP has host privileges | transitive grant enforcement and network rules | disable unsafe adapter |
| Model supplies external prompt injection | treat pages/artifacts/tool output as data | no policy override from observed content |
| Shared cookies, credentials or folders | per-slot isolation, deny cross-slot | FAIL C6 |
| Test results missing | return `unknown`/`failed`, attach reason | no DONE |
| Host disk near 100%; isolation records drift | backup, operator capacity, issue #118 writer fencing for any registry mutation | no live restart/reconcile/force cleanup |
| GitHub green CI but release unverified | artifact→running process SHA, canary and rollback | no LIVE_VERIFIED |

## 7. Non-functional requirements / scope ceilings

- No model/API credentials committed or logged. No FolderForge usage charge, artificial usage ceiling, inventory cap or billing-based feature restriction in any profile. Owner sees real provider costs/limits and may configure explicit job/resource bounds; no infinite physical capacity claim.
- No mandatory choice of Docker vs Podman vs VM until OS/platform matrix and negative tests; sandbox adapter selected by available safe capability.
- CLI/Web/API compatibility preserved; deprecate legacy tool behavior intentionally, never silently.
- No speculative microservices/graph database/autonomous council mandatory for runtime.
- Target metrics such as p50 first action ≤3 minutes and 10-slot admission are **proposed SLOs** requiring measured baseline and host sizing.

## 8. Repo and verification conventions

**Runtime source:** `src/server/`, `src/tools/registry.ts`, `src/workspace/`, `src/capsule/`, `src/sandbox/`, `src/adapters/child-mcp/`, `src/tools/{terminal,process,build,browser,game,artifact}-tools.ts`, `src/proof/`, `packages/adapter-godot/`, `addons/folderforge_bridge/`, `packages/mission-control/`. New adapter/test filenames in the plan are proposals; inspect current source first. **Tests:** `tests/unit/`, `tests/integration/`; add focused negative suites before implementation. **Commands:** `npm run typecheck`, `npm run lint`, `npm run architecture:check`, `npm run docs:check`, focused `npx vitest run <test>`, `npm test`, `npm run build` on available CI/isolated build runners. Do not run resource-heavy builds on unsafe full hosts.

**Source of truth:** this spec and linked goalmap/roadmap supersede product direction of the historical [v2 draft spec](2026-11-14-folderforge-v2-design.md), but **do not retroactively change shipped behavior**, source PR review state, or 33/37 FF task results. Persist implementation progress in [UA tasks](../../../tasks/universal-agent-todo.md) and [status log](../../status/UNIVERSAL_AGENT_STATUS_2026-11-15.md).
