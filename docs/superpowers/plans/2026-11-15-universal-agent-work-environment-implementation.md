# Universal Agent Work Environment Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:subagent-driven-development` (if an actual independent worker tool exists) or `superpowers:executing-plans`. Execute task-by-task, TDD first. **Never fabricate subagents, model run receipts, tests or PR review.**

**Revision:** 2026-12-03. **Goal:** Deliver a free, unlimited, full-capability execution body for actual external AI/chat-web agents: coding/live QA, computer use, Blender creative and Godot gameplay, then independent multi-agent extension. Every claim requires real evidence.

**Architecture:** Keep FolderForge modular monolith control plane, MCP adapters, ToolRegistry, policy/audit, capsule/sandbox, Playwright and proof infrastructure. Bind verified principal+grant+workspace to the explicitly chosen trusted-host or verified isolated executor; route capability tools through existing policy and attach client-readable observation/outcome evidence. No new proprietary agent model loop or VM engine.

**Tech Stack:** existing Node 22+, TypeScript, Vitest, MCP SDK, Mission Control React, Playwright child MCP, Docker/Podman when a verified runtime is available; existing Godot addon and adapter, native Blender bpy/CLI/headless first, optional local desktop/2D/native integrations behind owner grants. **Spec:** [Architecture and acceptance](../specs/2026-11-15-universal-agent-work-environment-design.md). **Goal Map:** [Product targets](../../strategy/UNIVERSAL_AGENT_GOALMAP_2026-11-15.md). **Roadmap:** [Milestones](../../strategy/UNIVERSAL_AGENT_ROADMAP_2026-11-15.md). **Task tracker:** [UA-001…UA-022](../../../tasks/universal-agent-todo.md).

## Global Constraints

