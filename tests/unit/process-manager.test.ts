import { describe, expect, it } from 'vitest';

import { ProcessManager, type IpcProcessSession } from '../../src/managers/process-manager.js';

const itPosix = process.platform === 'win32' ? it.skip : it;
const SHELL = process.platform === 'win32' ? (process.env.ComSpec ?? 'cmd.exe') : '/bin/sh';

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(check: () => boolean, timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return check();
}

function observedExit(session: IpcProcessSession): boolean {
  return session.channel.exitCode !== null || session.channel.signalCode !== null;
}

/** A real, test-owned detached supervisor that acknowledges TERM without exiting. */
async function withTermResistantSession(
  test: (pm: ProcessManager, session: IpcProcessSession) => Promise<void>,
): Promise<void> {
  const pm = new ProcessManager();
  const session = pm.startIpc(process.execPath, ['-e', [
    "process.on('SIGTERM', () => console.log('TERM-received'));",
    "console.log('ready-to-stop');",
    'setInterval(() => {}, 1000);',
  ].join(' ')], process.cwd(), 'test-owned TERM-resistant supervisor');
  try {
    // Wait for the handler to be installed before signalling: fixed sleeps
    // could deliver TERM too soon on a loaded CI worker.
    expect(await waitUntil(() => pm.peek(session.sessionId).output.includes('ready-to-stop'))).toBe(true);
    pm.stop(session.sessionId);
    expect(await waitUntil(() => pm.peek(session.sessionId).output.includes('TERM-received'))).toBe(true);
    expect(observedExit(session)).toBe(false);
    await test(pm, session);
  } finally {
    // Do not depend on the implementation under test to clean up a RED child.
    // Signal only the direct ChildProcess we created, never a recycled PID.
    if (!observedExit(session)) session.channel.kill('SIGKILL');
    expect(await waitUntil(() => observedExit(session))).toBe(true);
  }
}

describe('ProcessManager', () => {
  itPosix('captures output and still applies the per-session env overlay', async () => {
    const pm = new ProcessManager();
    const session = pm.start('echo "ff-pm-$FF_PM_TEST"', process.cwd(), SHELL, {
      FF_PM_TEST: 'overlay-ok',
    });
    // Drain until the exit event lands: fresh output may wake readUntil while
    // the process is still mid-stream, which is not completion.
    let output = '';
    let done = false;
    for (let attempt = 0; attempt < 5 && !done; attempt += 1) {
      const drained = await pm.readUntil(session.sessionId, 1_000);
      output += drained.output;
      done = drained.done;
    }
    expect(done).toBe(true);
    expect(output).toContain('ff-pm-overlay-ok');
    expect(pm.read(session.sessionId).status).not.toBe('running');
  });

  itPosix('spawns each session as its own process-group leader', async () => {
    const pm = new ProcessManager();
    const session = pm.start('sleep 30', process.cwd(), SHELL);
    expect(session.pid).toBeDefined();
    const pid = session.pid!;
    // A resolvable negative-pid group proves the child leads its own group.
    expect(groupAlive(pid)).toBe(true);
    pm.kill(session.sessionId);
    expect(await waitUntil(() => !pidAlive(pid))).toBe(true);
  });

  itPosix('stop() kills the whole tree, including shell-forked grandchildren', async () => {
    const pm = new ProcessManager();
    const session = pm.start('sleep 31 & sleep 31 & wait', process.cwd(), SHELL);
    const pid = session.pid!;
    expect(groupAlive(pid)).toBe(true);

    pm.stop(session.sessionId);

    expect(pm.read(session.sessionId).status).toBe('killed');
    expect(await waitUntil(() => !pidAlive(pid))).toBe(true);
    // No orphan left behind: the whole process group is gone.
    expect(await waitUntil(() => !groupAlive(pid))).toBe(true);
  });

  itPosix('stopAllAndWait stops every running session and waits for the exits', async () => {
    const pm = new ProcessManager();
    const first = pm.start('sleep 32', process.cwd(), SHELL);
    const second = pm.start('sleep 32 & wait', process.cwd(), SHELL);

    await pm.stopAllAndWait(2_000);

    expect(pm.read(first.sessionId).status).toBe('killed');
    expect(pm.read(second.sessionId).status).toBe('killed');
    expect(await waitUntil(() => !pidAlive(first.pid!))).toBe(true);
    expect(await waitUntil(() => !pidAlive(second.pid!))).toBe(true);
    expect(await waitUntil(() => !groupAlive(first.pid!))).toBe(true);
    expect(await waitUntil(() => !groupAlive(second.pid!))).toBe(true);
  });

  itPosix('stop() retries TERM only while the exact owned supervisor remains alive', async () => {
    await withTermResistantSession(async (pm, session) => {
      expect(pm.hasObservedExit(session.sessionId)).toBe(false);
      pm.stop(session.sessionId);
      expect(await waitUntil(() => (pm.peek(session.sessionId).output.match(/TERM-received/g) ?? []).length === 2, 1_000)).toBe(true);
      session.channel.kill('SIGKILL');
      expect(await waitUntil(() => pm.hasObservedExit(session.sessionId))).toBe(true);
      pm.stop(session.sessionId);
      expect(pm.hasObservedExit('unknown-session')).toBe(false);
    });
  });

  itPosix('kill() escalates an earlier stop request when the supervisor is still alive', async () => {
    await withTermResistantSession(async (pm, session) => {
      pm.kill(session.sessionId);
      expect(await waitUntil(() => observedExit(session))).toBe(true);
      expect(session.channel.signalCode).toBe('SIGKILL');
    });
  });

  itPosix('stopAllAndWait escalates a still-live supervisor after a previous stop request', async () => {
    await withTermResistantSession(async (pm, session) => {
      await pm.stopAllAndWait(0);
      expect(await waitUntil(() => observedExit(session))).toBe(true);
      expect(session.channel.signalCode).toBe('SIGKILL');
    });
  });

  itPosix('onExit can subscribe after stop was requested but before an observed exit', async () => {
    await withTermResistantSession(async (pm, session) => {
      let exits = 0;
      pm.onExit(session.sessionId, () => { exits += 1; });
      // Independent of kill()/shutdown escalation, which has its own tests.
      session.channel.kill('SIGKILL');
      expect(await waitUntil(() => observedExit(session))).toBe(true);
      expect(exits).toBe(1);
    });
  });

  it('stopAllAndWait resolves immediately when nothing is running', async () => {
    const pm = new ProcessManager();
    await expect(pm.stopAllAndWait()).resolves.toBeUndefined();
    const exited = pm.start('true', process.cwd(), SHELL);
    await pm.readUntil(exited.sessionId, 2_000);
    await expect(pm.stopAllAndWait()).resolves.toBeUndefined();
  });

  itPosix('evicts oldest exited sessions past the retention cap while keeping recent output readable', async () => {
    const pm = new ProcessManager(2);
    const sessions = [];
    for (let i = 0; i < 4; i += 1) {
      const s = pm.start(`echo "s-${i}"`, process.cwd(), SHELL);
      await pm.readUntil(s.sessionId, 2_000);
      sessions.push(s);
    }
    expect(pm.list()).toHaveLength(2);
    expect(pm.isManaged(sessions[0]!.sessionId)).toBe(false);
    expect(pm.isManaged(sessions[1]!.sessionId)).toBe(false);
    expect(pm.isManaged(sessions[2]!.sessionId)).toBe(true);
    expect(pm.isManaged(sessions[3]!.sessionId)).toBe(true);
    expect(pm.peek(sessions[3]!.sessionId).output).toContain('s-3');
  });
});
