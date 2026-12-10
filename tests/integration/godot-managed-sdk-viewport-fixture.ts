/**
 * Passive ownership/teardown checks for a future disposable Linux SDK fixture.
 * No transport, native launch, sockets, process inspection, or signals are wired here.
 * Passing these checks alone is NOT a managed viewport or game acceptance result.
 */
import { posix } from 'node:path';

type SessionRow = Readonly<{
  sessionId: string;
  pid: number | undefined;
  cwd: string;
  startedAt: number;
}>;

interface ManagerView {
  list(): readonly SessionRow[];
  hasObservedExit(sessionId: string): boolean;
}

type Owner = Readonly<{ sessionId: string; pid: number; cwd: string; startedAt: number }>;
type GroupState = 'present' | 'absent' | 'unknown';

const INTERVAL_MS = 25;
const LIMIT_MS = 3_000;

async function boundedSample<T>(read: () => T | undefined, failure: string): Promise<T> {
  const deadline = performance.now() + LIMIT_MS;
  for (let attempt = 0; attempt <= LIMIT_MS / INTERVAL_MS; attempt++) {
    const remaining = deadline - performance.now();
    if (remaining < 0) break;
    const value = read();
    if (value !== undefined) return value;
    if (attempt < LIMIT_MS / INTERVAL_MS && remaining > 0) {
      await new Promise<void>(resolve => setTimeout(resolve, Math.min(INTERVAL_MS, remaining)));
    }
  }
  throw new Error(failure);
}

/**
 * The caller must supply a fresh, dedicated manager and the realpath of the private
 * non-Git tile project, already validated by the outer isolated runner. Path spelling
 * is checked exactly; this class cannot prove isolation or resolve symlinks.
 */
export class ManagedFixtureRunObservation {
  private entered = false;
  private settled = false;
  private sealed = false;
  private indeterminate = false;
  private owner: Owner | undefined;

  constructor(private manager: ManagerView, private canonicalRoot: string) {
    if (!posix.isAbsolute(canonicalRoot) || canonicalRoot === '/' || canonicalRoot.endsWith('/') ||
        canonicalRoot.includes('\0') || posix.normalize(canonicalRoot) !== canonicalRoot) {
      throw new Error('Expected an already canonical private Linux project path');
    }
    if (manager.list().length !== 0) throw new Error('Fixture manager must start empty');
  }

  /**
   * Wrap only the server's actual registry.callAgent(game_run_project, ...) dispatch,
   * not client.callTool: a cancelled/lost client response does not settle the launch.
   * A second invocation, or a late first invocation after timeout, never calls through.
   */
  async trackRegistryLaunch<T>(dispatch: () => Promise<T>): Promise<T> {
    if (this.entered || this.sealed) throw new Error('Duplicate or closed fixture launch');
    this.entered = true;
    try { return await dispatch(); }
    finally { this.settled = true; }
  }

  private soleSession(): Owner {
    const rows = this.manager.list();
    const row = rows[0];
    if (rows.length !== 1 || !row || row.cwd !== this.canonicalRoot ||
        !/^proc_[a-f0-9]{8}$/.test(row.sessionId) ||
        typeof row.pid !== 'number' || !Number.isSafeInteger(row.pid) || row.pid <= 1 ||
        row.pid > 0x7fffffff || !Number.isSafeInteger(row.startedAt) || row.startedAt < 0) {
      throw new Error('No unique fixture-owned supervisor');
    }
    return Object.freeze({ sessionId: row.sessionId, pid: row.pid, cwd: row.cwd, startedAt: row.startedAt });
  }

  private requireDeterminate(): void {
    if (this.indeterminate) throw new Error('Fixture launch observation already failed');
  }

  // Latch identity contradictions synchronously before another pending observer
  // may sample successfully, including observers that are already polling.
  private checkedSession(receiptSessionId?: string): Owner {
    this.requireDeterminate();
    try {
      const found = this.soleSession();
      if (receiptSessionId !== undefined && receiptSessionId !== found.sessionId) {
        throw new Error('SDK session receipt does not match fixture manager');
      }
      if (this.owner) this.assertOwner(found);
      return found;
    } catch (error) {
      this.indeterminate = true;
      throw error;
    }
  }

  /**
   * Pass the actual SDK run receipt ID when available, undefined only if lost.
   * Neither a temporarily empty registry nor a lone row while dispatch is in flight
   * is conclusive. Even a settled zero-row result cannot clear native teardown.
   */
  async identify(receiptSessionId?: string): Promise<Owner> {
    try {
      const owner = await boundedSample(() => {
        this.requireDeterminate();
        if (!this.settled) return undefined;
        this.owner = this.checkedSession(receiptSessionId);
        return this.owner;
      }, 'Launch dispatch did not settle; teardown is unproven');
      this.requireDeterminate();
      return owner;
    } catch (error) {
      this.indeterminate = true;
      throw error;
    } finally {
      // If no registry dispatch arrived before the deadline, it may not launch later.
      this.sealed = true;
    }
  }

  private assertOwner(row: Owner): void {
    if (!this.owner || row.sessionId !== this.owner.sessionId || row.pid !== this.owner.pid ||
        row.cwd !== this.owner.cwd || row.startedAt !== this.owner.startedAt) {
      throw new Error('Original fixture supervisor identity changed');
    }
  }

  /**
   * After attempting the supported SDK stop, wait for this exact direct supervisor
   * AND its original Linux process group. The supplied probe must be read-only,
   * return 'absent' only on ESRCH, and never signal a group to terminate it.
   * Uncertain ownership, EPERM, timeout or surviving descendants are not clearance
   * to dismantle Xvfb. Only the disposable outer runner can contain an unknown leak.
   */
  async verifyRetired(readGroup: (positivePgid: number) => GroupState): Promise<void> {
    if (!this.owner || this.indeterminate) throw new Error('Original fixture supervisor was not identified');
    await boundedSample(() => {
      const row = this.checkedSession();
      if (!this.manager.hasObservedExit(row.sessionId)) return undefined;
      const group = readGroup(row.pid);
      if (group === 'absent') return true;
      if (group === 'present') return undefined;
      throw new Error('Cannot verify original process group absence');
    }, 'Supervisor exit and original process group absence were not both observed');
    this.requireDeterminate();
  }
}
