# CI acceptance policy

**Proposed cutover, 2026-12-12 ICT:** The primary CI covers Linux and Windows x64 only; macOS is no longer an automatic or manual lane. Release, publication, deployment and separate validation workflows are unchanged.

| Check name | Runner labels |
| --- | --- |
| ubuntu-latest / Node 22 | self-hosted, linux, x64, org-ci-linux |
| ubuntu-latest / Node 24 | Same Linux runner labels |
| windows-latest / Node 22 | self-hosted, windows, x64, windows-latest |
| windows-latest / Node 24 | Same Windows runner labels |
| Pinned Chromium visual baseline and responsive layout | Same Linux runner labels |
| Native Golden A browser repair and screenshot integrity | Same Windows runner labels |

Compatibility check names are retained, not used as hosted selectors. All six checks must pass on the exact reviewed candidate and then exact main. A missing, queued or runnerless job is not a pass. Linux coverage, Docker checks, dependency audits, Windows regressions and both strict browser gates remain.

Use dedicated workers and confirm they are reachable by the private FolderForge repository. Scope organization runner groups to this repository. Configure the labels above, Git, Docker on Linux, Ubuntu 24.04 system libraries and fonts for the Linux visual baseline, and sufficient memory and local browser sandbox support on Windows. The workflow installs Chromium in runner temp storage without changing host system packages. On Windows the run steps use Git for Windows Bash; no PowerShell execution-policy change is required.

Automatic execution is limited to pushes to main. Dispatch only the exact reviewed branch from the Actions UI. Never dispatch unreviewed or untrusted code on persistent workers. Each job also validates the private repository identity and checkout does not persist credentials. Do not rerun a historic attempt to validate the new routing. Verify assignment and all six results on a fresh run. No runner access, billing or organization settings are changed by this file.

See [compatibility](compatibility.md). The [previous policy plan](superpowers/plans/2026-12-11-ci-seven-gates-and-continuation.md) retains the seven-check rollout and historical evidence.
