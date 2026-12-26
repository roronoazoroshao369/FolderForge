# AI context docs: design

Status: approved in conversation on 2026-12-26. Base: `110951c`.

## Intent

An AI agent opening this repository should find the current code map, the rules that
must not break, and the recipe for extending it, without reading dated handoffs,
audits or the changelog.

## Goals

- One entry point, `docs/ai/README.md`, linked from `AGENTS.md`.
- Every `src/` module and `packages/` workspace appears in the map.
- Recipes for adding a tool, child adapter, preset, CLI command and Mission Control screen.
- Drift is caught by the normal test run.
- Remove the case-only filename collisions under `docs/`.

## Non-goals

- Rewriting or deleting existing documentation.
- Changing product behavior.
- Fixing the `Start-FolderForge.sh` and `start-folderforge.sh` collision.
- Pushing the branch or opening a pull request.

## Approaches

| Approach | Trade-off | Decision |
| --- | --- | --- |
| A. Short AI doc set beside existing docs | Fast, low risk; old docs remain | Chosen |
| B. Rewrite all of `docs/` | Cleanest; large and breaks links | Rejected |
| C. Patch the architecture file only | Cheap; no extension guidance | Rejected |

## Design

- `docs/ai/README.md`: summary, commands, task routing table.
- `docs/ai/architecture.md`: entry points, request pipeline, module map.
- `docs/ai/extending.md`: recipes with exact files and verification commands.
- `docs/ai/invariants.md`: security invariants and known traps.
- Each file is at most 200 lines, in English, with facts read from source at the base commit.
- `tests/unit/ai-docs.test.ts`: module coverage, referenced paths exist, line budget,
  no tracked paths under `docs/` that differ only by case.
- Move `docs/ARCHITECTURE.md` to `docs/audit/ARCHITECTURE_BASELINE.md` and
  `docs/TOOLS.md` to `docs/audit/TOOL_SURFACE_BASELINE.md`, fixing their links.

The builder may choose section order and wording inside these constraints.
