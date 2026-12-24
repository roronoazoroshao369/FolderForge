/**
 * FolderForge Wave 10 — 1-Click Undo Vault (`src/workspace/undo-vault.ts`).
 *
 * Automatically captures bounded, 0600-protected pre-mutation file snapshots inside
 * `<projectRoot>/.folderforge/undo-vault/` before destructive/mutating operations
 * (`file_write`, `file_edit_block`, `file_patch`, `file_delete`, or explicit operator
 * snapshots) so users on OS-Root (`C:\` / `/`) can restore overwritten or deleted
 * files in a single click.
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { PathPolicy } from '../policy/path-policy.js';

export type UndoSnapshotKind = 'overwrite' | 'delete' | 'created';

export interface UndoSnapshotEntry {
  readonly id: string;
  readonly relativePath: string;
  readonly targetPath: string;
  readonly kind: UndoSnapshotKind;
  readonly tool: string;
  readonly actorId: string;
  readonly createdAt: string;
  readonly byteSize: number;
  readonly sha256?: string | undefined;
  readonly blobFilename?: string | undefined;
  readonly restoredAt?: string | undefined;
}

interface UndoVaultIndexFile {
  schemaVersion: 1;
  updatedAt: string;
  entries: UndoSnapshotEntry[];
}

export interface UndoVaultSummary {
  readonly totalSnapshots: number;
  readonly totalBytes: number;
  readonly maxBytes: number;
  readonly maxEntries: number;
  readonly entries: readonly UndoSnapshotEntry[];
}

const MAX_SINGLE_FILE_BYTES = 16 * 1024 * 1024; // 16 MiB per file cap
const MAX_VAULT_ENTRIES = 50;
const MAX_VAULT_TOTAL_BYTES = 128 * 1024 * 1024; // 128 MiB vault cap
const MAX_SNAPSHOT_AGE_MS = 72 * 60 * 60 * 1000; // 72 hours TTL

const resolvedVaultDirCache = new Map<string, string>();

function vaultDir(projectRoot: string): string {
  const normalizedRoot = resolve(projectRoot);
  const cached = resolvedVaultDirCache.get(normalizedRoot);
  if (cached) return cached;
  const primary = join(normalizedRoot, '.folderforge', 'undo-vault');
  try {
    mkdirSync(primary, { recursive: true, mode: 0o700 });
    resolvedVaultDirCache.set(normalizedRoot, primary);
    return primary;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
      const rootKey = createHash('sha256').update(normalizedRoot).digest('hex').slice(0, 12);
      const fallback = join(homedir(), '.folderforge', 'undo-vault-roots', rootKey);
      mkdirSync(fallback, { recursive: true, mode: 0o700 });
      resolvedVaultDirCache.set(normalizedRoot, fallback);
      return fallback;
    }
    return primary;
  }
}

function vaultBlobsDir(projectRoot: string): string {
  return join(vaultDir(projectRoot), 'blobs');
}

function vaultIndexPath(projectRoot: string): string {
  return join(vaultDir(projectRoot), 'index.json');
}

function toPosixRel(projectRoot: string, targetAbs: string): string {
  const rel = relative(projectRoot, targetAbs);
  if (!rel || isAbsolute(rel) || rel.startsWith('..')) {
    return targetAbs.replaceAll('\\', '/');
  }
  return rel.split(sep).join('/').replaceAll('\\', '/');
}

function isInternalExcludedPath(projectRoot: string, targetAbs: string): boolean {
  const rel = relative(projectRoot, targetAbs).split(sep).join('/').replaceAll('\\', '/');
  if (
    rel === '.folderforge' ||
    rel.startsWith('.folderforge/') ||
    rel === '.git' ||
    rel.startsWith('.git/') ||
    rel.includes('/.git/') ||
    rel.includes('/node_modules/')
  ) {
    return true;
  }
  return false;
}

function writeAtomic0600(filePath: string, data: Buffer | string): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, data, { mode: 0o600 });
    try {
      chmodSync(tmp, 0o600);
    } catch {
      /* Windows ACLs ignore POSIX mode bits */
    }
    renameSync(tmp, filePath);
  } finally {
    if (existsSync(tmp)) {
      rmSync(tmp, { force: true });
    }
  }
}

