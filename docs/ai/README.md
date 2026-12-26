# AI context: start here

FolderForge (`@musashishao/folderforge`) is a local-first MCP server and CLI that turns a
project folder into a governed workspace for AI coding agents. TypeScript, ESM, Node 22+.

This folder is the current-state guide. Dated files under `docs/audit/`, `docs/status/`,
`docs/handoffs/`, `docs/continuation/` and `docs/HANDOFF.md` are history. Read them only
when you need the reason behind a past decision. Where prose and code disagree, code wins.

## Read what your task needs

| Task | Read |
| --- | --- |
| Find where something lives | [architecture.md](architecture.md) |
| Add a tool, adapter, preset, CLI command or screen | [extending.md](extending.md) |
| Touch policy, paths, commands, auth or state | [invariants.md](invariants.md) |
| Working rules, git flow, definition of done | [AGENTS.md](../../AGENTS.md) |
| Run the server or connect a client | [README.md](../../README.md) |
| Operate a specific feature | [Documentation index](../README.md) |

## Commands

```bash
npm ci --ignore-scripts
npm run build              # adapter-godot, Mission Control (if installed), tsc, assets
npm run dev -- --project . --stdio
npx vitest run tests/unit/schema-lock.test.ts     # one test file
npm run verify             # typecheck, lint, architecture check, all tests
npm run docs:check         # Markdown links, anchors, headings, fences
```

`npm test` runs `npm run build` first through `pretest`. `npx vitest run <file>` does not,
so rebuild yourself when a test loads `dist/`.

Mission Control has its own dependencies. Without them the build skips it silently:

```bash
npm --prefix packages/mission-control install
npm run build:mission-control
```

## Five facts that prevent most mistakes

1. Every native tool is frozen in `src/tools/schema-lock.ts`. A new tool fails CI until
   it is listed there.
2. Path checks are not automatic. A handler that takes a path must resolve it itself.
3. Only `shell_exec` and `process_start` get the destructive-command filter.
4. A tool without an explicit risk and without an entry in `src/policy/risk.ts` is `MEDIUM`,
   which runs without approval in `safe` and `dev`.
5. Keep tool counts out of prose. Read them from the registry.

## Keeping this folder true

`tests/unit/ai-docs.test.ts` fails when a new `src/` or `packages/` directory is missing
from the map, a referenced path disappears, a file passes 200 lines, or two files under
`docs/` differ only by case. It cannot tell whether a sentence is still accurate, so
update these pages in the same change that alters the behavior.
