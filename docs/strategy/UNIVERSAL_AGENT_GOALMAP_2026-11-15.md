# FolderForge — Universal Agent Work Environment GOAL MAP

**Decision:** owner-approved product direction 2026-11-15; revised 2026-12-03 after owner vision audit. **Source baseline:** main@f53bf5bceaf571ec79a62a867f3c1906c3ea3580 (P0 source/main acceptance, [PR #259 final receipt](https://github.com/roronoazoroshao/FolderForge/pull/259)). **Status:** product design target, not implementation certification, release approval or permission to mutate a live host. Prior revisions and evidence remain in Git.

> **North Star:** The Universal Body for Any AI Agent — Free, Unlimited, Full Access.
>
> **Any brain · Any supported tool · Any owner-authorized workflow · Observe → Act → Verify → Improve.**

## 1. WHY / WHO / WHAT

The AI agent is the brain; FolderForge provides the eyes, hands, senses, tools and working environment. The primary user already has an AI, often a chat-web client, and wants that client to do real work on a machine the owner controls. FolderForge is agent-neutral, local-first execution and capability infrastructure, not another AI model, chatbot or compulsory autonomous agent framework.

- **Eyes:** real browser/desktop screenshots, DOM/accessibility tree, rendered previews, scene and application state; deliver actual image content or a client-consumable authenticated artifact, not only a path on the host.
- **Hands:** file/Git/shell/process, toolchain install/build/run, mouse/keyboard/window interaction, browser and native application APIs, editable creation and export.
- **Senses:** logs, console, network/API results, process health, debugger/test results and resource state.
- **Environment:** workspace, installed apps, language/toolchains, browser/headless or desktop display, GPU when available, native adapters and artifact storage. Discover what actually works; missing tools are unavailable with actionable setup guidance.
- **Feedback:** actual results, test assertions, visual evidence and iteration; the external brain decides the next action, not a mandatory FolderForge reasoning layer.

Primary personas: developer, solo maker, digital artist and game developer using ChatGPT/Claude or another compatible client. Additional isolated principals and teams are supported progressively, not a prerequisite for one owner using their own workstation.

## 2. Free, Unlimited & Full Access contract

- FolderForge is Apache-2.0 and self-hosted: no FolderForge paywall, premium tier, feature gate based on usage, artificial usage budget, count quota, or total inventory cap in **any** runtime profile. Owner-authorized tools must not stop working after a number of calls, requests, sessions, executions or tasks; workspaces, projects, Fleet/agent instances, tools and inventory entries are not subject to an artificial cardinality ceiling. P0 removes the mechanism and management surfaces entirely, not by setting higher values or adding bypasses. This is a permanent architectural requirement; P0 source/main acceptance is verified by [PR #259 final receipt](https://github.com/roronoazoroshao/FolderForge/pull/259). UA-019 real-client conformance and live owner-host rollout remain separate.
- Signed authenticated owner creates a Fleet and grants access to the selected workspace; use the existing one-click trusted-host Danger flow by default for this explicitly authorized owner scenario. No separate routine enable-AI or per-tool approval loop for ordinary already-authorized actions. A caller cannot self-grant, change scope or impersonate the owner.
- Full Access means all installed, supported and granted capabilities, subject to actual OS permissions, provider terms, tool protocol, hard security boundaries, audit, cancellation and revocation. Typed API targets remain grant-checked; direct arbitrary subprocesses can reach resources accessible to their service UID. A cwd/path policy is not a subprocess sandbox; the owner knowingly trusts that UID, and hard filesystem/process/network isolation requires a verified capsule. It does not mean unconditional root, access to other principals' secrets, unsafe public exposure or removing containment. No silent narrowing of features: surface reasons for denied/unavailable/degraded tools.
- Resource safety (actual CPU/RAM/disk/ports, finite transport payload, process cancellation, bounded in-flight queues and enforceable resource ceilings) is distinct from arbitrary usage or inventory counts. Preserve protocol, resource and integrity protections with truthful overload/failure reasons; use pagination or streaming to discover every authorized inventory entry. No hidden commercial throttling, renamed quota or resource-count gate.
- Models, chat-provider connectivity, licensed applications, third-party APIs, servers, storage and GPU may have their own eligibility, costs or limits. No promise to override them. Prefer free/local tools: Playwright, Blender, Godot, Krita, Inkscape, GIMP; commercial adapters optional.

## 3. Outcome map — from goal to proof

| Goal | Capability | Verification gate | Roadmap |
| --- | --- | --- | --- |
| G1 Agent-neutral Connect | Real chat-web/compatible MCP client, one-click Fleet, truthful discovery/setup and first action | Authentic client initialize + tool call + result, CONFIGURED ≠ CONNECTED; no fake handshake | M1 |
| G2 Independent work | Scoped identity and grants; optional verified OS capsule, concurrent slots | Two authenticated principals/roots negative suite, revoke A while B continues; later ten-slot proof | M1/M6 |
| G3 Eyes/Observation | Browser/desktop screenshots, DOM, logs, network, visual renders and game state | Same-run images actually viewable by AI/client + correlated structured evidence | M2/M3/M4/M5 |
| G4 Hands/Action | Shell/files/Git/build, browser, native apps, UI mouse/keyboard | Real state change within granted workspace, audit and cancellation | M1–M5 |
| G5 Verify/Repair | Unit/integration/API/E2E, visual diff, trace, proof pack and repair loop | Web build/run → real browser flow → seeded bug → fix → rerun; no fake PASS | M2 |
| G6 Creative production | Blender 3D first; editable geometry/material/UV/animation/render/export; 2D art and optional Figma | .blend re-open, inspect/edit named object/material, image preview, revision and GLB export; layered/vector 2D source and export | M4 |
| G7 Controlled extension | Godot game runtime, asset handoff, plugin SDK/child MCP and native adapters | Blender→Godot import, real playtest, screenshot and build/export; capability manifest and truthful unavailable | M5/M6 |
| G8 Product leverage | Low-friction free Full Access, interoperable environment and comparable proof | Measured real user workflows, no FolderForge artificial quotas, published limitations and costs | M1/M6 |

## 4. Architecture principles

1. Resolve immutable identity from trusted authenticated transport and persisted grant, not prompt-supplied path/identity, and enforce ToolRegistry policy/audit through native and child adapters.
2. Two explicit execution contracts: trusted-host direct Full Access (owner-approved service UID, **not OS isolation**) and verified isolated capsule for independent/untrusted principals (full capabilities within boundary). Elevated host operations require separately authorized broker; no auto-root. Verify each actual mode accurately.
3. Keep the current modular monolith, Fleet, MCP transports, ToolRegistry, process manager, policy/audit, Playwright, Godot addon, child MCP, proof packs and Mission Control. Add thin integrations only for verified gaps; no rewrite or separate control plane.
4. Native API first (DOM/Playwright, bpy/headless Blender, Godot editor/runtime), authenticated desktop/window interaction as fallback or for visual GUI workflows. No fake native editing, no assumption of GUI on headless VPS.
5. Observe → Act → Verify → Improve: actual artifacts and assertions, cancellability, finite individual requests, honest failure/unknown and no silent costs. External AI drives reasoning; preserve verification even if a provider cannot return an image inline.
6. Keep one authorized trusted-host workflow usable early without pretending it proves OS isolation. Independent-agent/security, recovery and production assurance proceed in parallel as appropriate; never waive risk gates relevant to the delivered slice.
7. Preserve source/release compatibility and the owner CORE RULES: task branch → review/CI → merge → verified main-only cleanup, never erase unmerged or recovery work.

## 5. Success measures (targets, NOT observations)

| Target | Evidence |
| --- | --- |
| First verified action p50 ≤3 minutes on supported prepared host | Actual chat-web client, timing and setup recorded; fresh host dependencies accounted for |
| Web golden workflow | Build, run, click/type, responsive screenshot accessible to client, API/DOM assertions, seeded bug repair and E2E rerun |
| Creative golden workflow | Real Blender .blend + inspected mesh/material, render, visible feedback revision, re-open/export .glb; then import and playtest in Godot |
| 2D creative output | Native layered/vector source plus rendered/exported asset and editable revision; distinguish procedural vs external generation |
| Desktop operation | Real authorized local/headless display, window selection, input and after-action screenshot; wrong-window/unauthorized access denied |
| Free, Unlimited, Full Access | P0 regression proof of removal of artificial calls/requests/session/project/tool/inventory quotas and quota management; UA-019 separately demonstrates actual external-agent use across installed and granted groups without premium gating; denied scopes and resource constraints still work |
| Independent slots | 2 then 10 authenticated principals, OS-isolated writable roots/process/net/secrets, fairness/capacity evidence |
| Production readiness | Exact source/artifact/process, backup restore, canary/rollback and owner authorization; C0 operational risks tracked independently |

## 6. Non-goals and historical reconciliation

Not an LLM/chat app, proprietary art/game editor, GPU provider, VM/hypervisor, tool-count race, blanket host/root privilege escalator, or a guarantee that every model/platform can access any app. No fake image or screenshot success, no unsupported claims about creative quality, accessibility certification or competitive superiority.

This direction broadens the earlier [trusted workspace North Star](FOLDERFORGE_NORTH_STAR_2027_2030.md). Retain all earlier FF/UA identifiers and historical proof; supersede active priorities, not old implementation facts. The first real Web and Blender→Godot journeys are the product priority; multi-agent scale, optional Figma, benchmark and production assurance do not replace them.

**Authority:** [Roadmap](UNIVERSAL_AGENT_ROADMAP_2026-11-15.md) · [Spec](../superpowers/specs/2026-11-15-universal-agent-work-environment-design.md) · [Plan](../superpowers/plans/2026-11-15-universal-agent-work-environment-implementation.md) · [Task ledger](../../tasks/universal-agent-todo.md) · [Current context](../continuation/CURRENT_CONTEXT.md).
