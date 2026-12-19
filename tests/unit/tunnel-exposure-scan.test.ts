import type { SpawnSyncReturns } from 'node:child_process';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { detectTunnelExposure } from '../../src/server/tunnel-exposure.js';
import { startHttpTransport } from '../../src/server/transports/http.js';

// Fault injection at the OS boundary only: exercise the real scanner and
// HTTP gate with deterministic process-table failures on every CI platform.
const { scan } = vi.hoisted(() => ({ scan: vi.fn<() => SpawnSyncReturns<string>>() }));
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawnSync: scan,
}));

function scanResult(overrides: Partial<SpawnSyncReturns<string>> = {}): SpawnSyncReturns<string> {
  return {
    pid: 123,
    output: [null, 'node\n', ''],
    stdout: process.platform === 'win32' ? '"node.exe","42","Console","1","1,234 K"\r\n' : 'node\n',
    stderr: '',
    status: 0,
    signal: null,
    ...overrides,
  };
}

async function close(server: Server | undefined): Promise<void> {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
}

afterEach(() => scan.mockReset());

describe('host tunnel exposure scan uncertainty', () => {
  it.each([
    ['nonzero exit', scanResult({ status: 1 })],
    ['terminated scan', scanResult({ status: null, signal: 'SIGTERM' })],
    ['spawn error even with a success status', scanResult({ error: new Error('scan failed') })],
    ['invalid stdout', scanResult({ stdout: undefined as unknown as string })],
    ['empty process listing', scanResult({ stdout: ' \n' })],
  ] as const)('cannot certify absence of exposure after %s', (_label, result) => {
    scan.mockReturnValueOnce(result);
    expect(detectTunnelExposure()).toEqual({
      exposed: false,
      clients: [],
      exposedPorts: [],
      unknownExposure: true,
    });
  });

  it('cannot certify absence of exposure when the process scanner throws', () => {
    scan.mockImplementationOnce(() => { throw new Error('scanner unavailable'); });
    expect(detectTunnelExposure()).toEqual({
      exposed: false,
      clients: [],
      exposedPorts: [],
      unknownExposure: true,
    });
  });

  it('keeps a successful process listing without known tunnels distinct from failure', () => {
    scan.mockReturnValueOnce(scanResult());
    expect(detectTunnelExposure()).toEqual({
      exposed: false,
      clients: [],
      exposedPorts: [],
      unknownExposure: false,
    });
  });

  it('refuses a real unauthenticated HTTP bind when the default host scan fails', async () => {
    scan.mockReturnValueOnce(scanResult({ status: 1, stderr: 'private scanner diagnostic' }));
    let server: Server | undefined;
    try {
      const listening = startHttpTransport((() => undefined) as never, {
        host: '127.0.0.1',
        port: 0,
        authMode: 'none',
        allowUnauthenticatedTunnel: false,
      }).then((bound) => { server = bound; });
      await expect(listening).rejects.toThrow(/host tunnel exposure could not be verified/i);
    } finally {
      await close(server);
    }
  });

  it('preserves authenticated startup without relying on process scan success', async () => {
    scan.mockReturnValue(scanResult({ status: 1 }));
    const server = await startHttpTransport((() => undefined) as never, {
      host: '127.0.0.1',
      port: 0,
      authMode: 'token',
      token: 'fixture-secret',
      allowUnauthenticatedTunnel: false,
    });
    try {
      expect(server.listening).toBe(true);
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected bound TCP address');
      const response = await fetch(`http://127.0.0.1:${address.port}/mcp`);
      expect(response.status).toBe(401);
    } finally {
      await close(server);
    }
  });

  it('preserves the explicit operator risk override on uncertain exposure', async () => {
    scan.mockReturnValue(scanResult({ status: 1 }));
    const server = await startHttpTransport((() => undefined) as never, {
      host: '127.0.0.1',
      port: 0,
      authMode: 'none',
      allowUnauthenticatedTunnel: true,
    });
    try {
      expect(server.listening).toBe(true);
    } finally {
      await close(server);
    }
  });
});

// tasklist /fo csv /nh returns image names, not command-line arguments.
function asWindows(): () => void {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...original, value: 'win32' });
  return () => Object.defineProperty(process, 'platform', original);
}

describe('Windows image-name exposure detection', () => {
  it('reports known executables as exposure with unknown published ports', () => {
    const restore = asWindows();
    try {
      scan.mockReturnValue(scanResult({ stdout: [
        '"CloudFlared.EXE","42","Console","1","1,234 K"',
        '"ngrok.exe","43","Console","1","2,345 K"',
        '"frpc.exe","44","Services","0","500 K"',
        '"not-ngrok.exe","45","Console","1","100 K"',
      ].join('\r\n') }));
      expect(detectTunnelExposure()).toEqual({
        exposed: true, clients: ['cloudflared', 'frpc', 'ngrok'], exposedPorts: [], unknownExposure: true,
      });
    } finally { restore(); }
  });

  it('does not certify a malformed tasklist response as clean', () => {
    const restore = asWindows();
    try {
      scan.mockReturnValue(scanResult({ stdout: 'INFO: No tasks are running which match the specified criteria.' }));
      expect(detectTunnelExposure().unknownExposure).toBe(true);
    } finally { restore(); }
  });

  it('recognizes a valid unrelated executable without substring matching', () => {
    const restore = asWindows();
    try {
      scan.mockReturnValue(scanResult({ stdout: '"not-cloudflared.exe","52","Console","1","100 K"\r\n' }));
      expect(detectTunnelExposure()).toEqual({ exposed: false, clients: [], exposedPorts: [], unknownExposure: false });
    } finally { restore(); }
  });

  it('refuses unauthenticated HTTP startup when Windows detects a tunnel executable', async () => {
    const restore = asWindows();
    let server: Server | undefined;
    try {
      scan.mockReturnValue(scanResult({ stdout: '"cloudflared.exe","42","Console","1","100 K"\r\n' }));
      await expect(startHttpTransport((() => undefined) as never, {
        host: '127.0.0.1', port: 0, authMode: 'none', allowUnauthenticatedTunnel: false,
      }).then((bound) => { server = bound; })).rejects.toThrow(/ports they publish could not be verified/i);
    } finally { restore(); await close(server); }
  });
});
