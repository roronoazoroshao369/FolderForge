# AI Context Docs Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Give AI agents a short, current, test-guarded context set for this repository.

**Architecture:** Four Markdown files under `docs/ai/`, one Vitest drift guard, and a rename that removes case-only collisions.

**Tech Stack:** Markdown, TypeScript, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-26-ai-context-docs-design.md`

## Global Constraints

- Each `docs/ai/*.md` file is at most 200 lines, in English.
- No product behavior changes. No push.
- Run git with `-c core.filemode=false` on Windows.

## Review Focus

- A statement about policy or approval that overstates the protection.
- A recipe that omits a file whose test then fails.
- Renamed documents with broken relative links.
- A test that depends on Windows path separators.
- A test that passes while a tracked case collision remains.

### Task 1: Drift guard

**Files:** Create `tests/unit/ai-docs.test.ts`.

- [ ] Write tests: `maps every src module`, `maps every package`, `references only existing paths`, `keeps each file within 200 lines`, `has no case-only collisions under docs`.
- [ ] Run `npx vitest run tests/unit/ai-docs.test.ts`. Expected: FAIL (docs missing, collisions present).

### Task 2: Remove case collisions

**Files:** Move `docs/ARCHITECTURE.md`, `docs/TOOLS.md` into `docs/audit/`; modify `docs/README.md`.

- [ ] Move with content taken from `HEAD`, restore the lowercase files, fix relative links.
- [ ] Run `npm run docs:check`. Expected: PASS.

### Task 3: Context set

**Files:** Create `docs/ai/{README,architecture,extending,invariants}.md`; modify `AGENTS.md`, `docs/README.md`.

- [ ] Write the four files and the pointers.
- [ ] Run `npx vitest run tests/unit/ai-docs.test.ts`. Expected: PASS.

### Task 4: Verify

- [ ] Follow the "add a tool" recipe with a throwaway tool; confirm the named tests fail and pass as written; discard it.
- [ ] Run `npm run typecheck`, `npm run lint`, `npm run architecture:check`, `npm run docs:check`, `npm test`.