function loadVaultIndex(projectRoot: string): UndoVaultIndexFile {
  const idxPath = vaultIndexPath(projectRoot);
  if (!existsSync(idxPath)) {
    return { schemaVersion: 1, updatedAt: new Date(0).toISOString(), entries: [] };
  }
  try {
    const parsed = JSON.parse(readFileSync(idxPath, 'utf8')) as Partial<UndoVaultIndexFile>;
    const entries = Array.isArray(parsed.entries)
      ? parsed.entries.filter(
          (item): item is UndoSnapshotEntry =>
            Boolean(item && typeof item === 'object' && typeof item.id === 'string'),
        )
      : [];
    return {
      schemaVersion: 1,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      entries,
    };
  } catch {
    return { schemaVersion: 1, updatedAt: new Date(0).toISOString(), entries: [] };
  }
}

function pruneAndSaveVaultIndex(projectRoot: string, rawEntries: UndoSnapshotEntry[]): UndoSnapshotEntry[] {
  const now = Date.now();
  const blobsRoot = vaultBlobsDir(projectRoot);
  const kept: UndoSnapshotEntry[] = [];
  const droppedBlobs: string[] = [];
  let runningBytes = 0;

  // Sort newest-first so we keep the freshest snapshots within budget
  const sorted = [...rawEntries].sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  for (const entry of sorted) {
    const createdMs = Date.parse(entry.createdAt);
    const expired = Number.isFinite(createdMs) && now - createdMs > MAX_SNAPSHOT_AGE_MS;
    const overCount = kept.length >= MAX_VAULT_ENTRIES;
    const overBytes = runningBytes + entry.byteSize > MAX_VAULT_TOTAL_BYTES;

    if (expired || overCount || overBytes) {
      if (entry.blobFilename) {
        droppedBlobs.push(entry.blobFilename);
      }
      continue;
    }
    kept.push(entry);
    runningBytes += entry.byteSize;
  }

  for (const blobName of droppedBlobs) {
    try {
      rmSync(join(blobsRoot, blobName), { force: true });
    } catch {
      /* ignore best-effort cleanup */
    }
  }

  const payload: UndoVaultIndexFile = {
    schemaVersion: 1,
    updatedAt: new Date(now).toISOString(),
    entries: kept,
  };
  writeAtomic0600(vaultIndexPath(projectRoot), `${JSON.stringify(payload, null, 2)}\n`);
  return kept;
}

/**
 * Captures a pre-mutation snapshot of `targetAbsPath` before an overwrite, patch, or delete.
 * Best-effort and non-throwing when `swallowErrors` is true.
 */
