import { createServer } from 'node:http';
import { describe, expect, it } from 'vitest';
import { verifyTunnelReachability } from '../../src/tunnels/tunnel-reachability.js';

describe('verifyTunnelReachability', () => {
  it('diagnoses DNS_ISP_BLOCKED when OS DNS fails with ENOTFOUND while public DoH resolves', async () => {
    const res = await verifyTunnelReachability(
      'https://franklin-coffee-heard-footage.trycloudflare.com',
      {
        retries: 1,
        lookupFn: async () => {
          const err = new Error('getaddrinfo ENOTFOUND franklin-coffee-heard-footage.trycloudflare.com');
          Object.assign(err, { code: 'ENOTFOUND' });
          throw err;
        },
        dohCheckFn: async () => true,
      },
    );
    expect(res.reachable).toBe(false);
    expect(res.reason).toBe('DNS_ISP_BLOCKED');
    expect(res.messageVi).toContain('ERR_NAME_NOT_RESOLVED');
  });

  it('diagnoses DNS_NOT_REGISTERED when both OS DNS and public DoH fail', async () => {
    const res = await verifyTunnelReachability(
      'https://dead-edge-tunnel.trycloudflare.com',
      {
        retries: 1,
        lookupFn: async () => {
          throw new Error('ENOTFOUND');
        },
        dohCheckFn: async () => false,
      },
    );
    expect(res.reachable).toBe(false);
    expect(res.reason).toBe('DNS_NOT_REGISTERED');
    expect(res.messageVi).toContain('7844');
  });

  it('verifies live HTTP /healthz reachability (200 OK) and diagnoses HTTP 502 ORIGIN_UNREACHABLE', async () => {
    let returnStatus = 200;
    const srv = createServer((_req, res) => {
      res.writeHead(returnStatus, {
        'content-type': 'application/json',
        'x-folderforge-instance-id': 'flt_test_99',
      });
      res.end(JSON.stringify({ ok: returnStatus === 200, instanceId: 'flt_test_99' }));
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const okRes = await verifyTunnelReachability(`http://127.0.0.1:${port}`, {
        retries: 1,
        timeoutMs: 2_000,
      });
      expect(okRes.reachable).toBe(true);
      expect(okRes.statusCode).toBe(200);
      expect(okRes.instanceId).toBe('flt_test_99');

      returnStatus = 502;
      const badOrigin = await verifyTunnelReachability(`http://127.0.0.1:${port}`, {
        retries: 1,
        timeoutMs: 2_000,
      });
      expect(badOrigin.reachable).toBe(false);
      expect(badOrigin.reason).toBe('ORIGIN_UNREACHABLE');
      expect(badOrigin.statusCode).toBe(502);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('polls DoH first (preferDohFirst) without poisoning OS DNS cache, and verifies custom domain via allowDohEdgeFallback when ISP DNS returns ENOTFOUND', async () => {
    const seenHosts: string[] = [];
    const srv = createServer((req, res) => {
      seenHosts.push(String(req.headers.host ?? ''));
      res.writeHead(200, {
        'content-type': 'application/json',
        'x-folderforge-instance-id': 'flt_41a4feaa',
      });
      res.end(JSON.stringify({ ok: true, instanceId: 'flt_41a4feaa' }));
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    let dohAttempts = 0;
    let osLookupCalls = 0;
    let flushCalls = 0;

    try {
      const res = await verifyTunnelReachability(
        `http://mcp.musashishao.tech:${port}`,
        {
          retries: 3,
          retryDelayMs: 10,
          timeoutMs: 2_000,
          preferDohFirst: true,
          allowDohEdgeFallback: true,
          dohResolveFn: async () => {
            dohAttempts += 1;
            if (dohAttempts < 3) {
              return { resolved: false };
            }
            return { resolved: true, ipv4: '127.0.0.1', hasCname: true };
          },
          lookupFn: async () => {
            osLookupCalls += 1;
            const err = new Error('getaddrinfo ENOTFOUND mcp.musashishao.tech');
            Object.assign(err, { code: 'ENOTFOUND' });
            throw err;
          },
          flushDnsFn: () => {
            flushCalls += 1;
          },
        },
      );

      expect(dohAttempts).toBe(3);
      // OS lookup was NOT called on attempts 1..2 while DoH was still propagating,
      // and on attempt 3 it tried once, flushed DNS once, and retried once (total 2 calls).
      expect(osLookupCalls).toBe(2);
      expect(flushCalls).toBe(1);
      expect(res.reachable).toBe(true);
      expect(res.resolvedViaDoh).toBe(true);
      expect(res.localDnsPending).toBe(true);
      expect(res.statusCode).toBe(200);
      expect(res.instanceId).toBe('flt_41a4feaa');
      expect(seenHosts[0]).toBe(`mcp.musashishao.tech:${port}`);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});
