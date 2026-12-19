# Main-Only Branch Completion Policy

**Date:** 2026-12-02
**Status:** Owner-requested policy; implementation is on PR #250 and becomes the main-branch contract after merge.

## Intent

Keep the GitHub repository and the active local checkout predictable: when a task or goal is reported `DONE`, the only branch ref is `main`. Short-lived working branches are permitted while a task is in progress, but branch clutter is not an acceptable completed state.

## Goals

- At every task/goal closeout, GitHub's branch list contains exactly `main`.
- The active local checkout has exactly one local branch, `main`; after `git fetch --prune`, the only remote-tracking branch is `origin/main` (ignoring the symbolic `origin/HEAD` alias).
- Work happens on short-lived task branches and enters `main` through the repository's normal PR, CI, review and authorization gates.
- After merge, delete the task's remote and local branches and verify the refs are gone.
- Resolve stale, diagnostic, bot and abandoned branches before reporting any goal `DONE`.

## Non-goals and safety invariants

- Do not bypass PR review, CI, security gates, owner authorization or protected-branch policy to achieve a clean branch list.
- Do not force-delete a branch containing unique unmerged work, active recovery evidence or a required worktree.
- Do not delete `main`, force-push over it, or rewrite its history.
- Do not mark a task `DONE` merely because its own PR merged if other non-`main` branches remain in the repository.

If a non-`main` branch contains work that is not safe to merge or abandon, preserve it and report the goal as `BLOCKED`, not `DONE`. Before deleting an unmerged branch, obtain the appropriate owner disposition and preserve any unique commit/diff in `main`, an approved archival tag, or durable PR/issue evidence. Closing a PR is not by itself permission to discard its work.

## Approaches considered

1. **Commit directly to `main`:** rejected because it bypasses the project's PR/review workflow and makes rollback/review harder.
2. **Short-lived PR branch plus mandatory repository-wide closeout:** selected. It retains review quality while enforcing the requested single-branch end state.
3. **GitHub branch protection/rulesets alone:** insufficient. They can protect selected refs but do not guarantee that all other branch refs are absent.

## Required closeout procedure

1. Complete implementation and required tests; open/update the bounded PR to `main`.
2. Verify final-head CI, required independent review, security/recovery gates and merge authorization.
3. Merge the PR; fetch the actual `main` SHA and verify the merge ancestry.
4. Verify the merged head is unchanged and auto-deletion completed, or safely delete it using a supported GitHub operation. Preserve dirty/untracked/stashed/worktree changes; switch to `main`, delete integrated local branches, and run `git fetch --prune`.
5. Resolve every other non-`main` branch, including Dependabot, diagnostic and stale branches: merge it, or close/abandon it only with a documented disposition and preserved unique work, then delete its branch.
6. Verify all three views:
   - GitHub API branch list (all pages) is exactly `[main]`.
   - `git ls-remote --heads origin` returns exactly `refs/heads/main`.
   - `git branch --format='%(refname:short)'` returns exactly `main`, and `git branch -r` contains only `origin/main` (ignoring the symbolic `origin/HEAD` alias); active local HEAD equals the remote main SHA.
7. In the reviewed `CURRENT_CONTEXT.md`, record observed base, planned closeout and blockers. After merge/deletion, record exact final `main` SHA, evidence and PR/CI/review links in a durable closeout receipt on the merged PR or linked issue; reference that receipt in the next reviewed context update. Do not create a branch solely to record closeout.

## Completion contract

`DONE = merged to main + required gates satisfied + all non-main branches safely resolved and deleted + branch inventory verified to contain only main`.

If permissions, an open PR, a unique unmerged commit, recovery evidence, CI or a required reviewer prevents this state, report `BLOCKED`, preserve the work, and name the smallest unblocker. Never use force deletion or a false completion claim to satisfy the policy.
