# AI context: start here

FolderForge (`@musashishao/folderforge`) is a local-first MCP server and CLI that turns a
project folder into a governed workspace for AI coding agents. TypeScript and ESM.
Use Node 22 or 24 for the [supported matrix](../compatibility.md).

This folder is the current-state guide. Dated files under `docs/audit/`, `docs/status/`,
`docs/handoffs/`, `docs/continuation/` and `docs/HANDOFF.md` are history. Read them only
when you need the reason behind a past decision. Where prose and code disagree, code wins.

## Current handoff

**2026-12-29 · Windows · Node 26.14.0 · npm 11.21.3.** The Git installation guide
and GitHub release candidate build on `main` at `ee772123`. Start with `git status -sb`,
`git worktree list` and [the source quick start](../../README.md#from-source).

### What changed

- Git checkout setup in `scripts/setup.mjs`, English and Vietnamese onboarding, changelog and package metadata. PASS on a separate Windows clone with cached dependencies: `node scripts/setup.mjs`, then `node scripts/smoke-stdio.mjs` (Unicode file read). PASS: visual guide tests below plus release-integrity and release-preflight (35 tests).
- BLOCKED pending exact-commit CI. Check the self-hosted `org-ci-linux` runner and all jobs on the merged SHA before pushing an annotated tag per [release procedure](../releasing.md). GitHub only. Preserve other worktrees and local Dependabot recovery refs under `refs/backup/20261229/`.

- Visual guide refresh in `README.md`, `HUONG_DAN_CHAY_TOAN_TAP.md`, `docs/mission-control.md`, `docs/images/`, `package.json` and this file. Playwright captured the local dashboard on a readonly fixture at 1440 and 390 px. No pipeline or Fleet provisioning was run.

Baseline at `86032393`

- `README.md`, `AGENTS.md` and this guide now route a new agent to the smoke and next task.
  `.gitignore`, `.dockerignore` and `package.json` exclude local state and environment files.
  Git retains `.env.example`. See `tests/unit/gitignore.test.ts` for regression checks.
- `src/doctor/index.ts` quotes Windows batch probes. `src/operator/trusted-host-store.ts`
  avoids an infinite Windows directory walk on first use. POSIX parent sync and
  owner checks remain mandatory. `packages/mission-control/index.html` uses local fonts.
- Lint fixes in `src/adapters/child-mcp/registry.ts`, `src/server/transports/http.ts`
  and `src/tunnels/tunnel-providers.ts` preserve transport and filtering behavior.
  MCP tests now check the [wire response](architecture.md#request-pipeline).

### Visual guide checks

PASS from the root (161 Markdown files, Unicode read, 21 tests). Reproduce with `npm run docs:check`, `npm run smoke:stdio` and `npm exec --offline -- vitest run tests/unit/readme-owner-onboarding.test.ts tests/unit/ai-docs.test.ts tests/unit/mission-control-dist.test.ts tests/unit/package-compatibility.test.ts`.

PASS: `npm pack --dry-run --ignore-scripts --offline --json` included the Vietnamese guide and all four images. Full verification was not repeated for this documentation change.

### Baseline evidence

Commands below ran from the root. The two `npm ci` commands used the offline cache
with `--ignore-scripts --no-audit --no-fund --offline`.

| Status | Observation |
| --- | --- |
| PASS | `npm run build` produced `dist/main.js` and the SPA. `node dist/main.js --version` matched the package. |
| PASS | `npm run smoke:stdio` read a Unicode file. `npm run smoke:http` checked 401, authenticated reads and a structured command failure. |
| PASS | `node dist/main.js doctor --project <fixture> --json` exited 0. Adding `--config <fixture>/missing.yaml` for a nonexistent file exited 2. `node dist/main.js --stdio --http` exited 1. |
| PASS | A separate SDK client ran the README's readonly stdio command. It read a sample, denied `.env.local` and reported a missing file. |
| PASS | `npm run typecheck`, `npm run lint` (4 errors before), `npm run architecture:check` (200 files, no cycles or violations), `npm run docs:check` (161 files). |
| PASS | Independent read-only walkthrough found the entry point, smoke, outstanding work and acceptance checks. |
| PASS | Detached copy with the local changes built and passed `npm run smoke:stdio`. `npm pack --dry-run --ignore-scripts --offline --json` excluded exactly the three empty nested probes added for this test (449 → 446 paths). |
| PASS | Local Playwright probe on cached Chromium 159 at 1280×900 and 390×844. Audit loading, empty, simulated 503, filter and details worked. External stylesheet requests fell from three to zero per viewport across three loads. |
| PASS | The focused command below passed in the detached copy (127 passed, 3 skipped). The first-use storage regression timed out before the fix and passed afterward, including wrong-owner rejection. |
| FAIL | Nine selected Vitest files on `78555687` had 10 failures. After fixes, 71 passed, 5 shell tests failed, 1 skipped. The three doctor and two MCP failures cleared. |
| FAIL | `npm run verify` with `npm_config_offline=true` finished in 629 s. Vitest reported 3,021 passed, 148 failed and 345 skipped across 343 files. The original full run stalled during first-use storage setup, so the full failure set cannot be attributed to the baseline. |
| BLOCKED | `git fetch --prune origin` and `git ls-remote --heads origin` exited 128. Direct GitHub inspection found `main` and five Dependabot branches. No PR or merge. |
| NOT TESTED | Required Linux Node 22/24 CI, pinned pixel comparisons, a Docker image build, production services and release. |

<details>
<summary>Reproduce the focused run after building (one command from the root)</summary>

```bash
npm exec --offline -- vitest run tests/unit/ai-docs.test.ts tests/unit/readme-owner-onboarding.test.ts tests/unit/gitignore.test.ts tests/unit/mission-control-dist.test.ts tests/unit/doctor.test.ts tests/unit/doctor-launcher-file.test.ts tests/unit/tunnel-providers.test.ts tests/unit/unlimited-concurrent-ai.test.ts tests/unit/schema-lock.test.ts tests/unit/child-mcp-http-client.test.ts tests/integration/dashboard-trusted-host-consent.test.ts tests/unit/package-compatibility.test.ts tests/unit/policy-pipeline.test.ts
```

</details>

### Next work and risks

- **P1 · Windows shell.** Run `npx vitest run tests/unit/config-shell-fallback.test.ts tests/unit/process-spawn-error.test.ts`.
  Start at `src/core/shell.ts` and `src/managers/process-manager.ts`. Separate POSIX fixture
  assumptions from Windows PATH lookup. Require both suites on Windows and Linux.
  Preserve an installed shell, handle stale configuration, and verify one exit notification,
  real output and non-consuming `peek`. Keep platform security checks intact.
- **P1 · Release identity.** The configured `origin` was unavailable. Check GitHub directly. The release identity assertion in `tests/unit/npm-trusted-publisher-identity.test.ts`
  also names a different owner from `package.json`. Verify the trusted publishing configuration
  before any release. Leave the pre-existing `refs/heads/docs/ai-context` and
  `refs/heads/feat/session-workspaces` worktrees intact. The latter has uncommitted work.
  Inspect [Windows filename and mode differences](invariants.md#traps) before staging.
- **P1 · Host permissions.** `tests/integration/dashboard-trusted-host-consent.test.ts`
  now completes on Windows. `tests/integration/ssh-one-click-fleet.test.ts` and
  `tests/unit/trusted-host-store.test.ts` still report SSH root and scope failures.
  Check fixture paths and OS permission semantics on Linux and Windows before
  claiming support. Never relax the owner checks to get a green run.
- **P2 · CLI startup.** In the isolated checkout, different argument tests hit the
  2 s process limit in `tests/unit/cli-and-doctor-regression.test.ts`. Four direct
  probes returned the expected errors in 1.78–2.00 s. Profile startup on an idle
  supported host before changing either the imports or the timeout.
- **P2 · Other suite failures.** Triage the remaining groups separately, including
  isolation, tunnels, release provenance and the missing `listenUrl` helper in
  `tests/unit/multiproject-gateway.test.ts`. Reproduce each on a supported runtime
  before changing product behavior. Keep the full verification gate open.

## Read what your task needs

| Task | Read |
| --- | --- |
| Find where something lives | [architecture.md](architecture.md) |
| Add a tool, adapter, preset, CLI command or screen | [extending.md](extending.md) |
| Touch policy, paths, commands, auth or state | [invariants.md](invariants.md) |
| Working rules, git flow, definition of done | [AGENTS.md](../../AGENTS.md) |
| Run the server or connect a client | [README.md](../../README.md) |
| Operate a specific feature | [Documentation index](../README.md) |

## Verification from the repository root

After [installing and building](../../README.md#from-source), choose the checks for your change.
In PowerShell use `npm.cmd` or `npx.cmd` if script execution is restricted.

| Command | Expected result |
| --- | --- |
| `npm run smoke:stdio` | Client initializes, discovers and calls `file_read`. Missing worktree checks pass. |
| `npm run smoke:http` | Loopback fixture rejects an unauthenticated call with 401 and accepts valid credentials. |
| `npx vitest run tests/unit/ai-docs.test.ts` | Source map, paths, handoff and size checks pass. |
| `npm run docs:check` | Markdown and package version checks pass. |
| `npm run verify` | Typecheck, lint, architecture and `npm test` all pass. Stops at the first failed stage. |

`npm test` rebuilds through `pretest`. Direct Vitest runs skip that step. Rebuild if a
test loads `dist/`. Both smokes use temporary projects. HTTP also runs process fixtures.
Keep signed URLs and `.folderforge/` private. The one-click launcher provisions Fleet
with broad host access, so use the stdio smoke for routine onboarding.

## Five facts that prevent most mistakes

1. Every native tool is frozen in `src/tools/schema-lock.ts`. A new tool fails CI until
   it is listed there.
2. Path checks are not automatic. A handler that takes a path must resolve it itself.
3. Only `shell_exec` and `process_start` get the destructive-command filter.
4. A tool with neither an explicit risk nor a `src/policy/risk.ts` entry defaults to `MEDIUM`.
   In `safe` and `dev` it normally runs without approval. Check explicit deny and
   approval rules in the [policy decision order](invariants.md#policy-decision-order).
5. Keep tool counts out of prose. Read them from the registry.

## Keeping this folder true

`tests/unit/ai-docs.test.ts` fails when a new `src/` or `packages/` directory is missing
from the map, a referenced path disappears, a file passes 200 lines, or two files under
`docs/` differ only by case. It cannot tell whether a sentence is still accurate, so
update these pages in the same change that alters the behavior.
