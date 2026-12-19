import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { shellCommandArgs, shellSpawnOptions } from '../core/shell.js';
import { terminateChildProcessTree } from '../core/process-tree.js';

export interface ProcessSession {
  sessionId: string;
  pid: number | undefined;
  command: string;
  cwd: string;
  status: 'running' | 'exited' | 'killed';
  exitCode: number | null;
  startedAt: number;
}

/** Private direct-child IPC handle; intentionally never included in public process views. */
export interface IpcProcessSession extends ProcessSession {
  channel: ChildProcess;
}

interface InternalSession extends ProcessSession {
  child: ChildProcessWithoutNullStreams;
  /** Observed exit or spawn failure, not a request to terminate. */
  settled: boolean;
  /** Child stdio can outlive the supervisor, for example when inherited. */
  outputClosed: boolean;
  /** Timestamp when both exit and pipe close have been observed (GC ordering). */
  endedAt?: number;
  output: string;
  cursor: number;
  /** Resolvers waiting for new output or exit (long-poll / streaming tail). */
  waiters: Set<() => void>;
  /** Outstanding stdin acknowledgements; a closed pipe cannot confirm delivery. */
  pendingWrites: Set<() => void>;
  /** Extra hard-kill hook (e.g. remove a sandbox container the client kill cannot reach). */
  forceKill?: (() => Promise<void>) | undefined;
}

// Keep existing UTF-16 window and cursor units. When clipping bisects a
// decoded character, omit its trailing surrogate rather than growing the cap.
function retainedSuffix(text: string, limit: number): string {
  const suffix = text.slice(-limit);
  const first = suffix.charCodeAt(0);
  return first >= 0xdc00 && first <= 0xdfff ? suffix.slice(1) : suffix;
}

function wakeWaiters(session: InternalSession): void {
  const waiters = session.waiters;
  if (!waiters.size) return;
  session.waiters = new Set();
  for (const wake of waiters) wake();
}

function hasExited(session: InternalSession): boolean {
  return session.settled ||
    (session.child.exitCode !== null && session.child.exitCode !== undefined) ||
    (session.child.signalCode !== null && session.child.signalCode !== undefined);
}

async function waitForExitObservations(sessions: InternalSession[], timeoutMs: number): Promise<void> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  // Bounded polling avoids adding another once('exit') listener per tick to
  // each stubborn child, including children that fail to spawn.
  while (sessions.some((session) => !hasExited(session))) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return;
    await new Promise((resolve) => setTimeout(resolve, Math.min(50, remaining)));
  }
}

/**
 * Manages long-running child processes (dev servers, watchers, compose).
 *
 * POSIX sessions are spawned detached, making each child its own process-group
 * leader: termination signals the whole group, so a shell-wrapped command that
 * forked grandchildren (e.g. `npm run dev` spawning node) no longer leaves
 * orphans holding ports after a stop or a control-plane shutdown.
 */
export class ProcessManager {
  private sessions = new Map<string, InternalSession>();
  private maxBuffer = 1_000_000;
  private exitListeners = new Map<string, Set<() => void>>();

  constructor(private readonly maxRetainedExitedSessions = 100) {}

  start(command: string, cwd: string, shell: string, env?: Record<string, string>): ProcessSession {
    return this.startArgv(
      shell,
      shellCommandArgs(shell, command),
      cwd,
      command,
      env,
      true,
      shellSpawnOptions(shell),
    );
  }

  /** Spawn the actual Node executor (not a shell supervisor) with a private IPC channel. */
  startIpc(executable: string, args: string[], cwd: string, displayCommand: string, env?: Record<string, string>): IpcProcessSession {
    const session = this.startArgv(executable, args, cwd, displayCommand, env, true, {
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    });
    return { ...session, channel: this.require(session.sessionId).child };
  }