export function captureUndoSnapshot(options: {
  readonly projectRoot: string;
  readonly targetAbsPath: string;
  readonly kind: UndoSnapshotKind;
  readonly tool: string;
  readonly actorId?: string | undefined;
}): UndoSnapshotEntry | null {
  const projectRoot = resolve(options.projectRoot);
  const targetAbs = resolve(options.targetAbsPath);

  if (isInternalExcludedPath(projectRoot, targetAbs)) {
    return null;
  }

  const id = `undo_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
  const nowIso = new Date().toISOString();
  const actorId = options.actorId?.trim() || 'agent';
  const relPath = toPosixRel(projectRoot, targetAbs);

  if (!existsSync(targetAbs)) {
    if (options.kind !== 'created') {
      return null;
    }
    const createdEntry: UndoSnapshotEntry = {
      id,
      relativePath: relPath,
      targetPath: targetAbs,
      kind: 'created',
      tool: options.tool,
      actorId,
      createdAt: nowIso,
      byteSize: 0,
    };
    const index = loadVaultIndex(projectRoot);
    pruneAndSaveVaultIndex(projectRoot, [createdEntry, ...index.entries]);
    return createdEntry;
  }

  const st = lstatSync(targetAbs);
  if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_SINGLE_FILE_BYTES) {
    return null;
  }

  const rawBytes = readFileSync(targetAbs);
  const sha256 = createHash('sha256').update(rawBytes).digest('hex');
  const blobFilename = `${id}.bak`;
  const blobPath = join(vaultBlobsDir(projectRoot), blobFilename);
  writeAtomic0600(blobPath, rawBytes);

  const entry: UndoSnapshotEntry = {
    id,
    relativePath: relPath,
    targetPath: targetAbs,
    kind: options.kind === 'created' ? 'overwrite' : options.kind,
    tool: options.tool,
    actorId,
    createdAt: nowIso,
    byteSize: rawBytes.length,
    sha256,
    blobFilename,
  };

  const index = loadVaultIndex(projectRoot);
  pruneAndSaveVaultIndex(projectRoot, [entry, ...index.entries]);
  return entry;
}

export function listUndoSnapshots(projectRoot: string): UndoVaultSummary {
  const root = resolve(projectRoot);
  const index = loadVaultIndex(root);
  const entries = [...index.entries].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const totalBytes = entries.reduce((sum, item) => sum + item.byteSize, 0);
  return {
    totalSnapshots: entries.length,
    totalBytes,
    maxBytes: MAX_VAULT_TOTAL_BYTES,
    maxEntries: MAX_VAULT_ENTRIES,
    entries,
  };
}

export function restoreUndoSnapshot(options: {
  readonly projectRoot: string;
  readonly snapshotId: string;
  readonly pathPolicy: PathPolicy;
}): {
  readonly ok: boolean;
  readonly action: 'restored_file' | 'removed_created_file';
  readonly entry: UndoSnapshotEntry;
} {
  const root = resolve(options.projectRoot);
  const index = loadVaultIndex(root);
  const idx = index.entries.findIndex((item) => item.id === options.snapshotId.trim());
  if (idx < 0) {
    throw new Error(`Undo snapshot not found: ${options.snapshotId}`);
  }
  const targetEntry = index.entries[idx]!;

  // Re-verify target path against active PathPolicy before writing or unlinking!
  const safeTarget = options.pathPolicy.resolveSafe(targetEntry.targetPath, root);
  if (isInternalExcludedPath(root, safeTarget)) {
    throw new Error('Refusing to restore into protected internal metadata directory.');
  }

  const restoredIso = new Date().toISOString();

  if (targetEntry.kind === 'created') {
    if (existsSync(safeTarget)) {
      const st = lstatSync(safeTarget);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error('Refusing to unlink non-regular file on created-file undo.');
      }
      unlinkSync(safeTarget);
    }
    const updated: UndoSnapshotEntry = { ...targetEntry, restoredAt: restoredIso };
    const nextEntries = [...index.entries];
    nextEntries[idx] = updated;
    pruneAndSaveVaultIndex(root, nextEntries);
    return { ok: true, action: 'removed_created_file', entry: updated };
  }

  if (!targetEntry.blobFilename) {
    throw new Error(`Snapshot ${targetEntry.id} has no stored backup payload.`);
  }
  const blobPath = join(vaultBlobsDir(root), targetEntry.blobFilename);
  if (!existsSync(blobPath)) {
    throw new Error(`Backup blob missing on disk for snapshot ${targetEntry.id}.`);
  }

  const bytes = readFileSync(blobPath);
  if (targetEntry.sha256) {
    const actualSha = createHash('sha256').update(bytes).digest('hex');
    if (actualSha !== targetEntry.sha256) {
      throw new Error(`Backup blob SHA-256 integrity mismatch for snapshot ${targetEntry.id}.`);
    }
  }

  mkdirSync(dirname(safeTarget), { recursive: true });
  const tmpRestore = `${safeTarget}.undo-${process.pid}-${randomUUID()}`;
  try {
    writeFileSync(tmpRestore, bytes, { mode: 0o644 });
    renameSync(tmpRestore, safeTarget);
  } finally {
    if (existsSync(tmpRestore)) {
      rmSync(tmpRestore, { force: true });
    }
  }

  const updated: UndoSnapshotEntry = { ...targetEntry, restoredAt: restoredIso };
  const nextEntries = [...index.entries];
  nextEntries[idx] = updated;
  pruneAndSaveVaultIndex(root, nextEntries);
  return { ok: true, action: 'restored_file', entry: updated };
}
