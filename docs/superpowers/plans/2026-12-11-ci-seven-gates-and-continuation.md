# Seven-check CI and continuation reconciliation implementation plan

> Execution: inline, owner approved in the project conversation. Use executing-plans and test-driven-development; preserve review/CI gates.

**Goal:** Apply the approved seven-check default CI policy, retain macOS Node 22 as an explicit manual diagnostic, and reconcile active continuation documents with observed main.

**Architecture:** Keep the existing compatibility job and every command. Exclude macOS/Node 22 by default and re-include it only through a boolean workflow_dispatch input. Move the former macOS/Node 22 conditional checks to retained macOS/Node 24 as well. Do not mask failure with continue-on-error. Separate manual-dispatch concurrency from required push/PR runs.

**Spec:** Owner-approved policy in this conversation: Ubuntu and Windows Node 22/24, macOS Node 24, pinned visual and Native Golden A are the seven required project gates; macOS Node 22 is optional. AGENTS.md remains binding. This policy is prospective, not a rewrite of historical results or branch-protection settings.

**Baseline:** main b29a9522bae6c882208af416d2f365c943de5562 (#319). Observed CI 48583724223: seven successful jobs and macOS/Node 24 cancelled, overall failure. PR #319 was merged by the owner; this does not attest green CI.

## Constraints and review focus

- Preserve every test/build/audit command, action SHA, artifact retention, failure semantics, auth and deployment boundary.
- Default push, PR and manual-without-opt-in must schedule exactly five compatibility combinations plus two independent browser jobs.
- Manual opt-in must restore macOS/Node 22 without disabling its failures or cancelling mandatory runs.
- Every check formerly selected for macOS/Node 22 must still be selected for macOS/Node 24, including stress, compatibility, audit, onboarding and evidence uploads.
- Windows and Ubuntu step-selection behavior must remain unchanged.
- Do not promote C0, G1-G8 or external-client acceptance from source/fixture evidence. Preserve all historical receipts and admin isolation iso_b781c6ce045e430bb5a4.
- Do not route CI onto an unverified personal runner or remove other tasks' worktrees.

## Task 1: CI scheduling regression and implementation

Files: .github/workflows/ci.yml; tests/unit/ci-seven-gates.test.ts; tests/unit/package-compatibility.test.ts.

- [x] Write contract tests that enumerate actual YAML matrix selections and evaluate the supported expression subset for push, pull_request and manual opt-in/out.
- [x] Run the new test against unchanged workflow; observe default count, optional-input and macOS step-selection failures (15 failed, one passed).
- [x] Add boolean manual input, exclude/re-include matrix and isolated concurrency; transfer macOS-only Node 22 selections to macOS Node 24.
- [x] Verify unique artifact names under opt-in; observe collision regression RED, then GREEN with version-qualified names.
- [x] Replace the package contract's exact-condition regex with evaluated Windows Node 22/24 behavior. Mutation dropping Windows Node 22 is caught; restored workflow passes.
- [x] Run new and existing visual/Windows/audit/package CI contracts: 31 PASS across five files.

## Task 2: Active documentation and risk reconciliation

Files: docs/ci-policy.md; docs/compatibility.md; docs/continuation/CURRENT_CONTEXT.md; docs/continuation/MASTER_PROMPT.md; docs/handoffs/NEXT_SESSION.md; docs/strategy/UNIVERSAL_AGENT_GROUPED_VERIFICATION_2026-12-10.md; docs/strategy/UNIVERSAL_AGENT_ROADMAP_2026-11-15.md; tasks/universal-agent-todo.md.

- [x] Record exact #319/main evidence and the prospective seven-gate policy in one canonical policy document.
- [x] Replace stale active #283 draft instructions with the actual merged baseline and next runtime acceptance actions. Keep old receipts explicitly historical.
- [x] Record MEDIUM coverage reduction and queue risk; HIGH preserved worktree/data and operational risks, mitigations and follow-up. Do not change formal UA completion without evidence.
- [x] Run docs checks and inspect links/diff.

## Task 3: Verify and deliver

- [x] Build, targeted tests, full suite, typecheck, lint, architecture/docs checks and diff check. Corrected full suite: 2,530 PASS / 57 SKIP / 0 FAIL (250 files PASS / 6 SKIP, exit 0, 180.52s). Targeted: 31 PASS. Stdio and authenticated HTTP smokes PASS. Actionlint PASS. Skipped local visual snapshots are not hosted visual evidence.
- [x] Independent read-only Codex source review completed; no Critical/Important findings. Focused review of the package-contract correction also found no blockers. Neither is formal GitHub approval or hosted CI evidence.
- [ ] Commit, push temporary branch, create PR and verify all seven exact-head mandatory jobs. Do not bypass protections or invent approval.
- [ ] Merge only when eligible; verify exact main and remove only this task's integrated branch/worktree. Otherwise persist PR/checkpoint and report PARTIAL.

## Rulings and review follow-up

The manual optional check reuses the same workflow and runs alongside the seven defaults when requested, avoiding a duplicate divergent CI script. Its failure remains visible. Third-party artifact names include Node version to avoid two-macOS-lane collisions; content/retention are unchanged. Branch-protection API returned HTTP 403 under the current private-repository plan; no server-side protection change is claimed or attempted. Existing local isolations require a separate owner-safe reconciliation, not bulk deletion.

Independent review identified three LOW-priority follow-ups, deferred because the inspected implementation is correct and no blocker was found: (1) add pull_request explicitly to the concurrency-isolation regression; (2) test browser job-level disabling in addition to counting their identifiers; (3) clarify that compatibility prose about formerly Node-22-only checks is scoped within macOS, not globally. Existing checks and read-only review mitigate these gaps. Follow up in the next CI-contract maintenance change; do not describe these suggestions as already implemented.

The first full-suite candidate run recorded 2,529 PASS / 57 SKIP / 1 FAIL. The sole failure was the old exact-text package compatibility condition assertion, not a lost Windows gate. The corrected test preserves and strengthens the intended Windows selection/command/artifact assertions. Fresh full-suite and hosted outcomes belong in the PR receipt; the failed attempt remains part of the evidence.
