# CI acceptance policy

**Temporary Linux-only policy, 2026-12-12 ICT:** The normal CI workflow runs on Linux x64 self-hosted runners while Windows runner stability is investigated. Neither Windows nor macOS starts jobs in this workflow, including manual dispatch. Windows results during the pause are NOT_RUN, not PASS. Release, publication, deployment and separate scoped validation workflows are unchanged.

| Required check name | Runner labels |
| --- | --- |
| ubuntu-latest / Node 22 | self-hosted, linux, x64, org-ci-linux |
| ubuntu-latest / Node 24 | Same Linux runner labels |
| Pinned Chromium visual baseline and responsive layout | Same Linux runner labels |

Compatibility check names are kept as identifiers, not hosted selectors. All three checks must pass on the exact independently reviewed candidate and then exact main. Do not replace live Goal Map acceptance with a CI pass. Linux coverage, Docker checks, dependency audits and strict Chromium snapshots are preserved.

Use the organization’s shared Linux x64 labels with dedicated, trusted, repo-authorized workers. Ensure Docker and Ubuntu 24.04 Chromium dependencies/fonts for the visual baseline. The workflow installs the browser only in runner temporary storage and does not change host system packages. Automatic execution is limited to main pushes; manually dispatch only a reviewed exact branch from the Actions UI. Git checkout does not persist credentials. Never dispatch untrusted code on persistent runners.

Windows compatibility and Native Golden A are paused, not removed from the product roadmap. Previous commit `7b9bf2d` retains the Windows workflow and Git Bash settings for a reviewed restoration after runner connectivity is stable. No PowerShell execution-policy change, runner deregistration or review-gate bypass. Historical job results remain attached to their own SHA. Use a fresh run on the Linux-only candidate; re-running an old run will keep the old Windows jobs.

See [compatibility](compatibility.md). The [previous policy plan](superpowers/plans/2026-12-11-ci-seven-gates-and-continuation.md) retains historical evidence.
