# FolderForge — Universal Agent Roadmap

**Direction:** owner-approved 2026-11-15; revised 2026-12-03. **Status:** implementation targets, not shipped capabilities. Existing UA/FF and C0–C8 gate identifiers remain stable even where phase priorities change. Dates are not commitments. [Goal Map](UNIVERSAL_AGENT_GOALMAP_2026-11-15.md) · [Spec](../superpowers/specs/2026-11-15-universal-agent-work-environment-design.md) · [Plan](../superpowers/plans/2026-11-15-universal-agent-work-environment-implementation.md) · [Ledger](../../tasks/universal-agent-todo.md).

**Execution checkpoint, 2026-12-11 Asia/Ho_Chi_Minh:** [#319 baseline and continuation](../continuation/CURRENT_CONTEXT.md) supersede the stale #283 draft instructions. Apply the approved [seven-check CI policy](../ci-policy.md); the #319 main run remains failed with macOS Node 24 cancelled. This reconciliation does not mark any additional UA task or operational gate DONE. Next product priority remains real-client UA-006/#297 and UA-019, with managed Godot #296 separate. Safe per-isolation cleanup and operational #118/#202 risks remain recorded, not silently cleared.

## 1. Dependency order, not an indiscriminate feature list

The external AI is the brain. FolderForge is a free, unlimited, full-capability body: eyes, hands, senses, execution environment and evidence. The order is based on usable vertical slices, not module count.

```text
Verify actual main + relevant risk controls
  → P0 remove artificial quotas and inventory ceilings [source/main DONE #259]
  → M1 universal runtime (identity, grants, real chat connection, full/free)
       ├─ M2 software engineering (live browser, E2E, repair)  [golden A]
       ├─ M3 desktop/computer use (native API first, GUI fallback)
       └─ M4 creative (Blender editable 3D, rendering/revision; 2D pipeline)
            → M5 game (Blender slice → Godot real playtest/build) [golden B]
M1 → independent OS capsule + two-principal proof → M6 multi-agent/extension
M1–M6 + applicable operational gates → full release/canary (M7)
```

Once UA-002/003 and the actual mode's security prerequisites are met, native headless creative and Web tasks can progress independently; desktop GUI and ten-agent OS proof are not dependencies of a single owner's authorized trusted-host use. If C0 concerns apply to the operation, block that operation; unrelated source/fixture work may progress under CORE RULES. Never promote C0/C1/C2 or production claims while prerequisites are missing.

## 2. Delivery roadmap

| Phase | Delivery | Existing code to reuse | Exit evidence / tasks |
| --- | --- | --- | --- |
| M0 Evidence | Reconcile main/CI and operational risk; preserve recovery | Existing CI, docs, fixtures | UA-001 baseline source merged #205; C0 operational HOLD, see risk register |
| P0 Remove artificial limits | No artificial count quotas, quota settings, inventory caps, usage tiers or equivalent mechanisms; safe migration | Existing registry, config, UI, admission and inventory | SOURCE_TESTED + MERGED_MAIN #259: exact PR/main CI and cleanup verified; no live upgrade claim |
| M1 Universal Runtime | One-click signed Fleet, discover installed tools/requirements, connect real chat-web, free Full Access | Fleet #252–254, MCP transports, onboarding, ToolRegistry, shell/process, policy | UA-002/003/006/019; real client receipt, effective scopes, no artificial granted-call quotas |
| M2 Software Engineering | Source→build→run→unit/integration/API/browser→visual test→repair | Build/terminal/process tools, Playwright, artifacts, proof packs | UA-007–010; Golden A with actual client image + functional E2E assertions and seeded failure repaired |
| M3 Computer Use | Native app control, optional local/headless display, screenshot, authenticated window/input | Child MCP/plugin SDK, process/artifact pipeline | UA-020; real window/app selection, click/type and subsequent image, deny wrong display/window |
| M4 Creative Studio | Blender first, later 2D/vector and optional Figma/other adapters | Native CLI/Python/child MCP, artifact/proof tools | UA-011/012/022; .blend persisted/re-opened, render seen by client, feedback revision, GLB; 2D editable + export |
| M5 Game Development | Import asset, live Godot game, playtest, debug, export | Shipped Godot addon/adapter, process, proof, Blender workflow | UA-021; Golden B with imported geometry/material, real game input/screenshot/assertions and build artifact |
| M6 Universal Extension | Isolated two→ten verified agents, owner UI, native plugin handoff, benchmark | Capsule/sandbox, Mission Control, child MCP, workflow, proof | UA-004/005/013–017; C1/C2/C6/C7 genuine conformance, optional advanced broker separate |
| M7 Release & Hardening | Supported OS matrix, recovery/canary/rollback/attestation | Existing CI/release and recovery tooling | UA-018; C8 operator approved verification, C3–C7 complete for full product claim, #118 if relevant; scoped releases label supported subset |

**Current priority:** recheck actual main and preserve the P0 invariant (source/main DONE in [PR #259 final receipt](https://github.com/roronoazoroshao/FolderForge/pull/259)); continue UA-002 → UA-003 → UA-006 and UA-019. Then prove M2 Golden A using existing capabilities; Blender native discovery and creative slice can proceed once shared runtime works. Avoid adding a proprietary model loop, arbitrary feature restrictions or a large rewrite. Both Golden A and Golden B require actual external AI use, not only a simulated MCP fixture. A fixture can be SOURCE_TESTED/E2E_VERIFIED for itself but not LIVE_VERIFIED for a real chat client.

## 3. Product gates and exact evidence

| Gate | To PASS | Not sufficient |
| --- | --- | --- |
| C0 BASELINE | Exact CI, bounded test fixture, host risk record, applicable recovery/security evidence | Clean git status or docs-only merge |
| C1 IDENTITY | Authenticated per-call principal/grant/root binding, concurrency denial tests, UA-005 for independent claims | Workspace ID string/shared bearer |
| C2 EXECUTOR | For isolated mode, OS file/process/net/secret proof; owner direct host explicitly not isolated | cwd/worktree or Docker installed |
| C3 FIRST ACTION | Real supported chat-web handshake/action/result and accurate discovery, Full Access conformance (UA-019 for full claim) | Configured client or self-probe |
| C4 LIVE WEB | Build/start, API/unit/integration and browser E2E; client-accessible screenshot + DOM/log/network, actual failed→repaired rerun | Screenshot alone, unit tests only |
| C5 CREATIVE | Real Blender editable file, render, visual revision and export; separate 2D evidence; app availability honest | PNG-only or mocked adapter |
| C6 TEN-AGENT | Ten distinct verified principals, OS capsules, concurrency and revoke/capacity tests | Ten chat names or tabs with shared token |
| C7 EXTENSION/BETA | Desktop proof (UA-020), Godot golden (UA-021), explicit handoff and measured benchmark; individual capabilities may ship separately | Tool lists, unverified demo, claims of universal support |
| C8 PROD | Owner operational grant, source/artifact/process attestation, capacity, backup/restore, canary, rollback, relevant C0 recovery closure | Green CI or model approval |

## 4. Scope / decisions that constrain execution

- Free, Unlimited, Full Access: P0 removes artificial usage and inventory quotas across all profiles and layers, with no higher default, per-profile bypass or equivalent renamed mechanism. Discovery and management inventory must not prevent resource creation or use by count. Preserve authenticated revocable grants, applicable policy/hard denies, audit, actual resource protection, finite protocol/output bounds and system integrity; no auto-elevation or weakening isolation. UA-019 then proves real-client capability conformance, not a renewed exemption design.
- Owner-trusted host default is the existing signed one-click Danger Fleet, scoped to selected workspace and service UID (no OS isolation claim). Isolated mode for independent principals must meet C2. Elevated host broker is explicit Advanced. Support varied host setups, never infer installed software, root, GPU, display or client entitlement.
- Reuse native apps and adapters; choose free local Blender/Godot first, 2D source/exports next. Optional Figma/Adobe/other proprietary integrations do not gate those paths.
- Use direct app APIs where possible; use window/display-specific interaction when needed. Never expose arbitrary desktop, screenshots or credentials without owner grant.
- Record each task as PLANNED → IN_PROGRESS → SOURCE_TESTED → E2E_VERIFIED → MERGED_MAIN → LIVE_VERIFIED (only evidenced); BLOCKED is not DONE. No release or production state inferred from documentation.

## 5. Existing roadmap reconciliation

Retain UA-001…UA-018 identifiers and FF v2 historical tasks; add UA-019…UA-022 for Full Access, desktop, game and 2D. Do not bulk-close issues, erase old proof, or assume previously proposed #200/#203 source was merged. See [ledger](../../tasks/universal-agent-todo.md), [source status](../status/UNIVERSAL_AGENT_STATUS_2026-11-15.md) and [stable continuation](../continuation/CURRENT_CONTEXT.md). Operational #118/#202/#218 evidence stays distinct from source and product gates.