  startArgv(
    executable: string,
    args: string[],
    cwd: string,
    displayCommand: string,
    env?: Record<string, string>,
    inheritEnv = true,
    spawnOptions: Record<string, unknown> = {},
    hooks: { forceKill?: () => Promise<void> } = {},
  ): ProcessSession {
    const sessionId = `proc_${randomUUID().slice(0, 8)}`;
    const child = spawn(executable, args, {
      cwd,
      env: inheritEnv ? (env ? { ...process.env, ...env } : process.env) : (env ?? {}),
      // POSIX: one process group per session so tree-kill can target -pid.
      // Windows keeps its own console semantics; taskkill /T covers the tree.
      detached: process.platform !== 'win32',
      ...spawnOptions,
    }) as ChildProcessWithoutNullStreams;

    const session: InternalSession = {
      sessionId,
      pid: child.pid,
      command: displayCommand,
      cwd,
      status: 'running',
      exitCode: null,
      startedAt: Date.now(),
      child,
      settled: false,
      outputClosed: false,
      output: '',
      cursor: 0,
      waiters: new Set(),
      pendingWrites: new Set(),
      forceKill: hooks.forceKill,
    };

    // A Writable can emit error *after* the write callback, including after
    // cancellation. Use one listener for the pipe's lifetime, not one per line.
    const unconfirmed = () => {
      for (const finish of session.pendingWrites) finish();
    };
    child.stdin?.on('error', unconfirmed);
    child.stdin?.once('close', () => {
      child.stdin.off('error', unconfirmed);
      unconfirmed();
    });

    const append = (text: string) => {
      if (!text) return;
      session.output += text;
      if (session.output.length > this.maxBuffer) {
        const retained = retainedSuffix(session.output, this.maxBuffer);
        const discarded = session.output.length - retained.length;
        session.output = retained;
        // The read cursor indexes the retained window, not all output ever produced.
        session.cursor = Math.max(0, session.cursor - discarded);
      }
      wakeWaiters(session);
    };
    // Keep partial UTF-8 bytes private to the pipe that produced them.
    const stdout = new StringDecoder('utf8');
    const stderr = new StringDecoder('utf8');
    child.stdout.on('data', (chunk: Buffer) => append(stdout.write(chunk)));
    child.stderr.on('data', (chunk: Buffer) => append(stderr.write(chunk)));
    child.stdout.on('end', () => append(stdout.end()));
    child.stderr.on('end', () => append(stderr.end()));
    const settle = (code: number | null) => {
      if (session.settled) return;
      session.settled = true;
      session.status = session.status === 'killed' ? 'killed' : 'exited';
      session.exitCode = code;
      wakeWaiters(session);
      const listeners = this.exitListeners.get(sessionId);
      if (listeners) {
        this.exitListeners.delete(sessionId);
        for (const listener of listeners) listener();
      }
    };
    child.on('error', (error) => {
      // Missing binaries and permission errors must surface as a terminal
      // spawn failure instead of crashing the host. An IPC/signal error on a
      // successfully spawned child is not evidence of process termination.
      const detail = error instanceof Error ? error.message : String(error);
      const spawnFailed = child.pid === undefined;
      session.output += `[folderforge] ${spawnFailed ? 'failed to start' : 'process error'}: ${detail}\n`;
      if (spawnFailed) settle(null);
      else wakeWaiters(session);
    });
    child.on('exit', settle);
    // Keep process lifecycle notifications on exit. Only close confirms that
    // no more bytes can be delivered on the child's stdout and stderr pipes.
    child.once('close', () => {
      session.outputClosed = true;
      session.endedAt = Date.now();
      // A destroyed pipe can close without an end event. Flush both before
      // resolving any final readers, including a pending incomplete suffix.
      append(stdout.end() + stderr.end());
      wakeWaiters(session);
      this.pruneExitedSessions();
    });

    this.sessions.set(sessionId, session);
    this.pruneExitedSessions();
    return this.publicView(session);
  }

