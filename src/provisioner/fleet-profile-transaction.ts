import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, existsSync, fsyncSync, fstatSync, lstatSync, mkdirSync,
  openSync, readFileSync, renameSync, unlinkSync, writeSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { FleetInstance } from './fleet-manager.js';
import type { FleetProfileTuple } from '../operator/trusted-host-scope.js';

type Phase = 'PREPARED' | 'COMMITTED';
type FaultPhase = 'prepared' | 'yaml-renamed' | 'state-renamed' | 'committed';

interface ProfileJournal {
  schemaVersion: 1;
  phase: Phase;
  instanceId: string;
  yamlPath: string;
  beforeYaml: string;
  afterYaml: string;
  beforeState: string;
  afterState: string;
  checksums: [string, string, string, string];
  approvedDigest: string;
}

interface FleetState {
  schemaVersion: 1;
  instances: FleetInstance[];
}

/** Protected one-step upgrade: no separate auth/profile write may be visible
 * outside the crash-recoverable YAML + Fleet JSON transaction. The raw token
 * exists only in the generated 0600 YAML and, transiently, the 0600 journal. */
export interface FleetTokenUpgrade {
  token: string;
  tokenSha256: string;
  renderYaml: (instance: FleetInstance, credential: string) => string;
}

function sha(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

/** Windows Node does not provide directory fsync (EPERM). File fsync and the
 * exclusive lock still apply there, but crash/power-loss durability is NOT
 * claimed: Trusted Host operator grants are explicitly unsupported on Windows.
 * Never suppress a directory durability error on qualified macOS/Linux.
 */
const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;

export function supportsDirectoryFsync(platform: string): boolean {
  return platform !== 'win32';
}

function hasUnsafePosixMode(mode: number): boolean {
  return process.platform !== 'win32' && (mode & 0o077) !== 0;
}

function syncDir(directory: string): void {
  if (!supportsDirectoryFsync(process.platform)) return;
  const fd = openSync(directory, constants.O_RDONLY | O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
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

function safeRead(path: string): string {
  let lst;
  try {
    lst = lstatSync(path, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw error;
    throw new Error('UNTRUSTED_FLEET_PROFILE_FILE');
  }
  if (!lst.isFile() || lst.isSymbolicLink()) {
    throw new Error('UNTRUSTED_FLEET_PROFILE_FILE');
  }
  const fd = openSync(path, constants.O_RDONLY | O_NOFOLLOW);
  try {
    const stat = fstatSync(fd, { bigint: true });
    const inodeMismatch = lst.ino > 0n && stat.ino > 0n && (lst.ino !== stat.ino || lst.dev !== stat.dev);
    if (!stat.isFile() || stat.nlink !== 1n || hasUnsafePosixMode(Number(stat.mode)) || inodeMismatch ||
        (typeof process.getuid === 'function' && Number(stat.uid) !== process.getuid())) {
      throw new Error('UNTRUSTED_FLEET_PROFILE_FILE');
    }
    return readFileSync(fd, 'utf8');
  } finally { closeSync(fd); }
}

function durableWrite(path: string, content: string): void {
  const dir = dirname(path);
  // Existing symlinks must not be followed or considered a valid file.
  if (existsSync(path)) safeRead(path);
  const temp = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW, 0o600);
  try {
    writeSync(fd, content);
    fsyncSync(fd);
  } finally { closeSync(fd); }
  syncDir(dir);
  renameWithWindowsRetry(temp, path);
  syncDir(dir);
}

function updateYaml(oldYaml: string, tuple: FleetProfileTuple): string {
  // Preserve static API keys, OAuth settings and tunnel secrets byte-for-byte.
  const policy = /^ {2}defaultMode: (?:"[^"\n]*"|[^\n]*)$/gm;
  const terminal = /^ {4}requireInDanger: (?:true|false)$/gm;
  const marker = '# Fleet-managed terminal execution profile';
  const policies = [...oldYaml.matchAll(policy)];
  const terminals = [...oldYaml.matchAll(terminal)];
  const markers = oldYaml.split(marker).length - 1;
  if (policies.length !== 1 || markers > 1 || terminals.length > 1) {
    throw new Error('UNMANAGED_FLEET_YAML');
  }

  let yaml = oldYaml;
  if (markers === 0) {
    // Legacy FolderForge-generated Fleet YAML (before the terminal stanza)
    // is safe to migrate during this *already authorized, journaled* write.
    // Never claim custom YAML or pre-existing terminal/sandbox settings.
    const generated = oldYaml.startsWith(
      '# Generated by the FolderForge fleet provisioner. May contain static credential material.\n',
    );
    if (!generated || terminals.length !== 0 ||
        /^\s*(?:terminal|sandbox|requireInDanger)\s*:/m.test(oldYaml)) {
      throw new Error('UNMANAGED_FLEET_YAML');
    }
    yaml = oldYaml.trimEnd() + '\n\n' + [
      marker,
      'terminal:',
      '  sandbox:',
      '    mode: process',
      '    requireInDanger: true', // fail closed until the signed tuple is applied below
      '',
    ].join('\n');
  } else if (terminals.length !== 1) {
    throw new Error('UNMANAGED_FLEET_YAML');
  }

  // This function runs only after the exact-instance grant is validated
  // under the Fleet writer lock. No permission is inferred from a YAML marker.
  return yaml.replace(policy, '  defaultMode: ' + JSON.stringify(tuple.policyMode))
    .replace(terminal, '    requireInDanger: ' + (tuple.terminalExecution === 'trusted-host' ? 'false' : 'true'));
}

/**
 * Two-file profile writes are never filesystem-atomic. The PREPARED journal
 * rolls back, COMMITTED journal rolls forward; no Fleet start may occur
 * until recovery has completed. This utility is fail-closed on ambiguity.
 */
export class FleetProfileTransaction {
  private readonly folder: string;
  private readonly stateFile: string;
  private readonly journalFile: string;
  private readonly lockFile: string;
  private readonly authorize: (instanceId: string, tuple: FleetProfileTuple, digest: string) => void;
  private readonly onPhase: ((name: FaultPhase) => void) | undefined;
  private lockHeld = false;

  /** True only while this transaction holds the synchronous writer lock. */
  get mutationLockHeld(): boolean { return this.lockHeld; }

  constructor(options: {
    root: string;
    authorize: (instanceId: string, tuple: FleetProfileTuple, digest: string) => void;
    onPhase?: (name: FaultPhase) => void;
  }) {
    this.folder = resolve(options.root, '.folderforge');
    this.stateFile = join(this.folder, 'fleet.json');
    this.journalFile = join(this.folder, 'fleet-profile.journal');
    this.lockFile = join(this.folder, 'fleet-profile.lock');
    this.authorize = options.authorize;
    this.onPhase = options.onPhase;
  }

  /** Recover a lock only if the sole recorded OS process no longer exists.
   * A distinct O_EXCL recovery guard fences competing rescuers. An ambiguous
   * PID, ownership, inode or guard state fails closed; never steal a live lock.
   */
  private reclaimDeadOwnerLock(): void {
    const guard = `${this.lockFile}.reclaim`;
    let recoveryFd: number;
    try {
      recoveryFd = openSync(guard, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW, 0o600);
    } catch { throw new Error('FLEET_PROFILE_BUSY'); }
    try {
      let before;
      try { before = lstatSync(this.lockFile, { bigint: true }); } catch { return; }
      if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || hasUnsafePosixMode(Number(before.mode)) ||
          (typeof process.getuid === 'function' && Number(before.uid) !== process.getuid())) {
        throw new Error('LOCK_RECOVERY_REQUIRED');
      }
      const pid = Number(safeRead(this.lockFile).trim());
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('LOCK_RECOVERY_REQUIRED');
      let dead = false;
      try { process.kill(pid, 0); } catch (error) {
        dead = (error as NodeJS.ErrnoException).code === 'ESRCH';
      }
      if (!dead) throw new Error('FLEET_PROFILE_BUSY');
      const after = lstatSync(this.lockFile, { bigint: true });
      const inodeChanged = before.ino > 0n && after.ino > 0n && (before.ino !== after.ino || before.dev !== after.dev);
      if (inodeChanged) throw new Error('LOCK_RECOVERY_REQUIRED');
      const stale = `${this.lockFile}.abandoned.${randomUUID()}`;
      renameWithWindowsRetry(this.lockFile, stale);
      syncDir(this.folder);
      unlinkSync(stale);
      syncDir(this.folder);
    } finally {
      closeSync(recoveryFd);
      unlinkSync(guard);
      syncDir(this.folder);
    }
  }

  private withLock<T>(fn: () => T, allowReclaim = true): T {
    mkdirSync(this.folder, { recursive: true, mode: 0o700 });
    let fd: number;
    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW;
    try {
      fd = openSync(this.lockFile, flags, 0o600);
    } catch (error) {
      if (!allowReclaim || (error as NodeJS.ErrnoException).code !== 'EEXIST') throw new Error('FLEET_PROFILE_BUSY');
      this.reclaimDeadOwnerLock();
      try { fd = openSync(this.lockFile, flags, 0o600); }
      catch { throw new Error('FLEET_PROFILE_BUSY'); }
    }
    try {
      writeSync(fd, String(process.pid));
      fsyncSync(fd);
      syncDir(this.folder);
      this.lockHeld = true;
      return fn();
    } finally {
      this.lockHeld = false;
      closeSync(fd);
      unlinkSync(this.lockFile);
      syncDir(this.folder);
    }
  }

  private parseJournal(): ProfileJournal {
    let j: ProfileJournal;
    try {
      j = JSON.parse(safeRead(this.journalFile)) as ProfileJournal;
      if (j.schemaVersion !== 1 || !['PREPARED', 'COMMITTED'].includes(j.phase) ||
          !/^flt_[a-f0-9]{8}$/.test(j.instanceId) ||
          j.yamlPath !== join(this.folder, 'fleet', `${j.instanceId}.yaml`) ||
          !Array.isArray(j.checksums) || j.checksums.length !== 4 ||
          [j.beforeYaml, j.afterYaml, j.beforeState, j.afterState].some((v, i) => sha(v) !== j.checksums[i])) {
        throw new Error('BAD_JOURNAL');
      }
      const before = JSON.parse(j.beforeState) as FleetState;
      const after = JSON.parse(j.afterState) as FleetState;
      if (before.schemaVersion !== 1 || after.schemaVersion !== 1 ||
          !before.instances.some((r) => r.id === j.instanceId) ||
          !after.instances.some((r) => r.id === j.instanceId)) throw new Error('BAD_JOURNAL_STATE');
    } catch {
      throw new Error('RECOVERY_REQUIRED');
    }
    return j;
  }

  private recoverLocked(): void {
    if (!lstatSync(this.journalFile, { throwIfNoEntry: false })) return;
    const j = this.parseJournal();
    const currentYaml = safeRead(j.yamlPath);
    const currentState = safeRead(this.stateFile);
    if (![sha(j.beforeYaml), sha(j.afterYaml)].includes(sha(currentYaml)) ||
        ![sha(j.beforeState), sha(j.afterState)].includes(sha(currentState))) {
      throw new Error('RECOVERY_REQUIRED');
    }
    const targetYaml = j.phase === 'COMMITTED' ? j.afterYaml : j.beforeYaml;
    const targetState = j.phase === 'COMMITTED' ? j.afterState : j.beforeState;
    if (currentYaml !== targetYaml) durableWrite(j.yamlPath, targetYaml);
    if (currentState !== targetState) durableWrite(this.stateFile, targetState);
    if (safeRead(j.yamlPath) !== targetYaml || safeRead(this.stateFile) !== targetState) {
      throw new Error('RECOVERY_REQUIRED');
    }
    unlinkSync(this.journalFile);
    syncDir(this.folder);
  }

  /** Share the exclusive Fleet writer lock with legacy mutators.
   * Never let a direct preset/policy/terminal write race a profile journal
   * before PREPARED exists or after COMMITTED cleanup.
   */
  runGuardedMutation<T>(action: () => T): T {
    return this.withLock(() => {
      this.recoverLocked();
      return action();
    });
  }

  /** Observe under the shared writer lock without touching a pending journal,
   * reclaiming a lock, or writing any inventory/configuration files. */
  readInventoryForPassiveReload<T>(observe: (raw: string | undefined) => T): T {
    return this.withLock(() => {
      if (lstatSync(`${this.lockFile}.reclaim`, { throwIfNoEntry: false })) {
        throw new Error('FLEET_PROFILE_BUSY');
      }
      if (lstatSync(this.journalFile, { throwIfNoEntry: false })) throw new Error('RECOVERY_REQUIRED');
      let raw: string | undefined;
      try { raw = safeRead(this.stateFile); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      return observe(raw);
    }, false);
  }

  recoverBeforeReadOrStart(): void {
    if (!lstatSync(this.journalFile, { throwIfNoEntry: false })) return;
    this.withLock(() => this.recoverLocked());
  }

  /**
   * Server-private workspace reattachment primitive. `prepare` must check
   * owner authority, directory identity and stopped executors. Deferred grant
   * issuance runs only after a permanent legacy-startup fence is durable.
   * Recovery of Fleet JSON/YAML never rolls back that fence or a revocation.
   */
  commitReattachment(
    instanceId: string,
    expectedInventory: string,
    prepare: (record: FleetInstance, beforeYaml: string, instances: readonly FleetInstance[]) => {
      updated: FleetInstance; afterYaml: string; approvedDigest: string | (() => string);
      fenceBefore?: FleetInstance;
    },
  ): FleetInstance {
    return this.withLock(() => {
      this.recoverLocked();
      if (!/^flt_[a-f0-9]{8}$/.test(instanceId)) throw new Error('INVALID_FLEET_ID');
      const beforeState = safeRead(this.stateFile);
      const state = JSON.parse(beforeState) as FleetState;
      if (state.schemaVersion !== 1 || !Array.isArray(state.instances)) throw new Error('INVALID_FLEET_STATE');
      if (JSON.stringify(state.instances) !== expectedInventory) throw new Error('FLEET_INVENTORY_STALE_WRITER');
      const matches = state.instances.filter(record => record.id === instanceId);
      if (matches.length !== 1) throw new Error('INVALID_FLEET_REATTACHMENT');
      const yamlPath = join(this.folder, 'fleet', `${instanceId}.yaml`);
      const beforeYaml = safeRead(yamlPath);
      // Keep the parsed state private so a callback can never mutate a sibling.
      const inventory = structuredClone(state.instances);
      const { updated, afterYaml, approvedDigest, fenceBefore } = prepare(structuredClone(matches[0]!), beforeYaml, inventory);
      const deferredApproval = typeof approvedDigest === 'function';
      if (!updated || updated.id !== instanceId || typeof afterYaml !== 'string' || !afterYaml ||
          (!deferredApproval && (typeof approvedDigest !== 'string' || !approvedDigest)) ||
          JSON.stringify(inventory) !== expectedInventory || deferredApproval !== (fenceBefore !== undefined) ||
          ((fenceBefore || matches[0]!.workspaceReattached) && updated.workspaceReattached !== true) ||
          (fenceBefore && JSON.stringify(fenceBefore) !== JSON.stringify({ ...matches[0], workspaceReattached: true }))) {
        throw new Error('INVALID_FLEET_REATTACHMENT');
      }
      // Detect noncooperating mutations that occurred while preparing consent.
      // This is not an OS-level fence against arbitrary same-UID writers.
      if (safeRead(this.stateFile) !== beforeState || safeRead(yamlPath) !== beforeYaml) {
        throw new Error('FLEET_INVENTORY_STALE_WRITER');
      }
      const committed = structuredClone(updated);
      const afterState = JSON.stringify({
        ...state,
        instances: state.instances.map(record => record.id === instanceId ? committed : record),
      }, null, 2);
      let journalBeforeState = beforeState;
      if (fenceBefore) {
        journalBeforeState = JSON.stringify({
          ...state,
          instances: state.instances.map(record => record.id === instanceId ? fenceBefore : record),
        }, null, 2);
        durableWrite(this.stateFile, journalBeforeState);
        if (safeRead(this.stateFile) !== journalBeforeState || safeRead(yamlPath) !== beforeYaml) {
          throw new Error('FLEET_INVENTORY_STALE_WRITER');
        }
      }
      const digest = typeof approvedDigest === 'function' ? approvedDigest() : approvedDigest;
      if (typeof digest !== 'string' || !digest) throw new Error('INVALID_FLEET_REATTACHMENT');
      if (safeRead(this.stateFile) !== journalBeforeState || safeRead(yamlPath) !== beforeYaml) {
        throw new Error('FLEET_INVENTORY_STALE_WRITER');
      }
      this.writeJournaled({ instanceId, yamlPath, beforeYaml, afterYaml, beforeState: journalBeforeState, afterState, approvedDigest: digest });
      return committed;
    });
  }

  /** Change only the loopback port. This operation cannot issue, replace or
   * upgrade an operator grant. The caller checks the exact generated config,
   * signed owner and quiescence synchronously under the same writer lock. */
  commitPort(
    instanceId: string, expectedInventory: string, expectedPort: number, port: number, updatedAt: string,
    verify: (record: FleetInstance, yaml: string) => boolean,
  ): FleetInstance {
    return this.runGuardedMutation(() => {
      if (!/^flt_[a-f0-9]{8}$/.test(instanceId)) throw new Error('INVALID_FLEET_ID');
      if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('INVALID_FLEET_PORT');
      const beforeState = safeRead(this.stateFile);
      const state = JSON.parse(beforeState) as FleetState;
      if (state.schemaVersion !== 1 || !Array.isArray(state.instances) ||
          JSON.stringify(state.instances) !== expectedInventory) throw new Error('FLEET_INVENTORY_STALE_WRITER');
      const matches = state.instances.filter(row => row.id === instanceId);
      const record = matches[0];
      if (!record || matches.length !== 1 || record.port !== expectedPort) throw new Error('FLEET_INVENTORY_STALE_WRITER');
      if (state.instances.some(row => row.id !== instanceId && row.port === port)) throw new Error('FLEET_PORT_BUSY');
      const yamlPath = join(this.folder, 'fleet', instanceId + '.yaml');
      const beforeYaml = safeRead(yamlPath);
      const binding = /^ {4}port: [0-9]+$/gm;
      if (beforeYaml.match(binding)?.length !== 1 || !beforeYaml.includes('    port: ' + expectedPort + '\n')) {
        throw new Error('UNMANAGED_FLEET_YAML');
      }
      if (verify(structuredClone(record), beforeYaml) !== true) throw new Error('FLEET_PORT_REFUSED');
      if (safeRead(this.stateFile) !== beforeState || safeRead(yamlPath) !== beforeYaml) {
        throw new Error('FLEET_INVENTORY_STALE_WRITER');
      }
      const updated = { ...record, port, updatedAt };
      const afterYaml = beforeYaml.replace(binding, '    port: ' + port);
      const afterState = JSON.stringify({ ...state,
        instances: state.instances.map(row => row.id === instanceId ? updated : row),
      }, null, 2);
      // Audit identity of this approved port request only, not a profile grant.
      const approvedDigest = sha(JSON.stringify(['fleet-port', instanceId, expectedPort, port]));
      try {
        this.writeJournaled({ instanceId, yamlPath, beforeYaml, afterYaml, beforeState, afterState, approvedDigest });
      } catch {
        // Settle under the lock before reporting failure. PREPARED rolls back;
        // an interrupted COMMITTED cleanup must not falsely report a rollback.
        this.recoverLocked();
        if (safeRead(this.stateFile) !== afterState || safeRead(yamlPath) !== afterYaml) {
          throw new Error('FLEET_PORT_WRITE_FAILED');
        }
      }
      return updated;
    });
  }

  private writeJournaled(input: Omit<ProfileJournal, 'schemaVersion' | 'phase' | 'checksums'>): void {
    const { yamlPath, beforeYaml, afterYaml, beforeState, afterState } = input;
    const journal: ProfileJournal = {
      ...input, schemaVersion: 1, phase: 'PREPARED',
      checksums: [sha(beforeYaml), sha(afterYaml), sha(beforeState), sha(afterState)],
    };
    durableWrite(this.journalFile, JSON.stringify(journal));
    this.onPhase?.('prepared');
    durableWrite(yamlPath, afterYaml);
    this.onPhase?.('yaml-renamed');
    durableWrite(this.stateFile, afterState);
    this.onPhase?.('state-renamed');
    durableWrite(this.journalFile, JSON.stringify({ ...journal, phase: 'COMMITTED' }));
    this.onPhase?.('committed');
    if (safeRead(yamlPath) !== afterYaml || safeRead(this.stateFile) !== afterState) {
      throw new Error('RECOVERY_REQUIRED');
    }
    unlinkSync(this.journalFile);
    syncDir(this.folder);
  }

  commit(instanceId: string, tuple: FleetProfileTuple, approvedDigest: string, tokenUpgrade?: FleetTokenUpgrade): FleetInstance {
    return this.withLock(() => {
      this.recoverLocked();
      // Authorization must be verified under the write lock, not before.
      this.authorize(instanceId, tuple, approvedDigest);
      if (!/^flt_[a-f0-9]{8}$/.test(instanceId)) throw new Error('INVALID_FLEET_ID');
      if (!['sandbox-required', 'trusted-host'].includes(tuple.terminalExecution)) throw new Error('INVALID_FLEET_PROFILE');
      const yamlPath = join(this.folder, 'fleet', `${instanceId}.yaml`);
      const beforeYaml = safeRead(yamlPath);
      const beforeState = safeRead(this.stateFile);
      const state = JSON.parse(beforeState) as FleetState;
      if (state.schemaVersion !== 1 || !Array.isArray(state.instances)) throw new Error('INVALID_FLEET_STATE');
      const record = state.instances.find((r) => r.id === instanceId);
      if (!record) throw new Error('UNKNOWN_FLEET_INSTANCE');
      if (tokenUpgrade) {
        if (record.authMode !== 'none' ||
            !/^[A-Za-z0-9_-]{43}$/.test(tokenUpgrade.token) ||
            !/^[0-9a-f]{64}$/.test(tokenUpgrade.tokenSha256) ||
            sha(tokenUpgrade.token) !== tokenUpgrade.tokenSha256) {
          throw new Error('INVALID_FLEET_TOKEN_UPGRADE');
        }
      } else if (tuple.terminalExecution === 'trusted-host' && record.authMode === 'none' && record.allowPublicNoAuth !== true) {
        throw new Error('TRUSTED_HOST_AUTH_REQUIRED');
      }
      const updated: FleetInstance = {
        ...record, ...tuple,
        ...(tokenUpgrade
          ? { authMode: 'token' as const, tokenSha256: tokenUpgrade.tokenSha256 }
          : {}),
        updatedAt: new Date().toISOString(),
      };
      const changed: FleetState = {
        schemaVersion: 1,
        instances: state.instances.map((r) => r.id === instanceId ? updated : r),
      };
      const afterState = JSON.stringify(changed, null, 2);
      const afterYaml = tokenUpgrade
        ? tokenUpgrade.renderYaml(updated, tokenUpgrade.token)
        : updateYaml(beforeYaml, tuple);
      if (!afterYaml.includes('# Fleet-managed terminal execution profile') ||
          !afterYaml.includes('    requireInDanger: false') ||
          !afterYaml.includes('    requireAuth: true')) {
        if (tokenUpgrade) throw new Error('INVALID_FLEET_TOKEN_YAML');
      }
      this.writeJournaled({ instanceId, yamlPath, beforeYaml, afterYaml, beforeState, afterState, approvedDigest });
      return updated;
    });
  }
}

// Reuse the same protected-file and durability contract for runtime witnesses.
export { safeRead as readPrivateFleetFile, durableWrite as writePrivateFleetFile, syncDir as syncFleetDirectory };
