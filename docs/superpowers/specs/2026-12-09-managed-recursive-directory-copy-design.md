# Managed recursive directory copy — design

**Date:** 2026-12-09
**Goal:** Enable managed Linux workspaces to recursively copy a directory tree without falling back to pathname-based copy operations.

## Intent

The existing managed file_copy path safely streams one regular file through held source and destination descriptors. It rejects directory sources, while legacy/unmanaged mode already supports recursive directory copy. This increment closes that capability gap for managed Linux x64/arm64 without weakening the existing workspace grant, path policy, or descriptor checks.

## Approaches

1. **Reuse cpSync after path-policy preflight.** Rejected: a pathname walk followed by cpSync re-resolves mutable names and cannot preserve the managed descriptor authority already used for regular files.
2. **Extend the existing workspace-root handle with descriptor-anchored tree traversal.** Selected: reuse the root grant, /proc/self/fd identity checks, O_NOFOLLOW, single-link regular-file rule, streaming copy, and uncertain-outcome contract. No new native dependency or second filesystem engine.
3. **Keep managed directory copy unavailable.** Safest but leaves a named UA-002 acceptance gap despite the existing primitives. Retain fail-closed refusal if the selected implementation cannot preserve the stated constraints.

## Design

- Applies only when a managed workspace attachment is present on supported Linux x64/arm64. Unmanaged legacy behavior remains unchanged. A managed attachment on an unsupported platform fails closed with an explicit unsupported result; it must never fall through to pathname-based copy.
- Copy a directory into a new destination directory whose parent already exists. Existing destination directories are rejected even with overwrite=true; no merge or recursive replacement semantics are introduced. Existing regular-file overwrite behavior remains unchanged.
- Traverse source directories through held directory descriptors anchored beneath the held workspace root. Reject symlinks, special entries, cross-device entries, hard-linked regular files, denied paths, unsafe path segments, and source/destination overlap.
- Preflight the complete source tree before creating the destination root. Revalidate entries during the copy pass to detect changes after preflight.
- Create directories exclusively and initially private; create files exclusively and stream bytes with the existing bounded buffer. Preserve ordinary permission bits only; do not preserve setuid/setgid/sticky bits, ownership, ACLs, or timestamps.
- Preserve empty directories. Do not impose file-count, tree-size, or total-byte quotas. Real filesystem, memory, descriptor, and disk limits remain ordinary resource constraints.
- No pathname fallback, blind retry, or name-based rollback. If an error occurs after the first destination mutation, return execution=outcome_uncertain and withhold success data.
- Revalidate the live workspace attachment and held root before and after the synchronous operation. This is not an OS sandbox or atomic namespace CAS against a hostile same-UID process.

## Goals / non-goals

**Goals:** managed recursive copy of safe same-device trees; regular-file streaming; grant/path-policy enforcement; no clobber on destination collision; safe partial-failure reporting; FD cleanup.

**Non-goals:** managed move/rename, overwrite/merge of existing directory trees, missing destination-parent creation, cross-device copy, symlink preservation, special-file copy, same-UID namespace-race elimination, real-host/C0 qualification, or external-client acceptance.

## Acceptance evidence

- Managed Linux tests copy nested files, binary files larger than the text-read bound, and empty directories; source remains unchanged; ordinary modes are preserved; FD count returns to baseline.
- Symlink, hardlink, special-entry, denied-path, overlapping destination, existing destination, and missing-parent cases fail closed without creating the destination.
- A collision at exclusive destination creation is not overwritten; replacement between mkdir and first descriptor open is detected against the post-mkdir identity snapshot.
- Managed copy never calls cpSync; unsupported managed platforms fail closed with execution=not_started.
- Partial write or post-mutation authority failure returns outcome_uncertain, with no success data and no blind cleanup; all descriptors close.
- Existing managed regular-file copy and unmanaged recursive-copy behavior remain green.
- Focused tests, full suite, build, typecheck, lint, architecture, docs, and diff checks pass.

## Risks retained

- Same-UID namespace races are narrowed by descriptor rechecks and a post-mkdir identity snapshot but are not eliminated; replacement before the first snapshot remains possible. This increment must not claim atomic CAS or OS isolation.
- Cross-device entries are rejected by `st_dev`; same-device bind mounts are not excluded. No safe nested mount fixture was available for end-to-end verification.
- Managed file_move remains explicitly unsupported.
- Real-host writer fencing, off-host recovery, and operational C0 remain HOLD under #118.