  /**
   * Register a one-shot listener fired when the session's process exits.
   * Listeners are removed after firing. Returns an unsubscribe function; a
   * session that is unknown or already exited yields a no-op unsubscribe.
   */
  onExit(sessionId: string, listener: () => void): () => void {
    const session = this.sessions.get(sessionId);
    if (!session || hasExited(session)) return () => {};
    let set = this.exitListeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.exitListeners.set(sessionId, set);
    }
    const active = set;
    active.add(listener);
    return () => {
      active.delete(listener);
    };
  }

  read(sessionId: string): { output: string; status: string; cursor: number } {
    const s = this.require(sessionId);
    const out = s.output.slice(s.cursor);
    s.cursor = s.output.length;
    return { output: out, status: s.status, cursor: s.cursor };
  }

  /** Read buffered output WITHOUT advancing the read cursor (for UI viewers). */
  peek(sessionId: string, maxBytes = 16_000): { output: string; status: string } {
    const s = this.require(sessionId);
    return { output: retainedSuffix(s.output, maxBytes), status: s.status };
  }

  /**
   * Long-poll read: resolve as soon as new output is available or the process
   * exits, or after `timeoutMs` with whatever (possibly empty) output arrived.
   * This backs streaming tails without busy-waiting. `done` is true once the
   * process has exited, its pipes have closed and buffered output is drained.
   */
  readUntil(
    sessionId: string,
    timeoutMs = 2000,
    signal?: AbortSignal
  ): Promise<{ output: string; status: string; cursor: number; done: boolean }> {
    const s = this.require(sessionId);
    const finished = () => hasExited(s) && s.outputClosed;
    const drain = () => {
      // A cancelled poll does not own the session's unread output. Advance
      // only by what this reader took, even after the final pipe has closed.
      const output = signal?.aborted ? '' : s.output.slice(s.cursor);
      s.cursor += output.length;
      const done = finished() && s.cursor >= s.output.length;
      return { output, status: s.status, cursor: s.cursor, done };
    };

    // Immediate return if there is already new output, the process is finished,
    // or the caller has already cancelled (the request).
    if (s.output.length > s.cursor || finished() || signal?.aborted) {
      return Promise.resolve(drain());
    }

    return new Promise((resolveOut) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        // A quiet session may never have a subsequent wake to release this poll.
        s.waiters.delete(finish);
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', finish);
        resolveOut(drain());
      };
      const timer = setTimeout(finish, timeoutMs);
      // Wake immediately on cancellation so a long tail does not block the
      // client after it has cancelled the request.
      if (signal) signal.addEventListener('abort', finish, { once: true });
      s.waiters.add(finish);
    });
  }

  /** Confirms only the local pipe write, never whether the program acted on it. */
  async write(
    sessionId: string, input: string, signal?: AbortSignal,
  ): Promise<'sent' | 'not_started' | 'outcome_uncertain'> {
    const s = this.sessions.get(sessionId);
    if (!s || s.status !== 'running' || hasExited(s) || signal?.aborted || !s.child.stdin?.writable) {
      return 'not_started';
    }
    return new Promise((resolve) => {
      const finish = (sent: boolean) => {
        if (!s.pendingWrites.delete(uncertain)) return;
        clearTimeout(timer);
        signal?.removeEventListener('abort', uncertain);
        resolve(sent ? 'sent' : 'outcome_uncertain');
      };
      // A pending write cannot be retracted by cancelling this wait.
      const uncertain = () => finish(false);
      const timer = setTimeout(uncertain, 5_000);
      s.pendingWrites.add(uncertain);
      signal?.addEventListener('abort', uncertain, { once: true });
      try {
        // A false return means backpressure, not a failed write.
        s.child.stdin.write(input.endsWith('\n') ? input : input + '\n', (error) => finish(!error));
      } catch {
        uncertain();
      }
    });
  }

  stop(sessionId: string): ProcessSession {
    const s = this.require(sessionId);
    // A previous TERM request is not exit evidence; retry only while the
    // exact owned supervisor is still unsettled.
    if (!hasExited(s)) {
      s.status = 'killed';
      terminateChildProcessTree(s.child);
      wakeWaiters(s);
    }
    return this.publicView(s);
  }

  kill(sessionId: string): ProcessSession {
    const s = this.require(sessionId);
    if (!hasExited(s)) {
      s.status = 'killed';
      terminateChildProcessTree(s.child, true);
      void s.forceKill?.().catch(() => undefined);
      wakeWaiters(s);
    }
    return this.publicView(s);
  }

  /**
   * Stop EVERY unsettled supervisor (control-plane shutdown path), including
   * earlier stop requests: SIGTERM running sessions, wait up to graceMs for
   * exits, then escalate the survivors to SIGKILL. Resolves once each
   * supervisor exited or escalation was sent, not proof of descendant exit.
   */
  async stopAllAndWait(graceMs = 1_500): Promise<void> {
    const pending = [...this.sessions.values()].filter((s) => !hasExited(s));
    if (pending.length === 0) return;
    for (const session of pending) {
      if (session.status !== 'running') continue;
      session.status = 'killed';
      terminateChildProcessTree(session.child);
      wakeWaiters(session);
    }
    await waitForExitObservations(pending, graceMs);
    const stubborn = pending.filter((s) => !hasExited(s));
    for (const session of stubborn) {
      terminateChildProcessTree(session.child, true);
    }
    if (stubborn.length > 0) {
      await Promise.allSettled(stubborn.map((s) => s.forceKill?.()));
      // Give the OS a short, bounded beat to reap SIGKILLed processes before
      // the caller proceeds with shutdown.
      await waitForExitObservations(stubborn, 500);
    }
  }

  list(): ProcessSession[] {
    return [...this.sessions.values()].map((s) => this.publicView(s));
  }

  /** True only for an observed terminal state of this exact owned supervisor. */
  hasObservedExit(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    return session !== undefined && hasExited(session);
  }

  isManaged(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  private pruneExitedSessions(): void {
    if (this.sessions.size <= this.maxRetainedExitedSessions) return;
    const candidates: InternalSession[] = [];
    for (const session of this.sessions.values()) {
      if (hasExited(session) && session.outputClosed &&
          session.waiters.size === 0 && session.pendingWrites.size === 0) {
        candidates.push(session);
      }
    }
    const overflow = candidates.length - this.maxRetainedExitedSessions;
    if (overflow <= 0) return;
    candidates.sort((a, b) => (a.endedAt ?? a.startedAt) - (b.endedAt ?? b.startedAt));
    for (let i = 0; i < overflow; i++) {
      const victim = candidates[i]!;
      this.sessions.delete(victim.sessionId);
      this.exitListeners.delete(victim.sessionId);
    }
  }

  private require(sessionId: string): InternalSession {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error(`Unknown process session: ${sessionId}`);
    return s;
  }

  private publicView(s: InternalSession): ProcessSession {
    return {
      sessionId: s.sessionId,
      pid: s.pid,
      command: s.command,
      cwd: s.cwd,
      status: s.status,
      exitCode: s.exitCode,
      startedAt: s.startedAt,
    };
  }
}
