import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, existsSync, fsyncSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync,
  readFileSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { hasCurrentToolSurface, operatorStateOutsideProjects, scopeDigest, workspaceFingerprint, type ConsentIdentity, type FleetProfileTuple } from './trusted-host-scope.js';

export interface TrustedHostIntent {
  schemaVersion: 1;
  requestId: string;
  instanceId: string;
  tuple: FleetProfileTuple;
  identity: ConsentIdentity;
  scopeHash: string;
  expectedInstanceRevision: string;
  requestedBy: string;
  createdAt: number;
  expiresAt: number;
  consumedAt?: number;
}

export interface TrustedHostGrant {
  schemaVersion: 1;
  requestId: string;
  instanceId: string;
  scopeHash: string;
  identity: ConsentIdentity;
  tuple: FleetProfileTuple;
  approvedAt: number;
}

const PRIVATE_DIR = 0o700;
const PRIVATE_FILE = 0o600;
const REQUEST_RE = /^req_[a-zA-Z0-9_-]{3,72}$/;
const SCOPE_RE = /^[a-f0-9]{64}$/;
const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const O_DIRECTORY = constants.O_DIRECTORY ?? 0;

function hasUnsafePosixMode(mode: number): boolean {
  // Windows libuv synthesizes 0o666/0o777 on NTFS; per-user AppData ACLs govern access there.
  return process.platform !== 'win32' && (mode & 0o077) !== 0;
}

function assertPrivateDir(path: string, uid: number): void {
  const st = lstatSync(path);
  if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== uid || hasUnsafePosixMode(st.mode)) {
    throw new Error('INVALID_OPERATOR_DIRECTORY');
  }
}

