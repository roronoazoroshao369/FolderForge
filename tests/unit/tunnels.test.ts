import { describe, expect, it } from 'vitest';
import { connect } from 'node:net';
import { ProcessManager } from '../../src/managers/process-manager.js';
import { TunnelManager } from '../../src/tunnels/tunnel-manager.js';

function stubSpawner(calls: string[]) {
  let counter = 0;
  return (command: string, cwd: string) => {
    counter += 1;
    calls.push(`${command} @ ${cwd}`);
    return { sessionId: `proc_tun_${counter}`, pid: 5000 + counter };
  };
}

const READY_LOG = `
2026-08-26 INF +--------------------------------------------------------------------------------------------+
2026-08-26 INF |  Your quick Tunnel has been created! Visit it at (it may take some time to be reachable):  |
2026-08-26 INF |  https://brave-fox-123.trycloudflare.com                                                   |
`;

describe('TunnelManager', () => {
  it('starts a tunnel and parses the public URL from output', async () => {
    const calls: string[] = [];
    const manager = new TunnelManager({
      spawn: stubSpawner(calls),
      readSession: () => READY_LOG,
      urlPollMs: 5,
    });
    const tunnel = await manager.start({ targetPort: 7410, actor: 'test' });
    expect(tunnel.state).toBe('running');
    expect(tunnel.publicUrl).toBe('https://brave-fox-123.trycloudflare.com');
    expect(calls[0]).toContain('cloudflared tunnel --url "http://127.0.0.1:7410"');
    expect(calls[0]).toContain('--no-autoupdate');
  });

  it('rejects invalid ports and duplicate exposures', async () => {
    const manager = new TunnelManager({
      spawn: stubSpawner([]),
      readSession: () => READY_LOG,
      urlPollMs: 5,
    });
    await expect(manager.start({ targetPort: 80 })).rejects.toThrow(/Invalid target port/);
    await manager.start({ targetPort: 7410 });
    await expect(manager.start({ targetPort: 7410 })).rejects.toThrow(/already exposed/);
  });

  it('fails clearly when the public URL never appears', async () => {
    const manager = new TunnelManager({
      spawn: stubSpawner([]),
      readSession: () => '',
      urlTimeoutMs: 40,
      urlPollMs: 5,
    });
    await expect(manager.start({ targetPort: 7410 })).rejects.toThrow(/Timed out/);
    expect(manager.list()[0]).toMatchObject({ state: 'stopping', sessionId: 'proc_tun_1' });
  });

  it('requests stop and retains identity when reading the readiness log fails', async () => {
    const requests: string[] = [];
    const manager = new TunnelManager({
      spawn: stubSpawner([]),
      readSession: () => { throw new Error('read failed'); },
      stopSession: id => requests.push(id),
    });
    await expect(manager.start({ targetPort: 7410 })).rejects.toThrow('read failed');
    expect(requests).toEqual(['proc_tun_1']);
    expect(manager.list()[0]).toMatchObject({ state: 'stopping', sessionId: 'proc_tun_1' });
  });

  it('does not publish stale readiness output for an already observed exited supervisor', async () => {
    const manager = new TunnelManager({
      spawn: stubSpawner([]),
      readSession: () => READY_LOG,
      hasObservedExit: () => true,
      onExit: () => () => undefined,
    });
    await expect(manager.start({ targetPort: 7410 })).rejects.toThrow(/exited/i);
    expect(manager.list()[0]).toMatchObject({ state: 'failed' });
    expect(manager.list()[0]?.publicUrl).toBeUndefined();
  });

  it('marks the tunnel failed when the process exits unexpectedly', async () => {
    const exitListeners = new Map<string, () => void>();
    const manager = new TunnelManager({
      spawn: stubSpawner([]),
      readSession: () => READY_LOG,
      urlPollMs: 5,
      onExit: (sessionId, listener) => {
        exitListeners.set(sessionId, listener);
        return () => {
          exitListeners.delete(sessionId);
        };
      },
    });
    const tunnel = await manager.start({ targetPort: 7410 });
    exitListeners.get('proc_tun_1')?.();
    const after = manager.get(tunnel.id);
    expect(after.state).toBe('failed');
    // The public URL stays visible so the operator knows what to revoke/republish.
    expect(after.publicUrl).toBe('https://brave-fox-123.trycloudflare.com');
  });

  it('keeps stop unverified until the observed exit and ignores settled repeats', async () => {
    const stopped: string[] = [];
    let exited: (() => void) | undefined;
    const manager = new TunnelManager({
      spawn: stubSpawner([]),
      stopSession: (sessionId) => {
        stopped.push(sessionId);
      },
      onExit: (_sessionId, listener) => {
        exited = listener;
        return () => undefined;
      },
      readSession: () => READY_LOG,
      urlPollMs: 5,
    });
    const tunnel = await manager.start({ targetPort: 7410 });
    const result = manager.stop(tunnel.id);
    expect(result).toMatchObject({ state: 'stopping', sessionId: tunnel.sessionId, pid: tunnel.pid });
    expect(stopped).toEqual(['proc_tun_1']);
    await expect(manager.start({ targetPort: 7410 })).rejects.toThrow(/already exposed/);
    exited?.();
    expect(manager.stop(tunnel.id).state).toBe('stopped');
    expect(manager.get(tunnel.id).sessionId).toBeUndefined();
    expect(stopped).toHaveLength(1);
  });

  it('stopAll stops every non-stopped tunnel, best-effort per record', async () => {
    const stopped: string[] = [];
    const manager = new TunnelManager({
      spawn: stubSpawner([]),
      stopSession: (sessionId) => {
        if (sessionId === 'proc_tun_1') throw new Error('stop blew up');
        stopped.push(sessionId);
      },
      readSession: () => READY_LOG,
      urlPollMs: 5,
    });
    const first = await manager.start({ targetPort: 7410 });
    const second = await manager.start({ targetPort: 7411 });

    manager.stopAll();

    // A failed signal never certifies exit, nor blocks the other requests.
    expect(stopped).toEqual(['proc_tun_2']);
    expect(manager.get(first.id)).toMatchObject({ state: 'stopping', sessionId: first.sessionId, pid: first.pid });
    expect(manager.get(second.id).state).toBe('stopping');
    manager.stopAll(); // Unverified stops can be retried.
    expect(stopped).toHaveLength(2);
  });

  it.skipIf(process.platform === 'win32')('does not report a TERM-resistant real listener as stopped', async () => {
    const processes = new ProcessManager();
    let sessionId: string | undefined;
    const manager = new TunnelManager({
      spawn: () => {
        const session = processes.startArgv(process.execPath, ['-e', `
          const net = require('node:net');
          process.on('SIGTERM', () => {});
          const server = net.createServer(socket => socket.end('owned fixture'));
          server.listen(0, '127.0.0.1', () => {
            console.log('https://fixture.trycloudflare.com port=' + server.address().port);
          });
        `], process.cwd(), 'disposable owned listener');
        sessionId = session.sessionId;
        return session;
      },
      stopSession: id => processes.stop(id),
      onExit: (id, listener) => processes.onExit(id, listener),
      readSession: id => processes.peek(id).output,
      urlPollMs: 10,
      urlTimeoutMs: 3_000,
    });
    const canConnect = (port: number) => new Promise<boolean>(resolve => {
      const socket = connect(port, '127.0.0.1');
      socket.once('connect', () => { socket.destroy(); resolve(true); });
      socket.once('error', () => resolve(false));
      socket.setTimeout(1_000, () => { socket.destroy(); resolve(false); });
    });
    try {
      const tunnel = await manager.start({ targetPort: 7410 });
      const port = Number(/port=(\d+)/.exec(processes.peek(tunnel.sessionId!).output)?.[1]);
      expect(port).toBeGreaterThan(0);
      expect(await canConnect(port)).toBe(true);
      expect(manager.stop(tunnel.id)).toMatchObject({ state: 'stopping', pid: tunnel.pid });
      expect(await canConnect(port)).toBe(true);
      processes.kill(tunnel.sessionId!);
      await processes.stopAllAndWait(300);
      expect(await canConnect(port)).toBe(false);
      expect(manager.get(tunnel.id).state).toBe('stopped');
    } finally {
      if (sessionId) processes.kill(sessionId);
      await processes.stopAllAndWait(300);
    }
  });
});
