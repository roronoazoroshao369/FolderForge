# Managed recursive directory copy Implementation Plan

> For agentic workers: REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox syntax for tracking.

**Goal:** Add fail-closed descriptor-backed recursive directory copy for managed Linux x64/arm64 workspaces.

**Architecture:** Extend WorkspaceRootHandle with a synchronous tree-copy operation anchored to the held root descriptor. Reuse the existing managed file_copy broker checks and outcome-uncertain contract; keep unmanaged legacy behavior unchanged and fail closed for unsupported managed platforms.

**Tech Stack:** Node.js fs descriptors, TypeScript, Vitest.

**Spec:** docs/superpowers/specs/2026-12-09-managed-recursive-directory-copy-design.md

## Global Constraints

- Preserve P0 Free/Unlimited and all existing owner grants, path policy, audit, cancellation, and hard denials.
- Managed support remains Linux x64/arm64 only; unsupported managed platforms fail closed, never use pathname fallback.
- Source and destination parents must exist; destination directory must be absent.
- Only same-device directories and single-link regular files are supported; reject symlinks and special entries.
- Stream files; no arbitrary count/size/total-byte quota.
- No automatic rollback or cleanup by a mutable path after mutation starts.
- Do not claim same-UID namespace isolation, atomic namespace CAS, real-host qualification, or C0 closure.

## Review Focus

- Directory swapped or replaced between preflight and copy; identity mismatch must fail closed or produce an uncertain outcome after mutation.
- Competing destination creation at mkdir and destination-root replacement between mkdir and first descriptor open; never clobber or copy into the replacement.
- Source file mutation during streaming; verify pinned identity/version and withhold success.
- Denied paths, hardlinks, symlinks, special files, and `st_dev` changes at nested levels. No safe nested mount fixture is available here; same-device bind mounts remain unqualified.
- Deep/large trees; avoid recursive JS call-stack dependence and artificial entry/byte ceilings.
- Unsupported managed platform; return an explicit not-started error, while unmanaged legacy copy remains compatible.

---

### Task 1: Managed descriptor-backed directory tree copy

**Files:**
- Modify: src/workspace/workspace-root-handle.ts
- Modify: src/tools/file-tools.ts
- Test: tests/integration/managed-fd-file-read.test.ts
- Modify: docs/security.md and the file_copy tool description

**Interfaces:**
- Add WorkspaceRootHandle.copyDirectoryTree(sourcePath: string, destinationPath: string, validatePath: (path: string) => void, markStarted: () => void): boolean.
- Return true after copying a directory; return false without mutation when the source is a regular file so the existing regular-file copy path can run unchanged. Reject all other source types.
- The method owns and closes every temporary descriptor. The caller remains responsible for the before/after live attachment checks and converting any post-mutation exception to outcome_uncertain.

- [x] Step 1: Add failing managed directory-copy tests. Cover nested files, an empty directory, a binary file larger than 2,000,000 bytes, a deep tree, mode preservation, source preservation, and descriptor cleanup. Add negative tests for destination overlap/existence, missing parents, symlinks, hardlinks, special files, denied paths, and unsupported managed platforms (no pathname fallback). Inject a competing destination at mkdir, a destination-root replacement between mkdir and descriptor open, a source replacement between preflight and copy, a source mutation during streaming, and a partial destination write; assert no clobber, no cpSync fallback, fail-closed or outcome_uncertain behavior, and no FD leak.
- [x] Step 2: Run RED. Command: npm run test -- --run tests/integration/managed-fd-file-read.test.ts --reporter=dot. RED evidence: managed directory source was rejected, unsupported managed platform reached legacy pathname copy, and the injected collision/source-replacement/partial-write/source-mutation cases failed. A later destination-root replacement-between-mkdir-and-open regression also failed before the post-mkdir identity snapshot was added. The existing nested .env case now correctly fails at path-policy preflight.
- [x] Step 3: Implement the root-handle tree traversal. Preflight the source tree through held descriptors before destination mutation; then traverse iteratively, verify each directory/file identity, create destination directories/files exclusively beneath held parents, stream regular-file bytes, and finalize ordinary mode bits. Reject an existing destination directory even when overwrite is requested.
- [x] Step 4: Wire the managed handler. Try descriptor-backed directory copy before the existing regular-file copy path; keep regular-file semantics unchanged. Revalidate the live attachment after the synchronous copy. Convert any exception after the first mutation to the existing generic WORKSPACE_COPY_OUTCOME_UNCERTAIN result.
- [x] Step 5: Verify GREEN. Re-run the focused managed FD suite and the ordinary file-ops integration suite. Expected: all existing and new tests pass; no descriptor leak.
- [x] Step 6: Run project checks. Commands: npm run typecheck; npm run lint; npm run architecture:check; npm run docs:check; git diff --check; npm run test -- --reporter=dot --maxWorkers=2. Record exact counts and exit codes.
- [ ] Step 7: Push, draft PR, exact-head CI and independent review. PR #283 is OPEN/DRAFT; exact-head CI #48263307381 passed 8/8 on head 937fc00. Internal review is not independent approval. Keep draft and do not merge without the project's actual independent review gate.