- Planning baseline `main@f53bf5bceaf571ec79a62a867f3c1906c3ea3580 (#259)`; re-read exact main, CI/branch/worktree and safe host capacity each task; old proposals #200/#203 are not shipped by implication. New source/test filenames are proposals; inspect existing files and reuse before creating.
- One task = one reviewable vertical slice (typically ≤5 edited source/test files), one focused test cycle, one concrete done-or-blocked verdict, one handoff.
- Every mutation through ToolRegistry/policy/audit; identity/grant resolved from authenticated store, never prompt text or mutable `WorkspaceManager.current`.
- P0 invariant (source/main verified #259): no paywalls, billing or artificial usage and inventory count quotas in **all** profiles, their config/API/UI and equivalent gating mechanisms; preserve all security controls and actual physical/protocol/integrity protection. Use explicit trusted-host Danger Fleet direct service UID (not isolated) or verified isolation for separate/untrusted principals. Preserve existing hard denies, authentication, scope, audit, revocation, cancellation and resource/protocol safety. Typed targets are grant-checked; arbitrary direct subprocesses have actual service-UID reach (cwd is not isolation). Host elevation stays separately scoped/authorized.
- Never rewrite untouched subsystems, install unsolicited dependencies, bypass failing tests/branch protections, force-delete worktrees, or alter active isolation registry/recovery (#118). Relevant C0 blockers gate affected operations, not unrelated bounded source/fixture work; do not claim C0/C1/C2 passed without proof.
- `npm run typecheck`, `npm run lint`, `npm run architecture:check`, `npm run docs:check`, focused Vitest, full CI on exact SHA before merging production code. Heavy build on CI/isolated runner when host capacity is unsafe.
- Keep git `main` as **one canonical integrated branch**, not as an excuse to discard WIP. Short-lived feature branches allowed. Merge only with current HEAD review/CI/security gates; delete a merged remote branch only after proven ancestry and recovery safety. Archived detached worktrees are not equivalent to branches.
- No automatic deploy, registry cleanup, privileged host access, or credential spend without authorized operator action. Human owner approval remains necessary for host/release effects.

## Review Focus — hazards cross-cutting all tasks

1. **Shared-bearer masquerade:** 10 chat tabs on one OAuth token cannot be counted as 10 independent principals. Test UA-003/UA-014 with impersonation and missing per-slot credential.
2. **OS isolation bypass:** worktree/cwd/container configured, but shared host UID, mounted secrets or Docker socket still accessible. Test UA-004/UA-005 with sibling read/process/network/credentials.
3. **Browser transitive bypass:** arbitrary Chromium download/loopback/internal URL or cookies shared across slots. Test UA-007 with denied origins and cross-profile state.
4. **False visual PASS:** screenshot looks right but console/network/API/functional assertion failed. Test UA-009/UA-010 seeded regressions and `unknown` outcomes.
5. **Native design fake editability:** only PNG or a mocked Blender adapter while user expects editable geometry/material. UA-011/012 must re-open .blend, inspect named object, change and render; UA-022 must re-open 2D source.
6. **Artificial-limit regression or privilege creep:** a count ceiling, tier, hidden budget or bypass reappears, or a security boundary is mistaken for quota. P0 must remove mechanisms across profiles while preserving negative authorization and revocation behavior; UA-019 provides real-client conformance across applicable installed/granted groups.
7. **Blind external brain:** screenshot path, metadata-only flow, or simulated client counted as seeing actual pixels. UA-006/007/009/012/020/021 verify actual supported client image consumption and honest unavailable otherwise.
8. **Wrong desktop/process/asset:** window changed between observation and input, absent display/GPU, foreign port, corrupted GLB or mock playtest. UA-008/020/021 test these failures and real target ownership.

## Task DAG / stage gates

```text
UA-001 baseline recheck → P0 artificial-limit removal → UA-002 context+grants → UA-003 authenticated MCP binding
UA-003 → UA-006 real chat connection; UA-003 → UA-019 Full Access conformance
UA-006 (+ relevant mode proof) → UA-007 browser → UA-008 preview → UA-009 E2E → UA-010 repair
UA-006 (+ relevant mode proof) → UA-020 desktop capability (native/GUI, optional for headless)
UA-006 (+ relevant mode proof) → UA-011 Blender adapter → UA-012 editable render/revision
UA-012 → UA-021 Godot import, game playtest/export
UA-011 → UA-022 editable 2D pipeline
UA-002 → UA-004 OS capsule → UA-005 two-principal proof (also UA-003) → UA-014 ten-slot proof
UA-006 + UA-009 → UA-013 owner UI parity
UA-004 + UA-014 → UA-015 Advanced host broker (separate security gate)
UA-010 + UA-012 + UA-021 + UA-014 → UA-016 handoff → UA-017 benchmark
UA-013 + UA-014 + UA-017 + UA-019/020/022 + ops signoff → UA-018 full release
```

**Mode prerequisite:** UA-004/005 are mandatory for isolated/multi-principal claims, not the explicitly granted single-owner direct host baseline. P0 source/main acceptance is complete (#259); preserve test coverage and the invariant during all subsequent tasks. UA-019 is still required to claim actual external-agent Full Access across granted and supported groups; P0 source tests alone do not establish that claim. Report actual host/provider capability constraints. Desktop GUI is not required for headless Blender. Prioritize UA-010 Golden A and UA-021 Golden B before optional Figma, ten-agent scale and benchmark; native creative work may proceed in parallel after UA-006.

**Checkpoints:** C0 UA-001; C1 UA-002/003/005; C2 UA-004/005; C3 UA-006/019; C4 UA-007–010; C5 UA-011/012/022; C6 UA-014; C7 UA-020/021/016/017; C8 UA-018 with owner signoff. Individual named slices can be verified without promoting an incomplete gate. All existing FF/UA and AC identities preserved; use ledger for exact status.

## Execution cards — use with [task tracker](../../../tasks/universal-agent-todo.md)

### P0: Remove all artificial limits before roadmap work

**Source/main DONE — [PR #259 final receipt](https://github.com/roronoazoroshao/FolderForge/pull/259).** Exact head `78a98fa313adc231bf6cde70ffe768caa52f40e7`, main `f53bf5bceaf571ec79a62a867f3c1906c3ea3580`, identical tested tree. The receipt reports 253/253 focused PASS; full hosted strict CI 7/7 plus owner visual and Remote-SSH 1/1 each, exact main 7/7 + Remote-SSH 1/1. Exact local suite 1,681 PASS, 15 identical baseline/environment FAIL and 53 skip (exit 1); build/static checks and packaged MCP smokes PASS. Internal independent reviews (not GitHub APPROVED), normal merge, cleanup verified. Checkmarks below apply to P0 source/main scope, not live host rollout or any C0/C1/C2 or real-client gate.

- [x] AUDIT: inventory all code, API, config/env, UI, test and documentation paths for usage quotas, request/call/session/execution/task budgets, inventory/count caps and premium tiers. Classify retained bounds by their physical, protocol, external-service or integrity purpose.
- [x] RED: reproduce old count ceilings through actual runtime paths and verify legacy restrictive config parsing/migration; cover denied/ungranted scope, cancellation, isolation and true overload as negative controls.
- [x] GREEN: delete the artificial limit mechanism, its dependencies/settings/API/UI, obsolete tests and docs; ignore retired legacy settings safely without rewriting or deleting unrelated owner data. No giant numeric substitute, unlimited flag or special-profile bypass.
- [x] VERIFY: repeated authorized calls past old limits; all authorized inventory entries discoverable without count-based creation denial; old settings cannot reintroduce limits; authentication, authorization, grants, containment, audit and finite requests are preserved. Page all authorized workflow, verification, folder and tool inventories beyond first-page sizes; check complete summary totals, cross-principal/root denial and explicit client compatibility surfaces. Verify legacy zero-authority denials and old signed grant non-expansion. Run focused/repeated regression, full test/build/static checks and independent review.
- [x] COMMIT/REVIEW: exact PR head CI, approved normal main integration, exact main CI, main-only cleanup and receipt. P0 evidence is independent of C0/C1/C2 or production certification; do not report complete before all acceptance checks.

### Task UA-001: Freeze current baseline and compatibility matrix

**Files:** `docs/status/UNIVERSAL_AGENT_STATUS_2026-11-15.md` (append actual new dated receipt), `tests/contracts/legacy-commands.test.ts` (proposed), existing `tests/integration/mcp-modern-stdio.test.ts` and dashboard contract tests. **Interfaces:** Consumes existing CLI/MCP behavior; produces verified compatibility/oracle inventory for UA-002/003. **Existing mapping:** FF-001/002/003, #118 boundary.

- [ ] RED: add a focused baseline test for client initialize, permissions and CLI command compatibility; run `npx vitest run tests/contracts/legacy-commands.test.ts` and observe intended failure.
- [ ] GREEN: capture or correct exact legacy contract with stable assertions, no source behavior change; run focused tests PASS.
- [ ] VERIFY: record `git rev-parse HEAD`, checked OS/capacity, actual latest PR/CI status, test commands/outcomes and safe fixture; run `npm run docs:check` + C0 CI. No production mutation.
- [ ] COMMIT/REVIEW: one scoped PR, attach evidence; merge only after gate. Handoff next UA-002.

### Task UA-002: Authoritative workspace identity and grant contract

**Files:** `src/workspace/workspace-context.ts` (on #200 proposed source, do not copy blindly), `src/workspace/workspace-identity.ts`, `src/policy/` or existing owner-grant store, `tests/unit/workspace-context.test.ts`, negative grant tests. **Interfaces:** Produces `AuthorizedRunContext` from **trusted** persisted workspace+session+grant; `grantId`, revision and stable registry identity. **Depends:** UA-001; FF-004/005/006/013 contract portions.

- [ ] RED: negative tests for forged source root, stale/revoked grant, symlink/rebind and rename; prove old DTO fails contract.
- [ ] GREEN: implement minimum resolved context and invariant checks; no speculative storage swap.
- [ ] VERIFY: focused tests, typecheck, auth review; prove registry ID stable on allowed rename and explicit failure when unverifiable.
- [ ] COMMIT/REVIEW: architecture+security evidence; handoff UA-003.

### Task UA-003: Pin authenticated principal/slot to MCP stdio and HTTP requests

**Files:** `src/server/transports/stdio.ts`, `src/server/transports/http.ts`, `src/server/protocol/request-context.ts`, `tests/integration/mcp-platform.test.ts`, `tests/integration/mcp-dual-era-client.test.ts`. **Interfaces:** Produces trusted per-call `AuthorizedRunContext` independent of mutable global `current`. **Depends:** UA-002; FF-007/008.

- [ ] RED: two-client forged slot/expired grant and shared-token-10-chat negative cases; modern stateless and legacy tests.
- [ ] GREEN: bind verified principal+workspace/grant per request; never expose owner APIs through MCP bearer.
- [ ] VERIFY: run genuine initialized client and concurrent request tests; never count configured clients as connected.
- [ ] COMMIT/REVIEW: MCP+security gate; handoff UA-004 and UA-006.

### Task UA-004: OS-verifiable executor boundary

**Files:** `src/sandbox/launcher.ts`, `src/capsule/workspace-capsule-manager.ts`, `src/tools/registry.ts` if required, `tests/integration/sandbox-runtime.test.ts`, `tests/integration/capsule-policy.test.ts`. **Interfaces:** Executes a scoped request with platform isolation and explicit capability `unavailable` otherwise. **Depends:** UA-002.

- [ ] RED: prove A cannot inspect sibling files/process/secrets/metadata endpoints or Docker host socket; probe symlinks and mount leaks.
- [ ] GREEN: choose tested Docker/Podman/VM adapter only where real confinement works; preserve safe default and existing runtime behavior.
- [ ] VERIFY: runtime negative tests in isolated CI/host not live recovery; document platform limits; C2 partial until UA-005.
- [ ] COMMIT/REVIEW: security proof and explicit fail-closed status; handoff UA-005.

### Task UA-005: Two independent agents, isolation/revocation conformance

**Files:** `tests/integration/multi-agent-isolation.test.ts` (new), `src/capsule/workspace-capsule-manager.ts` only if defect found, `src/policy/` if necessary. **Interfaces:** two principals/sessions mapped to two capsules with denial oracle. **Depends:** UA-003/004.

- [ ] RED: A reads/writes/kills B, forges slot, shares cookie/secret, owner revokes A while B continues.
- [ ] GREEN: surgical bug fixes; don't hide failure by weakening tests or forbidding normal operations beyond threat model.
- [ ] VERIFY: repeated concurrent runs, per-principal evidence, C1/C2 checks.
- [ ] COMMIT/REVIEW: no '10 agents secure' claim yet; handoff UA-014 when resources allow.

### Task UA-006: Connect one real agent and perform first verified action

**Files:** `src/main.ts` (minimal command facade), `src/onboarding/`, `src/control/`, `tests/integration/mcp-platform.test.ts`, CLI compatibility suite. **Interfaces:** user-friendly connect/up/status/stop with truthful handshake and `ActionReceipt`. **Depends:** UA-003 and existing FF-010..018; UA-004/005 only for isolated claims.

- [ ] RED: configured client offline reports CONFIGURED; missing toolchain/browser/adapter returns unavailable and remediation; forged/stale grant or claimed client identity denied.
- [ ] GREEN: reuse signed Fleet #252–254, onboarding/transport, effective capability discovery and setup commands; first action, no extra Enable AI step; no new control service or provider billing.
- [ ] VERIFY: real chat-web MCP initialize/tools/list/tools/call and result visible in actual client, recorded redacted receipt; non-Git folder included; if provider unavailable, report blocked instead of claiming fixture is real client. C3 partial until UA-019.
- [ ] COMMIT/REVIEW: attach one first verified action, handoff UA-007.

### Task UA-007: Browser tools that supply observations and bounded actions

**Files:** `src/tools/browser-tools.ts`, `src/adapters/child-mcp/`, `src/policy/risk.ts` if necessary, `tests/integration/browser-agent-runtime.test.ts` (new), browser setup docs. **Interfaces:** typed `Observe/Act` → DOM, screenshot, console, network and trace references. **Depends:** UA-003/006; UA-004/005 for isolated mode; FF-035 when applicable.

- [ ] RED: deny ungranted profile/target/download, wrong origin and stale grant; missing Chromium unavailable; metadata/path-only screenshot cannot satisfy usable eyes.
- [ ] GREEN: reuse existing Playwright MCP and screenshot persistence, trace/log/network, scoped browser profile and client consumable image blocks or authenticated artifact delivery; no duplicate browser engine.
- [ ] VERIFY: actual Chromium with bounded fixture, DOM/input, real screenshot image visible to supported chat client, artifact hashes and no prompt injection as authorization. Separate fixture proof from actual external client.
- [ ] COMMIT/REVIEW: C4 partial evidence; handoff UA-008.

### Task UA-008: Start real web app and expose safe live preview

**Files:** `src/tools/process-tools.ts` or existing process runner (confirm actual file before edit), `src/workflows/`, `tests/integration/live-web-preview.test.ts` (new), process evidence contract. **Interfaces:** start/health/port binding and stop a server bound to the granted executor and verified port. **Depends:** UA-006/007.

- [ ] RED: server fails to start, port conflict, worker dies, URL not reachable, wrong capsule port.
- [ ] GREEN: named preview lifecycle with bounded process, no global shared PID/port trust.
- [ ] VERIFY: real local fixture app and stop/restart evidence; handoff UA-009.

### Task UA-009: Live Web E2E and evidence pack

**Files:** `src/proof/`, existing browser tool runner, `tests/integration/live-web-e2e.test.ts` (new), `docs/artifacts.md` only for actual behavior. **Interfaces:** source SHA, browser assertions, DOM, console/network, screenshot/trace and per-action status. **Depends:** UA-007/008.

- [ ] RED: seed frontend error/network 500, false screenshot PASS, missing trace and stale preview.
- [ ] GREEN: classify outcomes and attach bounded redacted evidence; reuse existing proof pack.
- [ ] VERIFY: actual desktop/mobile browser form/login/test fixture, API/unit/integration checks plus negative cases, source/port/session-bound screenshot, DOM/console/network/trace hashes. Confirm the client actually sees image; C4 partial; handoff UA-010.

### Task UA-010: Observe→Act→Verify→Repair coding golden workflow

**Files:** `src/workflows/` or existing agent loop orchestrator after inspection, `tests/integration/live-repair-loop.test.ts` (new), `docs/ai-coding-runtime.md`. **Interfaces:** correlated run/receipt and cancellable optional owner/job retry budget; external agent drives reasoning and repair, not a mandatory FolderForge agent loop. **Depends:** UA-009.

- [ ] RED: intentional visual/functional defect, verify FAIL; prevent fake council votes and indefinite loops.
- [ ] GREEN: external brain receives actual evidence, executes minimal repair through existing tools and reruns same assertions; no artificial call count ceiling in Full Access.
- [ ] VERIFY: Golden A actual chat agent coding → build/start → test API/UI → screenshot/trace → seeded FAIL → code change → same E2E PASS → final build; attach source diff, receipts and explicit cost/limitations. No synthetic review. Missing real client = fixture proof only.
- [ ] COMMIT/REVIEW: record C4 only with full evidence; handoff UA-011 or continue parallel creative path.

### Task UA-011: Native Blender capability discovery and editable operation

**Files:** existing `src/adapters/child-mcp/`, `src/tools/adapter-tools.ts`, `src/tools/process-tools.ts`, `src/tools/artifact-tools.ts`; add one thin Blender adapter only if current native process/child MCP contracts cannot meet the oracle; proposed `tests/integration/blender-capability.test.ts`, supported-app docs. **Interfaces:** shared capability manifest, managed native Blender process, named editable source/output paths and typed operation receipt. **Depends:** UA-006 (UA-004/005 for isolated mode).

- [ ] RED: absent Blender reports unavailable; invalid executable/version, ungranted path, stale/revoked grant and failed subprocess cannot claim created document.
- [ ] GREEN: discover installed Blender, reuse managed launch of Blender background Python (bpy) or verified child MCP; create named mesh/material/camera/light and save to granted .blend; no new renderer/agent.
- [ ] VERIFY: actual installed Blender process exit plus reopen and inspect expected object/material; no mock-only/native support claim. Record GPU/display requirements; CPU headless when supported.
- [ ] COMMIT/REVIEW: native capability receipt; handoff UA-012 and UA-022.

### Task UA-012: Blender editable render, feedback revision and asset export

**Files:** UA-011 integration, existing `src/proof/`, `src/tools/artifact-tools.ts`, proposed `tests/integration/creative-revision.test.ts`, fixture scene and docs. **Interfaces:** artifact path/hash, native .blend scene/source identity, render image and GLB export receipt. **Depends:** UA-011.

- [ ] RED: PNG-only output cannot pass, missing/corrupt .blend or export and stale/metadata-only preview fail, named geometry/material unchanged after requested edit fails.
- [ ] GREEN: create original simple asset, render PNG, return client-readable image, external AI requests one specific geometry/material change, re-render/reopen and export .glb via native Blender.
- [ ] VERIFY: actual external AI sees first render, submits change, receives revised image; reopen .blend verifies named object/material and GLB is parseable with expected mesh/material. Preserve file hashes/render diff. UV/texture/animation capability remains incremental unless verified separately.
- [ ] COMMIT/REVIEW: C5 Blender slice; handoff UA-021. Never mark Blender or full creative suite complete from a single PNG.

### Task UA-013: Owner control UI for connected slots, observation and proof

**Files:** `packages/mission-control/src/` screen/component by feature, typed owner control API, `tests/integration/dashboard-workspaces.test.ts`, browser a11y test. **Interfaces:** connect/status/capsule/preview/artifacts and revoke; owner-only. **Depends:** UA-006/009; UA-012 creative pane optional until supported.

- [ ] RED: status mismatch, false READY, missing keyboard revoke feedback, stale screenshot/permissions.
- [ ] GREEN: present truthful existing backend; don't refactor Fleet while building one page.
- [ ] VERIFY: actual browser keyboard/a11y and CLI-Web parity tests, C3/C4 partial evidence.
- [ ] COMMIT/REVIEW: handoff UA-014.

### Task UA-014: Ten-slot capacity admission and fair queue

**Files:** `src/capsule/workspace-capsule-manager.ts`, `src/multiproject/project-gateway.ts`, `tests/integration/ten-agent-conformance.test.ts` (new), capacity docs. **Interfaces:** 10 distinct verified principal slots, admission/queue/deny states. **Depends:** UA-003/004/005.

- [ ] RED: duplicate credential claiming ten identities, same-root writable collisions, budget contention and starvation.
- [ ] GREEN: actual capacity and optional explicit owner-configured CPU/memory/disk/process/port controls; fair admission and correct queued/denied status, no artificial Full Access tool-call quotas.
- [ ] VERIFY: actual 10-slot matrix on sized isolated runner, no cross-workspace mutation, measured limits; C6.
- [ ] COMMIT/REVIEW: handoff UA-015 or UA-016 as gates permit.

### Task UA-015: Explicit Host Operator broker (Advanced, never default)

**Files:** `src/operator/` authority broker (new focused module or existing), `tests/integration/host-authority.test.ts`, `docs/security/` threat model. **Interfaces:** owner-issued host capability, TTL, allowlisted operation and audit; not bound to mere MCP bearer. **Depends:** UA-004/014 and owner security threat review; maps FF-036/037 on draft PR #200.

- [ ] RED: fake owner, expired bearer, child MCP self-grant, grant replay, kill/revoke uncertain, privilege crossing.
- [ ] GREEN: narrow broker only; never auto-create blanket OS root permission.
- [ ] VERIFY: independent operator/security approval and OS test; C8 separate from default product.
- [ ] COMMIT/REVIEW: do not block basic C4/C5 for incomplete Advanced host mode.

### Task UA-016: Cross-agent and cross-application artifact handoff

**Files:** `src/workflows/`, `src/proof/`, `tests/integration/agent-handoff.test.ts` (new), API docs. **Interfaces:** immutable signed/hashed task artifact references and grant-scope transition, not raw shared filesystem. **Depends:** UA-010/012/021/014.

- [ ] RED: forged receipt, stale grant, B can access A's secret or bypass owner handoff approval.
- [ ] GREEN: explicit owner-approved artifact transfer with hash and replay guard.
- [ ] VERIFY: coding→design or design→coding fixture, hard security deny tests; C7.
- [ ] COMMIT/REVIEW: handoff UA-017.

### Task UA-017: Neutral product benchmark and user validation

**Files:** `benchmarks/` existing runner/fixtures, `docs/strategy/` measured evidence note, `tests/integration/` if an oracle is missing. **Interfaces:** reproducible scenario scored on setup time, first verified action, functional/visual results, audit, safety and cost. **Depends:** UA-010/012/016.

- [ ] RED: identify a scenario where native OpenHands or Docker Sandbox already beats baseline; record rather than hide.
- [ ] GREEN: run same task/hardware/model/time budget/version where possible; preserve failed runs and disclose any unequal features.
- [ ] VERIFY: publish exact setup, traces, limitations and decision (continue/pivot/integration); C7.
- [ ] COMMIT/REVIEW: handoff UA-018 only if meaningful evidence supports beta.

### Task UA-018: Owner-approved canary and mainline release process

**Files:** `docs/operations/` release protocol and signed receipts, source workflow release config only if explicitly authorized, `tests/integration/` regression check; **do not touch live isolation registry**. **Depends:** UA-013/014/017/019/020/022, owner authorization, and UA-015 only if elevated broker shipping. Full Universal Body release requires C3–C7 and applicable C0/C1/C2/C8 evidence. A scoped release may certify only its named verified subset with relevant gates; no full-product claim.

- [ ] RED: test ENOSPC/audit unavailable/rollback and artifact→process SHA mismatch in isolated env.
- [ ] GREEN: backup/restore drill, canary with a correctly sized host and explicit rollback criteria.
- [ ] VERIFY: CI exact SHA, true independent approvals, operator signoff, runtime proof, #118 gating for any recovery mutation; C8.
- [ ] COMMIT/REVIEW: merge only allowed PRs, preserve evidence; delete remote feature branches only after safe ancestry/backup checks; **never delete detached recovery worktrees merely to show main-only**.

### Task UA-019: Free Full Access across owner-granted capability groups

**Files:** existing registry, Fleet and adapter runtime tests, proposed `tests/integration/fleet-full-access-conformance.test.ts`, effective capability diagnostics. **Interfaces:** server-resolved authority and effective installed/granted capabilities, owner resource constraints and denied/unavailable reason. **Depends:** P0, UA-003; UA-006 actual client evidence to certify C3.

- [ ] RED: design a real-client conformance matrix across all applicable installed/granted groups (terminal, code/file/git/build, browser/artifact, plugin, creative/game where available); identify unproven availability or capability gaps. Verify unauthorized/anonymous mutations, readonly policy, ungranted root, revoked grant and hard denies remain refused.
- [ ] GREEN: verify real-client repeated operations past former usage thresholds, direct/nested dispatch and available child/native tools under the actual grant; resolve only demonstrated discovery/authority/capability gaps. Do not reintroduce usage settings or profile-specific quota exemptions after P0. Preserve auth, containment, hard denies, finite payload, pagination and managed-process/cancel/health protections.
- [ ] VERIFY: focused repeated-call/auth/revoke/nested/tool-group matrix, representative real client calls and diagnostics; unsupported capabilities stay unavailable. Check audit, typed tool target outside-grant denial, bounded request/output and capacity behavior; distinguish direct subprocess UID reach from OS isolation; document real provider limits; do not claim all tools work on unsupported host.
- [ ] COMMIT/REVIEW: C3 Full Access evidence with UA-006; no new quota or unauthorized privilege change.

### Task UA-020: Authorized computer use on local or headless display

**Files:** reuse `src/adapters/child-mcp/`, process/registry and artifact tools; candidate thin desktop adapter only when native APIs insufficient; proposed `tests/integration/desktop-agent-runtime.test.ts`. **Interfaces:** capability discovery, session-bound window/display target, screenshot content/artifact, mouse/keyboard/scroll actions and receipt. **Depends:** UA-006 (UA-004/005 for isolated mode).

- [ ] RED: missing display/permissions unavailable; wrong window, focus/session switched between observe/input, stale grant, sibling display and unauthenticated screenshot denied.
- [ ] GREEN: select existing supported native desktop bridge or explicitly provision approved local/headless display; bind observed target and revalidate before input; deliver actual frame; clipboard if separately scoped, never implicit secret disclosure.
- [ ] VERIFY: deterministic real app fixture receives click/type/scroll, expected state changes and before/after image viewable by external client; exercise wrong-window and no-display negatives. Headless VPS support only if actually verified.
- [ ] COMMIT/REVIEW: computer use slice, C7 evidence; not required for UA-011 headless.

### Task UA-021: Golden B — Blender asset into playable Godot game

**Files:** existing `packages/adapter-godot/`, `addons/folderforge_bridge/`, `src/tools/game-tools.ts`, process/artifact/proof, proposed `tests/integration/blender-godot-e2e.test.ts`; disposable original game fixture. **Interfaces:** UA-012 .glb hash/export receipt, Godot scene/import state, live input/state/screenshot and export artifact. **Depends:** UA-012; actual Godot/bridge installed and mode requirements met.

- [ ] RED: absent Godot/bridge, missing/corrupt GLB, wrong asset/material, foreign runtime session or missing output/export templates reports unavailable/failed; mocked input cannot pass playtest.
- [ ] GREEN: reuse Godot native editor/headless import and runtime addon; import original GLB, put mesh into scene, run game, send player input and assert deterministic movement/state; capture actual screenshot/logs, build/export one available target.
- [ ] VERIFY: actual external chat AI performs Blender render/revision/export → Godot import verification → real running game → input/observed state → screenshot shown to client → exported build artifact; retain hashes and debug receipts. Only certify tested engine/target. If external client, export or display unavailable, record partial; no fake golden PASS.
- [ ] COMMIT/REVIEW: C7 game slice; handoff UA-016 when prerequisites qualified.

### Task UA-022: Free/local editable 2D art and game asset workflow

**Files:** existing child MCP/process/artifact/proof; one supported native app or SVG generation/render workflow, proposed `tests/integration/creative-2d.test.ts`. **Interfaces:** source path/type/hash, editable named layer/element, render/export image and revision receipt. **Depends:** UA-011 shared native creative contract (not Blender installed on every 2D host).

- [ ] RED: image-only result, missing native renderer, unsupported layered format, unchanged named element and unsafe output path fail.
- [ ] GREEN: select one installed free/local SVG/vector or layered app (e.g. Inkscape, Krita/GIMP), create original simple sprite/icon, export PNG, inspect/reopen and revise source; reuse process/artifacts rather than a new art engine.
- [ ] VERIFY: external AI requests edit after viewing actual image, reopen original editable source and verify changed element/layer and revised export; prove supported app/format only. Figma/Adobe optional follow-ups, not prerequisites.
- [ ] COMMIT/REVIEW: C5 2D slice; keep production asset quality and other app support unverified until individually evidenced.

## Per-task DONE/merge protocol

1. **START:** read [master prompt](../../continuation/MASTER_PROMPT.md), current status, spec + relevant section only, task card and actual git state. State *one* target and acceptance oracle.
2. **TDD:** failing test → minimal change → passing test, append run proof. Never silently modify adjacent services or reassign open items to DONE.
3. **VERIFY:** focused tests, TypeScript/lint/architecture/docs, CI exact new SHA, applicable security/e2e review. Record `SOURCE_TESTED` vs `E2E_VERIFIED` vs `LIVE_VERIFIED` separately.
4. **INTEGRATE:** open a small temporary task PR to **main** per CORE RULES; only merge with green required CI/reviews and no unresolved goal blocker. After merge verify ancestry and exact main, delete merged local/remote task branches, prune refs, remove task worktrees, verify paginated GitHub and git remote/local inventory only main, clean tree and no stale task refs. Never delete unmerged, active or recovery work; close only completed issues.
5. **HANDOFF:** write the next target and new prompt to [handoff template](../../prompts/RECURSIVE_HANDOFF_TEMPLATE.md) using actual observed state; return it in final answer. If blocked, output blocker and next safe task; never report DONE-by-prompt.

**Current first task:** recheck baseline/CI and execute UA-002 source slice where relevant security gate permits. UA-001 source baseline already merged by #205; operational C0 remains HOLD. This planning revision completes no new UA implementation or gate. Historical #200/#203 proposals must not be assumed integrated or auto-merged.
