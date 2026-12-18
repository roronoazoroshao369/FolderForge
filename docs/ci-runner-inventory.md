# Actions inventory and no-additional-spend transition

Audited source: private main `c8b04cd7cd1bb02e7713828cc8be4c6ec7cfa733`, 2026-12-13 ICT.
Ten workflows, 19 job definitions, 20 jobs after expanding Node 22/24.
This describes the **original** configuration first. Only three workflows
change in this proposal; check the exact deployed SHA before using it.

**Legend:** S = self-hosted Linux x64 (`self-hosted, linux, x64, org-ci-linux`);
H = GitHub-hosted `ubuntu-latest`; H24 = GitHub-hosted `ubuntu-24.04`.
D = manual `workflow_dispatch`. Cache means Actions storage, not local npm
scratch. Exposure: M = private hosted minutes; C = cache; A = Actions artifact
storage; E = separate external effects. A dash means no such Actions item.
Required means [repository policy](ci-policy.md), **not** proven branch
protection. The main API reported protection off and no contexts; detailed
protection and ruleset reads returned 403. Effective enforcement is unverified.

| File under `.github/workflows/` | Trigger | Job name (ID if unnamed) | Runner | Cache | Artifact and retention | Exposure | Gate |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `ci.yml` | push main; D | Pinned Chromium visual baseline and responsive layout | S | npm | actual + diff PNG on failure, 14d | C A | Required |
| `ci.yml` | push main; D | ubuntu-latest / Node 22 | S | npm | seven evidence groups below, 14d | C A | Required |
| `ci.yml` | push main; D | ubuntu-latest / Node 24 | S | npm | – | C | Required |
| `owner-consent-visual.yml` | PR → main (F); D | Real Chromium Fleet consent UI | H | npm | – | M C | Scoped, applicable |
| `vscode-remote-ssh.yml` | PR → main (V+); push main (V); D | Verified remote UI, security contract and installable VSIX | H | npm | verified VSIX, 14d | M C A | Scoped, applicable |
| `dot-g2-two-managed-roots-validation.yml` | push `validation/dot-g2-two-roots-20261210` | two-root-ipc | H24 | off | – | M | Dedicated validation |
| `dot-ua021-native-validation.yml` | push `validation/dot-ua021-native-20261209` | Godot 4.7.2 private Xvfb tile motion | H24 | off | – | M | Dedicated validation |
| `dot-ua021-native-validation.yml` | same branch only | Same-session Godot SDK receipt (disposable private container) | H24 | off | – | M | Dedicated validation |
| `mission-control-pages.yml` | push main `src/dashboard/static/**`; D | Deploy dashboard to Cloudflare Pages | H | – | – | M E | Deploy only |
| `production-soak.yml` | D (ref) | prepare | H | – | – | M | Optional soak |
| `production-soak.yml` | D (ref) | segment-1, segment-2, segment-3, segment-4 | H | off | one resumable segment each, 7d | M A | Optional soak |
| `production-soak.yml` | D (ref) | complete | H | off | final soak evidence, 30d | M A | Optional soak |
| `publish-npm.yml` | D (tag) | publish | H | off | npm release bundle 30d; release attachments + attestations | M A E | Publish only; exact tag CI |
| `release.yml` | push tag `v*.*.*`; D (tag) | publish-github-release | H | auto¹ | release assets incl. VSIX, not Actions uploads | M E | Release only; exact tag CI |
| `ssh-operator-feasibility.yml` | push `feat/ssh-verified-one-click-trusted-host`; D | Real OpenSSH UID and lease gate | H | npm | – | M C | Separate feasibility |
| `ssh-operator-feasibility.yml` | same branch; D | SSH helper unit contract | H | npm | – | M C | Separate feasibility |
| `ssh-operator-feasibility.yml` | same branch; D | Real Chromium browser invitation and cookie handoff | H | npm | – | M C | Separate feasibility |