function openPrivateFile(path: string, uid: number): number {
  let lst;
  try {
    lst = lstatSync(path, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw error;
    throw new Error('INVALID_OPERATOR_FILE');
  }
  if (!lst.isFile() || lst.isSymbolicLink()) {
    throw new Error('INVALID_OPERATOR_FILE');
  }
  const fd = openSync(path, constants.O_RDONLY | O_NOFOLLOW);
  const st = fstatSync(fd, { bigint: true });
  const inodeMismatch = lst.ino > 0n && st.ino > 0n && (lst.ino !== st.ino || lst.dev !== st.dev);
  if (!st.isFile() || Number(st.uid) !== uid || st.nlink !== 1n || hasUnsafePosixMode(Number(st.mode)) || inodeMismatch) {
    closeSync(fd);
    throw new Error('INVALID_OPERATOR_FILE');
  }
  return fd;
}

function readPrivateJson<T>(path: string, uid: number): T {
  const fd = openPrivateFile(path, uid);
  try {
    const raw = readFileSync(fd, { encoding: 'utf8' });
    if (raw.length > 32_768) throw new Error('INVALID_OPERATOR_FILE');
    return JSON.parse(raw) as T;
  } finally { closeSync(fd); }
}

function syncDirectory(path: string): void {
  // Windows Node runtime cannot open/fsync a directory handle (EPERM/EISDIR).
  // Do not suppress directory sync errors on Linux or macOS.
  if (process.platform === 'win32') return;
  const fd = openSync(path, constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function entryExists(path: string): boolean {
  try { lstatSync(path); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function renameWithWindowsRetry(source: string, destination: string): void {
  if (process.platform !== 'win32') {
    renameSync(source, destination);
    return;
  }
  const waitBuf = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(source, destination);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 4 || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw error;
      Atomics.wait(waitBuf, 0, 0, 15 * (attempt + 1));
    }
  }
}

function putPrivateFile(path: string, text: string, uid: number, exclusive: boolean, stagingRoot: string): void {
  // Staging in the private operator root keeps incomplete temporary records
  // outside pending/grants/revocations inventory scans after a process crash.
  const dest = join(stagingRoot, `.${basename(path)}.${randomUUID()}.tmp`);
  const fd = openSync(dest, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW, PRIVATE_FILE);
  try {
    try {
      const st = fstatSync(fd);
      if (st.uid !== uid || !st.isFile() || st.nlink !== 1 || hasUnsafePosixMode(st.mode)) {
        throw new Error('INVALID_OPERATOR_FILE');
      }
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    if (exclusive) {
      // Atomic no-overwrite publication retains replay protection. If a crash
      // leaves both names linked, the nlink=1 read guard denies authority.
      try {
        linkSync(dest, path);
        unlinkSync(dest);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (process.platform === 'win32' && (code === 'ENOSYS' || code === 'EPERM')) {
          const exclFd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW, PRIVATE_FILE);
          try {
            writeFileSync(exclFd, text);
            fsyncSync(exclFd);
          } finally { closeSync(exclFd); }
          unlinkSync(dest);
        } else {
          throw error;
        }
      }
    } else {
      renameWithWindowsRetry(dest, path);
    }
    syncDirectory(stagingRoot);
    if (dirname(path) !== stagingRoot) syncDirectory(dirname(path));
  } finally {
    if (entryExists(dest)) unlinkSync(dest);
  }
}

/** Host-owned, owner-only storage. Never expose these records over Dashboard or MCP. */
export class TrustedHostStore {
  private readonly root: string;
  private readonly uid: number;
  private readonly now: () => number;

  constructor(input: { operatorRoot: string; currentUid: number; now: () => number }) {
    if (!Number.isSafeInteger(input.currentUid) || input.currentUid < 0) {
      throw new Error('INVALID_OPERATOR_IDENTITY');
    }
    this.root = resolve(input.operatorRoot);
    this.uid = input.currentUid;
    this.now = input.now;
    if (!existsSync(this.root)) {
      const created = mkdirSync(this.root, { recursive: true, mode: PRIVATE_DIR });
      // Windows skips directory fsync. Its mkdir result may also be namespaced,
      // so comparing it to ordinary parent paths can never reach the first mkdir.
      if (created && process.platform !== 'win32') {
        for (let path = this.root; ;) {
          const parent = dirname(path);
          if (parent === path) throw new Error('INVALID_OPERATOR_DIRECTORY');
          syncDirectory(parent);
          if (path === created) break;
          path = parent;
        }
      }
    }
    assertPrivateDir(this.root, this.uid);
    for (const d of ['pending', 'grants', 'revocations']) {
      const path = join(this.root, d);
      if (!existsSync(path)) {
        mkdirSync(path, { mode: PRIVATE_DIR });
        syncDirectory(this.root);
      }
      assertPrivateDir(path, this.uid);
    }
  }

  /** Refuse attaching a project with access to the owner-only authority store. */
  assertWorkspaceOutsideStore(root: string): void {
    if (!operatorStateOutsideProjects(this.root, [root])) throw new Error('CONSENT_WORKSPACE_STORE_OVERLAP');
  }

  getOrCreateInstallationId(): string {
    const file = join(this.root, 'installation.json');
    if (!existsSync(file)) {
      putPrivateFile(file, JSON.stringify({ installationId: randomUUID() }), this.uid, true, this.root);
    }
    const record = readPrivateJson<{ installationId: string }>(file, this.uid);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(record.installationId)) {
      throw new Error('INVALID_OPERATOR_INSTALLATION_ID');
    }
    return record.installationId;
  }

  private requestFile(requestId: string): string {
    if (!REQUEST_RE.test(requestId)) throw new Error('INVALID_CONSENT_REQUEST_ID');
    return join(this.root, 'pending', `${requestId}.json`);
  }

  private grantFile(scopeHash: string): string {
    if (!SCOPE_RE.test(scopeHash)) throw new Error('INVALID_CONSENT_SCOPE');
    return join(this.root, 'grants', `${scopeHash}.json`);
  }

  private revocationFile(identity: ConsentIdentity): string {
    const key = createHash('sha256').update(JSON.stringify([
      identity.installationId, identity.serviceUid, identity.instanceId,
    ])).digest('hex');
    return join(this.root, 'revocations', `${key}.json`);
  }

  createPending(intent: TrustedHostIntent): void {
    if (intent.schemaVersion !== 1 || intent.instanceId !== intent.identity.instanceId ||
        !hasCurrentToolSurface(intent.tuple, intent.identity) ||
        intent.scopeHash !== scopeDigest(intent.tuple, intent.identity) ||
        intent.consumedAt !== undefined || intent.expiresAt <= this.now() ||
        intent.expiresAt - intent.createdAt > 600_000 || intent.createdAt > this.now() ||
        !intent.expectedInstanceRevision || !intent.requestedBy) {
      throw new Error('INVALID_CONSENT_INTENT');
    }
    const path = this.requestFile(intent.requestId);
    putPrivateFile(path, JSON.stringify(intent), this.uid, true, this.root);
  }

  readPending(requestId: string): TrustedHostIntent | null {
    const path = this.requestFile(requestId);
    if (!existsSync(path)) return null;
    const value = readPrivateJson<TrustedHostIntent>(path, this.uid);
    if (value.schemaVersion !== 1 || value.requestId !== requestId ||
        value.consumedAt !== undefined || value.expiresAt <= this.now() ||
        !hasCurrentToolSurface(value.tuple, value.identity) ||
        value.scopeHash !== scopeDigest(value.tuple, value.identity)) return null;
    return value;
  }

  readIntentRecord(requestId: string): TrustedHostIntent | null {
    const path = this.requestFile(requestId);
    if (!existsSync(path)) return null;
    const record = readPrivateJson<TrustedHostIntent>(path, this.uid);
    if (record.schemaVersion !== 1 || record.requestId !== requestId ||
        record.scopeHash !== scopeDigest(record.tuple, record.identity)) {
      throw new Error('INVALID_CONSENT_INTENT');
    }
    return record;
  }

  findPendingByInstance(instanceId: string): TrustedHostIntent | null {
    for (const name of readdirSync(join(this.root, 'pending')).sort()) {
      if (!/^req_[A-Za-z0-9_-]{3,72}\.json$/.test(name)) {
        throw new Error('INVALID_OPERATOR_FILE');
      }
      const request = this.readPending(name.slice(0, -5));
      if (request?.instanceId === instanceId) return request;
    }
    return null;
  }

  cancelPending(requestId: string): void {
    const pending = this.readPending(requestId);
    if (!pending) throw new Error('CONSENT_REQUEST_UNAVAILABLE');
    putPrivateFile(this.requestFile(requestId), JSON.stringify({ ...pending, consumedAt: this.now() }), this.uid, false, this.root);
  }

  consumeLocalApproval(requestId: string, expectedDigest: string): TrustedHostGrant {
    const pending = this.readPending(requestId);
    if (!pending) throw new Error('CONSENT_REQUEST_UNAVAILABLE');
    if (pending.scopeHash !== expectedDigest) throw new Error('CONSENT_SCOPE_MISMATCH');
    if (this.currentRevocationGeneration(pending.identity) !== pending.identity.revocationGeneration) {
      throw new Error('CONSENT_REVOKED');
    }
    if (pending.identity.workspaceFingerprint !== undefined) {
      try {
        if (workspaceFingerprint(pending.identity.workspaceRealpath) !== pending.identity.workspaceFingerprint) {
          throw new Error('CONSENT_WORKSPACE_CHANGED');
        }
      } catch {
        throw new Error('CONSENT_WORKSPACE_CHANGED');
      }
    }
    const grant: TrustedHostGrant = {
      schemaVersion: 1, requestId, instanceId: pending.instanceId,
      scopeHash: pending.scopeHash, identity: pending.identity, tuple: pending.tuple, approvedAt: this.now(),
    };
    // Fail closed on repeat approval, even if the pending file was not marked due to a crash.
    const path = this.grantFile(grant.scopeHash);
    putPrivateFile(path, JSON.stringify(grant), this.uid, true, this.root);
    putPrivateFile(this.requestFile(requestId), JSON.stringify({ ...pending, consumedAt: this.now() }), this.uid, false, this.root);
    if (this.currentRevocationGeneration(pending.identity) !== pending.identity.revocationGeneration) {
      throw new Error('CONSENT_REVOKED');
    }
    return grant;
  }

  validateGrant(identity: ConsentIdentity, tuple: FleetProfileTuple): boolean {
    if ((identity.authMode === 'none' && identity.allowPublicNoAuth !== true) || !hasCurrentToolSurface(tuple, identity) ||
        this.currentRevocationGeneration(identity) !== identity.revocationGeneration) return false;
    const grant = this.readGrantByScope(scopeDigest(tuple, identity));
    return grant !== null && grant.instanceId === identity.instanceId;
  }

  currentRevocationGeneration(identity: ConsentIdentity): number {
    const path = this.revocationFile(identity);
    if (entryExists(`${path}.lock`)) throw new Error('CONSENT_REVOCATION_BUSY');
    const generation = this.readRevocationGeneration(path);
    if (entryExists(`${path}.lock`)) throw new Error('CONSENT_REVOCATION_BUSY');
    return generation;
  }

  private readRevocationGeneration(path: string): number {
    if (!entryExists(path)) return 0;
    const stored = readPrivateJson<{ generation: number }>(path, this.uid);
    if (!Number.isSafeInteger(stored.generation) || stored.generation < 0) throw new Error('INVALID_REVOCATION_RECORD');
    return stored.generation;
  }

  readGrantByScope(scopeHash: string): TrustedHostGrant | null {
    const path = this.grantFile(scopeHash);
    if (!existsSync(path)) return null;
    const grant = readPrivateJson<TrustedHostGrant>(path, this.uid);
    if (grant.schemaVersion !== 1 || grant.scopeHash !== scopeHash ||
        grant.instanceId !== grant.identity.instanceId || typeof grant.requestId !== 'string' || !REQUEST_RE.test(grant.requestId) ||
        scopeDigest(grant.tuple, grant.identity) !== scopeHash ||
        this.currentRevocationGeneration(grant.identity) !== grant.identity.revocationGeneration) return null;
    return grant;
  }

  revoke(identity: ConsentIdentity): void {
    this.advanceRevocation(identity, false);
  }

  /** Fence a reattachment to the exact generation invalidated by this
   * operation. Never let it adopt a later, independently revoked generation. */
  revokeForReattachment(identity: ConsentIdentity): number {
    return this.advanceRevocation(identity, true);
  }

  private advanceRevocation(identity: ConsentIdentity, requireExactGeneration: boolean): number {
    if (!Number.isSafeInteger(identity.revocationGeneration) || identity.revocationGeneration < 0 ||
        identity.revocationGeneration === Number.MAX_SAFE_INTEGER) throw new Error('INVALID_REVOCATION_GENERATION');
    const path = this.revocationFile(identity);
    const lock = `${path}.lock`;
    let fd: number;
    try {
      fd = openSync(lock, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW, PRIVATE_FILE);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('CONSENT_REVOCATION_BUSY');
      throw error;
    }
    let closed = false;
    const closeLockFd = (): void => {
      if (!closed) {
        closed = true;
        closeSync(fd);
      }
    };
    try {
      const ownedLock = fstatSync(fd, { bigint: true });
      if (!ownedLock.isFile() || Number(ownedLock.uid) !== this.uid || ownedLock.nlink !== 1n ||
          hasUnsafePosixMode(Number(ownedLock.mode))) throw new Error('INVALID_OPERATOR_FILE');
      const unlock = () => {
        const currentLock = lstatSync(lock, { bigint: true });
        const inodeChanged = ownedLock.ino > 0n && currentLock.ino > 0n &&
          (currentLock.dev !== ownedLock.dev || currentLock.ino !== ownedLock.ino);
        if (inodeChanged) throw new Error('CONSENT_REVOCATION_BUSY');
        // Close descriptor before unlink so Windows never sees DELETE_PENDING/EPERM.
        closeLockFd();
        unlinkSync(lock);
        syncDirectory(dirname(path));
      };
      writeFileSync(fd, String(process.pid));
      fsyncSync(fd);
      syncDirectory(dirname(path));
      const stored = this.readRevocationGeneration(path);
      if (requireExactGeneration && stored !== identity.revocationGeneration) {
        // No mutation occurred; this ordinary CAS conflict is safe to unlock.
        unlock();
        throw new Error('CONSENT_REVOKED');
      }
      const generation = Math.max(identity.revocationGeneration, stored) + 1;
      if (!Number.isSafeInteger(generation)) throw new Error('INVALID_REVOCATION_GENERATION');
      putPrivateFile(path, JSON.stringify({ generation, revokedAt: this.now() }), this.uid, false, this.root);
      unlock();
      return generation;
    } finally {
      // Failed/interrupted revocations retain the lock, denying authority until
      // an owner repairs the ambiguous state. Never steal a lock on timeout.
      closeLockFd();
    }
  }
}
