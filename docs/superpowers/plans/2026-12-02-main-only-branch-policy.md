# Main-Only Branch Policy Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make a task/goal `DONE` only when GitHub and the active local checkout contain exactly one branch, `main`.

**Architecture:** Keep `AGENTS.md` as the repository-wide source of truth and mirror the operational checklist in the stable recursive master prompt. Record observed base/branch inventory and blockers in the rolling context; final post-merge evidence belongs in the merged PR closeout receipt. Work on a short-lived PR branch; do not delete unrelated branches unless their work has been safely resolved.

**Tech Stack:** Markdown documentation, Git, GitHub PR/branch APIs, existing `npm run docs:check`.

**Spec:** `docs/superpowers/specs/2026-12-02-main-only-branch-policy-design.md`

## Global Constraints

- `main` is the only branch allowed at task/goal `DONE`.
- Never bypass CI, required review, security/recovery gates or owner authorization.
- Never force-delete unique unmerged work or recovery evidence.
- A blocked cleanup means `BLOCKED`, never `DONE`.

## Review Focus

- An open PR still needs its head branch: keep it and mark the goal BLOCKED until disposition.
- Dependabot/diagnostic branches count as branches too: resolve them before DONE.
- Local branches and stale remote-tracking refs count: preserve uncommitted/stashed/worktree work, switch to main, delete safely, and prune. Check exact remote head before deletion and local HEAD against remote main.
- `origin/HEAD` is a symbolic alias, not an additional branch.
- A merged task PR does not satisfy DONE if another non-main branch remains.

---

### Task 1: Make the invariant repository-wide

**Files:**
- Modify: `AGENTS.md`
- Modify: `docs/continuation/MASTER_PROMPT.md`
- Modify: `docs/continuation/CURRENT_CONTEXT.md`
- Create: `docs/superpowers/specs/2026-12-02-main-only-branch-policy-design.md`
- Create: `docs/superpowers/plans/2026-12-02-main-only-branch-policy.md`

**Interfaces:**
- Consumes: existing PR/review/CI gates and the existing recursive continuation workflow.
- Produces: a single completion contract: `DONE` only if branch inventory is exactly `main`.

- [ ] **Step 1: Add the hard invariant to `AGENTS.md`** — explicitly cover GitHub branches, local branches, remote-tracking refs, transient task branches, Dependabot/diagnostic refs, and BLOCKED handling.
- [ ] **Step 2: Mirror the closeout checklist in `MASTER_PROMPT.md`** — require merge verification, safe deletion, prune, and exact branch inventory evidence before DONE.
- [ ] **Step 3: Refresh `CURRENT_CONTEXT.md`** — record current main SHA, all current non-main branches, open PRs and the fact that old work must be resolved before the repository reaches the invariant.
- [ ] **Step 4: Run documentation validation** — run `npm run docs:check`; expected result: PASS with no broken links/format errors.
- [ ] **Step 5: Review and merge** — inspect the final diff, final-head CI and required review; merge only when repository gates permit.

### Task 2: Verify repository-wide branch closeout

**Files:** No source files; GitHub refs and the active local checkout.

- [ ] **Step 1:** Fetch and list all GitHub branches; expected target after safe resolution: exactly `main`.
- [ ] **Step 2:** Resolve every open PR/diagnostic/bot branch by merge or documented owner-approved abandonment; preserve unique work before deletion.
- [ ] **Step 3:** Delete non-main remote branches only after safe resolution; switch local checkout to `main`, delete local task branches, run `git fetch --prune`.
- [ ] **Step 4:** Verify all pages of GitHub API, `git ls-remote --heads origin`, local branch commands and exact HEAD SHA show only synchronized `main`. Record evidence in a durable PR closeout receipt, not another branch.
- [ ] **Step 5:** If any active work, required approval, permission or recovery evidence prevents cleanup, record `BLOCKED`; do not claim the single-branch end state.
