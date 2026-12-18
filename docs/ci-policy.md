# CI acceptance policy

**Local proposal for review, 2026-12-13 ICT. Not activated by these files.** See the
[workflow and cost inventory](ci-runner-inventory.md) before attempting a PR,
dispatch or merge. Repository rules, exact GitHub approvals and the checks they
require still apply. If manual dispatches cannot satisfy those contexts, **stop**:
do not skip, rename, spoof or remove a required check. No billing, runner,
publication or deployment changes are part of this proposal.

## Required Linux gates

| Required check name | Runner labels |
| --- | --- |
| ubuntu-latest / Node 22 | self-hosted, linux, x64, org-ci-linux |
| ubuntu-latest / Node 24 | Same Linux runner labels |
| Pinned Chromium visual baseline and responsive layout | Same Linux runner labels |

Compatibility names are identifiers, not hosted selectors. All three gates must
pass on the independently reviewed exact candidate (manual) and the integrated
main commit (main push). Coverage, Docker isolation, dependency audits, browser
and pixel assertions remain mandatory. No automatic PR payload runs in these
jobs. Main must already have trusted review controls. A self-hosted label alone
does not establish isolation. If this cannot be established, do not activate.

Windows and macOS remain paused, including Windows Native Golden A. NOT_RUN is
not PASS. See [compatibility](compatibility.md), former Windows routing at
`7b9bf2d` and the [historical plan](superpowers/plans/2026-12-11-ci-seven-gates-and-continuation.md).
No manual dispatch can substitute for a missing platform or live client.

## Required manual checks and change control

Transition the two formerly hosted checks to trusted manual runs; neither
runs unreviewed PR code. The full former path matrix and exact job names are
in the inventory. Run **both** on every reviewed PR candidate and run VS Code
again on the **exact post-merge main SHA**. This conservative superset avoids
missing a scoped path. These are real checks, not a replacement check with a
similar name. A missing run, stale approval, skip, cancellation, timeout or
report is a hold, never a green gate.

1. Outside the candidate YAML, verify this private repository, approved
   isolated runner access, storage, and the applicable checks/rulesets under
   **Settings → Rules → Rulesets** and **Settings → Branches**. Confirm that
   exact manual head runs can satisfy every required context and event. Do not
   change requirements to make the transition work. The current workflows
   already have manual entry points; verify the exact proposed definitions
   and dispatch schema on the target branch, not just their names. Do not
   trigger an old hosted variant, including via a PR against an old definition.
2. Obtain independent approval of the **current** same-repository branch SHA,
   its workflow definitions, helpers, lockfiles and all code. Verify the base,
   PR head and submitted review on GitHub. Confirm the latest applicable
   independent approval is from an authorized non-author and references that
   exact head commit, is not dismissed and has no unresolved request for changes. Approval of an earlier head,
   operator input alone, a label or a passing test is insufficient. A modified
   workflow can change its own guards: the trusted operator must inspect it
   before dispatch; restrict writers/runner access independently of the branch.
   Never dispatch a fork, an untrusted ref, or an unreviewed rerun.
3. Authorized maintainer only: **Settings → Secrets and variables → Actions →
   Variables → New repository variable**. Set `FF_CI_REVIEWED_SHA` to that exact
   40-character lowercase SHA. After the storage approval below, configure
   `FF_CI_EVIDENCE_DIR` with the pre-existing private directory. The core Node
   22 lane alone can also use [an explicitly configured runner service
   path](ci-runner-inventory.md#private-evidence); this does not configure visual
   failure or VSIX retention. Do not put credentials in these variables.
   Under **Actions → Run workflow** select the exact branch, supply the same SHA as `reviewed_sha` for each gate, and verify
   the resolved commit. The workflow rejects tags and stale or mismatched SHA
   values before checkout. Clear the review variable after verifying all runs;
   apply the same independent review/approval procedure to post-merge main
   before its separate VS Code dispatch. Automatic core main checks are bound
   to the push SHA, not a candidate variable.
4. Verify workflow path, event, ref, UTC run ID and attempt, check suite links, head commit, PR
   association, check names, runner isolation, no skipped required tests and
   retained evidence for that attempt. Confirm the PR's current review and
   merge eligibility again. If GitHub fails to associate the dispatch, any
   rules require a different event, or the branch moves, **do not merge**.
   Do not create synthetic statuses. Verify the integrated main jobs separately.

## Operator prerequisites

Use **Settings → Actions → Runners** and the organization's **Settings →
Actions → Runner groups** to verify repo-only access on existing approved
capacity. Core jobs require trusted Linux x64 workers, Docker, Python 3, Ubuntu
24.04 fonts and Chromium dependencies. Both scoped jobs additionally require
`folderforge-disposable`: one fresh isolated Linux x64 VM per job, no inherited
host credentials, home, privileged sockets or shared workspace, existing
browser libraries and teardown after the run. The VS Code fixture in particular
must not be run on a persistent host. Never add a label to a persistent machine
to simulate that guarantee. A group visible to untrusted workflows is not a
trust boundary. If this needs new services, spend or unsupported controls, hold.

All three workflows use read-only contents, exact checkout without saved
credentials, no Actions cache or upload, and no host package installation.
The operator must verify free existing VPS capacity and costs before use.
The [local evidence contract](ci-runner-inventory.md#private-evidence) requires
real file retrieval; log digests, ephemeral temp files and developer tests
alone are not retention or official CI.
