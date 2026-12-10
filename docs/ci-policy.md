# CI acceptance policy

**Owner-approved change:** seven mandatory checks, with macOS Node 22 available as an optional manual diagnostic. Recorded 2026-12-11 Asia/Ho_Chi_Minh. This is a prospective policy implemented by this change, not a reinterpretation of older CI results. [Compatibility](compatibility.md) documents which steps actually run on each platform.

## Required default checks

A normal PR or main push must pass all seven named jobs on the exact candidate/merge SHA:

| Job | Gate |
| --- | --- |
| ubuntu-latest / Node 22 | Required |
| ubuntu-latest / Node 24 | Required |
| macos-latest / Node 24 | Required |
| windows-latest / Node 22 | Required |
| windows-latest / Node 24 | Required |
| Pinned Chromium visual baseline and responsive layout | Required |
| Native Golden A browser repair and screenshot integrity | Required |

A cancelled, skipped, missing or timed-out required job is not a pass. Do not substitute a green job on another SHA, Node version or operating system. Do not suppress errors, disable assertions, relax visual/coverage thresholds, alter permissions or bypass required reviews. Additional separately applicable workflows remain gates when required; seven is not permission to ignore them.

## Optional macOS Node 22 diagnostic

After this workflow is merged, run it from Actions > ci > Run workflow with `include_macos_node22` enabled, or:

```bash
gh workflow run ci.yml --ref main -f include_macos_node22=true
```

This explicit manual run adds macOS Node 22 alongside the seven defaults, reusing the same compatibility steps. Default manual runs do not add it. Pull requests and pushes cannot opt in through this input. Diagnostic failures remain visible and fail that diagnostic run; there is no `continue-on-error`. The optional job is not a mandatory PR check. Manual runs use a separate concurrency group, so they cannot cancel the required main push run.

The macOS Node 24 lane retains the former macOS Node 22 checks: operator-state directory fsync feasibility, heartbeat stress, child-MCP compatibility, pinned third-party compatibility and evidence upload, concurrent audit writer stress, evidence migration/tamper smoke and onboarding smoke. All prior test/build/audit commands and pinned actions remain intact. Ubuntu/Windows step selection is unchanged. Third-party evidence artifact names include the Node version so the optional two-macOS-lane run cannot collide while uploading.

## Evidence and rollout boundary

The implementation baseline is [main b29a9522 (#319)](https://github.com/roronoazoroshao/FolderForge/commit/b29a9522bae6c882208af416d2f365c943de5562). Its [main run 48583724223](https://github.com/roronoazoroshao/FolderForge/actions/runs/48583724223) finished with seven successes and macOS Node 24 CANCELLED, overall FAILURE. Its macOS Node 22 job passed. The [earlier #319 PR run](https://github.com/roronoazoroshao/FolderForge/actions/runs/48569673430) instead had macOS Node 22 cancelled. Neither run becomes green under this policy, and these observations do not prove a Node 22 defect or establish why GitHub cancelled the jobs.

The owner merged #319. The strict visual job passed on merged main, but that is not a full main CI pass. Record this change's exact-head CI, review, merge and main verification in its PR receipt. Do not predeclare integration in these documents.

This is the project's acceptance policy, not a claim that GitHub server-side rules are configured. The private repository rules/protection API returned HTTP 403 during inspection. No protection settings, runner groups, self-hosted routing, host grants, deployments or releases are changed here.

## Deferred risks and follow-up

| Severity | Impact | Mitigation / reason for deferral | Follow-up |
| --- | --- | --- | --- |
| MEDIUM | macOS/Node 22 regressions are no longer checked on every PR | Owner-approved matrix reduction; retain manual diagnostic and run its old checks on macOS/Node 24 | Run optional lane for Node/runtime upgrades and macOS-specific changes; revisit after runner reliability is measured |
| MEDIUM | The remaining macOS/Node 24 job can still be cancelled or unavailable | Keep it mandatory; inspect actual job annotations and rerun when appropriate, never relabel cancellation | Investigate runner availability separately; this policy is not a queue fix |
| HIGH | Required review/check enforcement may be unavailable under the current private-repository plan | Preserve project gates manually and refuse bypass; no unsupported server-protection claim | Owner configures supported protection/rules when available |

Operational C0, host writer fencing (#118), review provenance (#202) and actual external-client acceptance remain separate and unchanged. See [current context](continuation/CURRENT_CONTEXT.md) and [task ledger](../tasks/universal-agent-todo.md). A green CI run cannot complete the full roadmap.
