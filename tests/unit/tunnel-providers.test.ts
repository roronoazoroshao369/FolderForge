import { describe, expect, it } from 'vitest';
import { TunnelManager } from '../../src/tunnels/tunnel-manager.js';
import {
  TUNNEL_PROVIDER_IDS,
  autoFailoverOrder,
  buildProviderLaunchSpec,
  listTunnelProvidersStatus,
  quoteShellArg,
  stripAnsi,
} from '../../src/tunnels/tunnel-providers.js';
import { detectTunnelExposureFrom } from '../../src/server/tunnel-exposure.js';

describe('Multi-provider Free Tunnel Hub', () => {
  it('exposes all 9 free tunnel modes and prioritized auto-failover order', () => {
    expect(TUNNEL_PROVIDER_IDS).toEqual([
      'auto',
      'cloudflare',
      'localhost-run',
      'pinggy',
      'serveo',
      'localtunnel',
      'bore',
      'tailscale',
      'ngrok',
    ]);
    expect(autoFailoverOrder()).toEqual([
      'cloudflare',
      'pinggy',
      'localhost-run',
      'serveo',
      'localtunnel',
    ]);
    const statuses = listTunnelProvidersStatus();
    expect(statuses).toHaveLength(9);
    expect(statuses[0]?.id).toBe('auto');
    expect(statuses.find((s) => s.id === 'localtunnel')?.availability).toBe('ready');
  });

  it('quotes executable paths with spaces safely on Windows and POSIX', () => {
    expect(quoteShellArg('C:\\Users\\First Last\\AppData\\Local\\FolderForge\\tunnel-bin\\cloudflared.exe', 'win32'))
      .toBe('"C:\\Users\\First Last\\AppData\\Local\\FolderForge\\tunnel-bin\\cloudflared.exe"');
    expect(quoteShellArg('/Users/First Last/tunnel-bin/cloudflared', 'darwin'))
      .toBe("'/Users/First Last/tunnel-bin/cloudflared'");
  });

  it('strips OSC sequences terminated by BEL or ST without removing adjacent text', () => {
    expect(stripAnsi('before\x1b]0;title\x07mid\x1b]0;title\x1b\\after\r')).toBe('beforemidafter');
  });

  it('strips ANSI escape sequences and parses URLs across all free providers', () => {
    const cases = [
      {
        provider: 'cloudflare' as const,
        sample: '\x1b[32mINF | https://swift-anvil-99.trycloudflare.com |\x1b[0m',
        expected: 'https://swift-anvil-99.trycloudflare.com',
      },
      {
        provider: 'localhost-run' as const,
        sample: '\x1b[36mf4e2a1.lhr.life tunneled with tls termination, https://f4e2a1.lhr.life\x1b[0m',
        expected: 'https://f4e2a1.lhr.life',
      },
      {
        provider: 'pinggy' as const,
        sample: 'https://rnabc-103-1-2-3.a.free.pinggy.link',
        expected: 'https://rnabc-103-1-2-3.a.free.pinggy.link',
      },
      {
        provider: 'serveo' as const,
        sample: 'Forwarding HTTP traffic from https://forge-mcp.serveo.net',
        expected: 'https://forge-mcp.serveo.net',
      },
      {
        provider: 'localtunnel' as const,
        sample: 'LOCALTUNNEL_URL=https://forge-agent.loca.lt',
        expected: 'https://forge-agent.loca.lt',
      },
      {
        provider: 'bore' as const,
        sample: '2026-12-20 INFO bore_cli::client: listening at bore.pub:41922',
        expected: 'http://bore.pub:41922',
      },
      {
        provider: 'tailscale' as const,
        sample: 'Available on the internet:\nhttps://devbox.tail123.ts.net/',
        expected: 'https://devbox.tail123.ts.net',
      },
      {
        provider: 'ngrok' as const,
        sample: 'lvl=info msg="started tunnel" url=https://991a-12-34.ngrok-free.app',
        expected: 'https://991a-12-34.ngrok-free.app',
      },
    ];

    for (const item of cases) {
      const spec = buildProviderLaunchSpec({
        provider: item.provider,
        port: 4444,
        binaryPath: item.provider,
      });
      const cleaned = stripAnsi(item.sample);
      expect(cleaned).not.toContain('\x1b[');
      const parsed = spec.extractUrl(item.sample)?.replace(/\/+$/, '');
      expect(parsed).toBe(item.expected);
    }
  });

  it('automatically fails over when provider="auto" and cleans up transient failed attempts', async () => {
    let attempt = 0;
    const manager = new TunnelManager({
      enableProviderRuntime: false,
      spawn: () => {
        attempt += 1;
        return { sessionId: `sess_${attempt}`, pid: 9000 + attempt };
      },
      hasObservedExit: (sessionId) => sessionId === 'sess_1',
      readSession: (sessionId) =>
        sessionId === 'sess_1'
          ? 'ERR ISP blocked trycloudflare'
          : 'https://auto-fallback-77.a.free.pinggy.link',
      onExit: () => () => undefined,
      urlPollMs: 5,
      urlTimeoutMs: 500,
    });

    const record = await manager.start({ targetPort: 4444, provider: 'auto', actor: 'test' });
    expect(record.state).toBe('running');
    expect(record.provider).toBe('pinggy');
    expect(record.publicUrl).toBe('https://auto-fallback-77.a.free.pinggy.link');
    expect(manager.list()).toHaveLength(1);
  });

  it('rejects DNS-blocked trycloudflare URL during startup reachability verification and fails over to pinggy', async () => {
    let attempt = 0;
    const exited = new Set<string>();
    const manager = new TunnelManager({
      enableProviderRuntime: false,
      verifyReachabilityOnStart: true,
      verifyReachabilityFn: async (publicUrl) => {
        if (publicUrl.includes('.trycloudflare.com')) {
          return {
            reachable: false,
            checkedUrl: `${publicUrl}/healthz`,
            hostname: 'franklin-coffee-heard-footage.trycloudflare.com',
            latencyMs: 38,
            reason: 'DNS_ISP_BLOCKED',
            messageVi: 'Nhà mạng đang chặn DNS *.trycloudflare.com (ERR_NAME_NOT_RESOLVED).',
            messageEn: 'ISP DNS blocked *.trycloudflare.com.',
          };
        }
        return {
          reachable: true,
          checkedUrl: `${publicUrl}/healthz`,
          hostname: 'live-443.a.free.pinggy.link',
          statusCode: 200,
          latencyMs: 42,
          messageVi: 'Tunnel hoạt động tốt.',
          messageEn: 'Tunnel online.',
        };
      },
      spawn: () => {
        attempt += 1;
        return { sessionId: `sess_${attempt}`, pid: 9500 + attempt };
      },
      stopSession: (sessionId) => {
        // Simulate asynchronous child exit 20ms after stopSession
        setTimeout(() => exited.add(sessionId), 20);
      },
      hasObservedExit: (sessionId) => exited.has(sessionId),
      readSession: (sessionId) =>
        sessionId === 'sess_1'
          ? 'https://franklin-coffee-heard-footage.trycloudflare.com\nINF Registered tunnel connection'
          : 'https://live-443.a.free.pinggy.link',
      onExit: (sessionId, cb) => {
        const timer = setInterval(() => {
          if (exited.has(sessionId)) {
            clearInterval(timer);
            cb();
          }
        }, 10);
        timer.unref();
        return () => clearInterval(timer);
      },
      urlPollMs: 5,
      urlTimeoutMs: 1_500,
    });

    const record = await manager.start({ targetPort: 4445, provider: 'auto', actor: 'test' });
    expect(record.state).toBe('running');
    expect(record.provider).toBe('pinggy');
    expect(record.publicUrl).toBe('https://live-443.a.free.pinggy.link');
    expect(attempt).toBe(2);
  });

  it('detects reverse SSH and localtunnel-bridge ports in tunnel exposure scanner', () => {
    const res = detectTunnelExposureFrom([
      'ssh -T -R 80:127.0.0.1:7410 nokey@localhost.run',
      'ssh -T -p 443 -R0:127.0.0.1:4444 free@a.pinggy.io',
      'node /opt/dist/tunnels/localtunnel-bridge.js --port 4445',
    ]);
    expect(res.exposed).toBe(true);
    expect(res.exposedPorts).toEqual([4444, 4445, 7410]);
  });
});