¹ No explicit cache selector in `release.yml`. The pinned
[setup-node action](https://github.com/actions/setup-node/blob/949feb2413d6458794dcd2491c4babbbce0c15c1/action.yml)
supports automatic npm caching when declared by the package. No package
manager declaration here; recheck the release tag for possible C exposure.

## Exact prior path coverage

* **F**: `tests/visual/spa-visual.test.ts`, `packages/mission-control/src/screens/Fleet.tsx`,
  `src/dashboard/server.ts`, `.github/workflows/owner-consent-visual.yml`.
* **V**: `packages/vscode-remote-ssh/**`, `packages/mission-control/src/screens/Fleet.tsx`,
  `src/operator/ssh-dashboard-launcher.ts`, `src/operator/ssh-browser-channel.ts`,
  `src/operator/ssh-local-bridge.ts`, `src/operator/ssh-session-broker.ts`,
  `src/dashboard/ssh-operator-session.ts`, `.github/workflows/vscode-remote-ssh.yml`,
  `.github/workflows/release.yml`.
* **V+**: V plus `tests/unit/vscode-remote-ssh-bridge.test.ts`,
  `tests/unit/vscode-remote-ssh-runtime.test.ts`, `tests/unit/ssh-dashboard-launcher.test.ts`,
  `tests/integration/ssh-local-bridge.test.ts`, `tests/integration/dashboard-ssh-session.test.ts`,
  `tests/integration/ssh-one-click-fleet.test.ts`, `tests/acceptance/ssh-browser-handoff.test.ts`.

On the original definitions, both the Fleet hotfix and the product match
F and V+. A PR would run **both** hosted checks; a main push would repeat V
alongside the three core jobs. Neither neutral branch push alone matches any
selector. Updating a workflow does not repair old refs or re-runs.

## Proposed routing

* Keep the three S jobs on main pushes and reviewed branch dispatches. Require
  both scoped checks manually on every reviewed PR head, VS Code also on
  every exact integrated main, with the same names and test commands. No
  automatic PR job on a persistent worker. Both scoped jobs need dedicated
  disposable workers (S + `folderforge-disposable`). This is an operational
  transition, **not** an assertion that dispatch fulfills any PR-event rules.
  Verify external review, branch protections, run-to-PR association and runner
  controls in the [activation checklist](ci-policy.md) before switching.
* All three workflows disable setup-node caching explicitly. They keep
  actual local reports and VSIX verification, with no Actions uploads. For
  private repositories, [GitHub billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions)
  separates hosted compute from cache and artifact allowances. These jobs
  avoid those meters by construction, not by assuming spare quota. Check VPS
  capacity, existing storage, egress, isolation and every other triggered
  workflow separately; no cloud, billing or runner setting is adjusted here.
* Do not use any of the seven untouched workflows as a free substitute.
  They require hosted-only validation, system packages, long-lived
  artifacts, release privileges or external services. A static-site change,
  matching branch, tag or manual request still needs its own cost and
  authorization check. Do not trigger a paid legacy workflow for bootstrap.

## Private evidence

Provision only approved local persistent storage **outside** the checkout
and runner temp. Set `FF_CI_EVIDENCE_DIR` to a dedicated existing absolute
directory, owned by the runner account with mode 0700, no links or unrelated
files. For disposable jobs provide a private per-job mount and a trusted
operator collector outside the VM. No shared host home, writable cross-job
mount or access to older jobs. A trusted collector must verify and retrieve
the actual files before teardown; a log digest is not a copy.

For all workflows the normal setting is the **Actions repository variable**
`FF_CI_EVIDENCE_DIR`. A service variable of that same name is not sufficient:
an unset Actions variable is expanded to an empty string in the capture steps.
For the seven Linux Node 22 compatibility receipts only, an operator can instead
set **`FF_CI_RUNNER_EVIDENCE_DIR` in the trusted runner service environment**
before the job starts. Do not set it via a build step. Both values, if present,
must match. The visual failure and disposable VSIX collectors still require
the Actions variable. An ephemeral runner needs a persistent, isolated mount
and external retrieval even when the service variable is used.

After trusted checkout, before Node setup, the Node 22 preflight validates the
provisioned directory without creating or retaining anything. It checks the
storage bounds and emits only a binding digest of path, device and inode.
Each capture revalidates that binding and all original producer, file and
retention conditions. A missing directory, conflicting settings or a later
redirect fails the job. A failed preflight blocks setup and collection; after
a successful preflight the seven capture steps still run on producer failure.
Preflight does not reserve space, verify external
retention, or count as a receipt. Correct the runner provisioning before
initiating a new authorized run; do not use a temp path or retry blindly.

The Linux helper uses allowlisted producer outputs: audit durability, evidence
integrity, child MCP, third-party MCP, runtime soak smoke (chain plus summary),
soak volume, governance, failure-only visual PNGs and the verified VSIX. It
records `<SHA>-<run>-<attempt>-<scope>/manifest.json` plus original file bytes;
verify SHA-256, sizes and the corresponding workflow/job/attempt logs. A
failure receipt diagnoses the run; it does not make that run green. No
receipt is a signature. Retain actual files privately for the 14-day window
before controlled rotation or approved archival; never expose raw reports
or screenshots in a public log.

Limits per spool: 16 MiB per file, 64 MiB of inputs per capture, 256 MiB
total including manifests, 256 captures. A missing or malformed path, a
missing required output, a duplicate receipt, a previous incomplete capture,
a full spool or an entry at least 14 days old blocks collection. The helper
does **not** expire or remove files. Owner-managed collection and rotation
are prerequisites, not actions performed by the workflow. If retrieval,
retention, quota or isolation is unavailable, keep delivery on hold.
