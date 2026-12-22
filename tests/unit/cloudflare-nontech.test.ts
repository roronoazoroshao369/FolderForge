import { afterEach, describe, expect, it } from 'vitest';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CLOUDFLARE_CREATE_TOKEN_DEEPLINK,
  CloudflareApiError,
  makeCloudflareClient,
} from '../../src/cloudflare/api-client.js';
import {
  clearCloudflareConnectorConfig,
  cloudflareConfigPath,
  cloudflareConnectorConfigPath,
  extractCloudflareConnectorToken,
  loadCloudflareConfig,
  loadCloudflareConnectorConfig,
  maskedCloudflareConfig,
  normalizePublicHostname,
  saveCloudflareConfig,
  saveCloudflareConnectorConfig,
} from '../../src/cloudflare/config-store.js';
import { TunnelManager } from '../../src/tunnels/tunnel-manager.js';
import { defaultConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import { startDashboard } from '../../src/dashboard/server.js';
import { buildRegistry } from '../../src/tools/index.js';

interface CapturedRequest {
  method: string;
  url: string;
  body?: unknown;
  auth?: string;
}

function makeConnectorTokenFixture(payload: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}

async function closeHttpServer(server: Server): Promise<void> {
  if (!server.listening) return;
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

describe('Cloudflare Non-Tech Auto-Discovery, Safe CNAME Upsert & Zero-Trust Connector', () => {
  const tempDirs: string[] = [];
  const servers: Server[] = [];

  const makeTempDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'ff-cf-nontech-'));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(async () => {
    delete process.env['FOLDERFORGE_CF_API_BASE_URL'];
    for (const srv of servers.splice(0)) {
      await closeHttpServer(srv);
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('api-client: deeplink, dual User/Account token verification & zone discovery', () => {
    it('exports pre-filled Cloudflare API token creation deeplink with argotunnel+dns+zone permissions', () => {
      expect(CLOUDFLARE_CREATE_TOKEN_DEEPLINK).toContain(
        'https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=',
      );
      const url = new URL(CLOUDFLARE_CREATE_TOKEN_DEEPLINK);
      const rawPerms = url.searchParams.get('permissionGroupKeys');
      expect(rawPerms).toBeTruthy();
      const parsed = JSON.parse(rawPerms ?? '[]') as Array<{ key: string; type: string }>;
      expect(parsed).toEqual([
        { key: 'argotunnel', type: 'edit' },
        { key: 'dns', type: 'edit' },
        { key: 'zone', type: 'read' },
      ]);
      expect(url.searchParams.get('name')).toBe('FolderForge MCP Tunnel');
      expect(url.searchParams.get('accountId')).toBe('*');
      expect(url.searchParams.get('zoneId')).toBe('all');
    });

    it('verifies a User API Token and discovers active zones', async () => {
      const calls: CapturedRequest[] = [];
      const fetchImpl = (async (input: unknown, init?: { method?: string; headers?: Record<string, string> }) => {
        const url = String(input);
        calls.push({
          method: init?.method ?? 'GET',
          url,
          ...(init?.headers?.['authorization'] !== undefined ? { auth: init.headers['authorization'] } : {}),
        });
        if (url.endsWith('/user/tokens/verify')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ success: true, result: { id: 'usr-tok', status: 'active' } }),
          } as Response;
        }
        if (url.includes('/zones?status=active&per_page=50')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              result: [
                {
                  id: 'zone-alpha',
                  name: 'Alpha.Example.COM',
                  status: 'active',
                  account: { id: 'acc-alpha', name: 'Alpha Org' },
                },
              ],
            }),
          } as Response;
        }
        return {
          ok: false,
          status: 404,
          json: async () => ({ success: false, errors: [{ message: 'not found' }] }),
        } as Response;
      }) as typeof fetch;

      const client = makeCloudflareClient('cf_user_tok_1234', {
        baseUrl: 'https://cf.local/client/v4',
        fetchImpl,
      });

      const discovery = await client.discoverZones();
      expect(discovery).toEqual({
        tokenType: 'user',
        tokenStatus: 'active',
        zones: [
          {
            zoneId: 'zone-alpha',
            domain: 'alpha.example.com',
            accountId: 'acc-alpha',
            accountName: 'Alpha Org',
            status: 'active',
          },
        ],
      });
      expect(calls.map((c) => c.url)).toEqual([
        'https://cf.local/client/v4/user/tokens/verify',
        'https://cf.local/client/v4/zones?status=active&per_page=50',
      ]);
    });

    it('supports Account API Tokens via /zones fallback + /accounts/:id/tokens/verify without duplicate /zones fetch', async () => {
      const calls: CapturedRequest[] = [];
      const fetchImpl = (async (input: unknown, init?: { method?: string }) => {
        const url = String(input);
        calls.push({ method: init?.method ?? 'GET', url });
        if (url.endsWith('/user/tokens/verify')) {
          return {
            ok: false,
            status: 400,
            json: async () => ({
              success: false,
              errors: [{ code: 1000, message: 'Invalid API Token' }],
            }),
          } as Response;
        }
        if (url.includes('/zones?status=active&per_page=50')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              result: [
                {
                  id: 'zone-acc-1',
                  name: 'corp.vn',
                  status: 'active',
                  account: { id: 'acc-999', name: 'Corp VN' },
                },
              ],
            }),
          } as Response;
        }
        if (url.endsWith('/accounts/acc-999/tokens/verify')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ success: true, result: { id: 'acc-tok', status: 'active' } }),
          } as Response;
        }
        return {
          ok: false,
          status: 404,
          json: async () => ({ success: false, errors: [{ message: 'not found' }] }),
        } as Response;
      }) as typeof fetch;

      const client = makeCloudflareClient('cf_acc_tok_9999', {
        baseUrl: 'https://cf.local/client/v4',
        fetchImpl,
      });

      const discovery = await client.discoverZones();
      expect(discovery.tokenType).toBe('account');
      expect(discovery.tokenStatus).toBe('active');
      expect(discovery.zones).toHaveLength(1);
      expect(discovery.zones[0]).toEqual({
        zoneId: 'zone-acc-1',
        domain: 'corp.vn',
        accountId: 'acc-999',
        accountName: 'Corp VN',
        status: 'active',
      });
      // /zones must only be called ONCE!
      expect(calls.filter((c) => c.url.includes('/zones'))).toHaveLength(1);
    });

    it('falls back to zones-verified when scoped token succeeds on /zones but /accounts/:id/tokens/verify returns 403', async () => {
      const fetchImpl = (async (input: unknown) => {
        const url = String(input);
        if (url.endsWith('/user/tokens/verify')) {
          return {
            ok: false,
            status: 403,
            json: async () => ({ success: false, errors: [{ message: 'user verify forbidden' }] }),
          } as Response;
        }
        if (url.includes('/zones?status=active&per_page=50')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              result: [
                {
                  id: 'zone-scoped',
                  name: 'scoped.dev',
                  status: 'active',
                  account: { id: 'acc-scoped' },
                },
              ],
            }),
          } as Response;
        }
        if (url.endsWith('/accounts/acc-scoped/tokens/verify')) {
          return {
            ok: false,
            status: 403,
            json: async () => ({ success: false, errors: [{ message: 'endpoint not permitted' }] }),
          } as Response;
        }
        return { ok: false, status: 404, json: async () => ({ success: false }) } as Response;
      }) as typeof fetch;

      const client = makeCloudflareClient('cf_scoped_tok', {
        baseUrl: 'https://cf.local/client/v4',
        fetchImpl,
      });
      const verified = await client.verifyToken();
      expect(verified).toEqual({ tokenType: 'zones-verified', status: 'active' });
    });

    it('rethrows original userVerifyErr when /zones lacks full { name, account.id } fields', async () => {
      const fetchImpl = (async (input: unknown) => {
        const url = String(input);
        if (url.endsWith('/user/tokens/verify')) {
          return {
            ok: false,
            status: 403,
            json: async () => ({ success: false, errors: [{ message: 'invalid token' }] }),
          } as Response;
        }
        if (url.includes('/zones')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ success: true, result: [{ id: 'zone-1' }] }),
          } as Response;
        }
        return {
          ok: false,
          status: 404,
          json: async () => ({ success: false, errors: [{ message: 'not found' }] }),
        } as Response;
      }) as typeof fetch;

      const client = makeCloudflareClient('bad_token', {
        baseUrl: 'https://cf.local/client/v4',
        fetchImpl,
      });
      await expect(client.verifyToken('acc1')).rejects.toThrow(/invalid token/);
    });
  });

  describe('api-client: Safe DNS CNAME Upsert & non-tunnel record protection', () => {
    it('creates a new DNS CNAME record with upserted: false when no conflict exists', async () => {
      const calls: CapturedRequest[] = [];
      const fetchImpl = (async (input: unknown, init?: { method?: string; body?: string }) => {
        calls.push({
          method: init?.method ?? 'GET',
          url: String(input),
          ...(init?.body ? { body: JSON.parse(init.body) } : {}),
        });
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, result: { id: 'dns-fresh-1' } }),
        } as Response;
      }) as typeof fetch;

      const client = makeCloudflareClient('tok', { baseUrl: 'https://cf.local/v4', fetchImpl });
      const res = await client.createDnsRecord('zone-1', 'mcp.example.com', 'tun-new');
      expect(res).toEqual({ id: 'dns-fresh-1', upserted: false });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.method).toBe('POST');
    });

    it('safely upserts via PUT when an older .cfargotunnel.com CNAME already exists on the hostname', async () => {
      const calls: CapturedRequest[] = [];
      const fetchImpl = (async (input: unknown, init?: { method?: string; body?: string }) => {
        const method = init?.method ?? 'GET';
        const url = String(input);
        calls.push({
          method,
          url,
          ...(init?.body ? { body: JSON.parse(init.body) } : {}),
        });

        if (method === 'POST' && url.endsWith('/zones/zone-1/dns_records')) {
          return {
            ok: false,
            status: 400,
            json: async () => ({
              success: false,
              errors: [{ code: 81053, message: 'An A, AAAA, or CNAME record with that host already exists.' }],
            }),
          } as Response;
        }
        if (method === 'GET' && url.includes('/zones/zone-1/dns_records?name=mcp.example.com')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              result: [
                {
                  id: 'dns-stale-99',
                  type: 'CNAME',
                  name: 'mcp.example.com',
                  content: 'old-tunnel-uuid.cfargotunnel.com',
                  proxied: true,
                },
              ],
            }),
          } as Response;
        }
        if (method === 'PUT' && url.endsWith('/zones/zone-1/dns_records/dns-stale-99')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              result: { id: 'dns-stale-99' },
            }),
          } as Response;
        }
        throw new Error(`Unexpected call: ${method} ${url}`);
      }) as typeof fetch;

      const client = makeCloudflareClient('tok', { baseUrl: 'https://cf.local/v4', fetchImpl });
      const res = await client.createDnsRecord('zone-1', 'mcp.example.com', 'new-tunnel-uuid');
      expect(res).toEqual({ id: 'dns-stale-99', upserted: true });
      expect(calls.map((c) => c.method)).toEqual(['POST', 'GET', 'PUT']);
      expect(calls[2]?.body).toEqual({
        type: 'CNAME',
        name: 'mcp.example.com',
        content: 'new-tunnel-uuid.cfargotunnel.com',
        proxied: true,
        comment: 'Managed by FolderForge Mission Control',
      });
    });

    it('skips redundant PUT when existing tunnel CNAME already points to the same tunnel and is proxied', async () => {
      const calls: CapturedRequest[] = [];
      const fetchImpl = (async (input: unknown, init?: { method?: string }) => {
        const method = init?.method ?? 'GET';
        const url = String(input);
        calls.push({ method, url });
        if (method === 'POST') {
          return {
            ok: false,
            status: 409,
            json: async () => ({
              success: false,
              errors: [{ code: 81057, message: 'The record already exists.' }],
            }),
          } as Response;
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            result: [
              {
                id: 'dns-same-1',
                type: 'CNAME',
                name: 'mcp.example.com',
                content: 'same-tun.cfargotunnel.com',
                proxied: true,
              },
            ],
          }),
        } as Response;
      }) as typeof fetch;

      const client = makeCloudflareClient('tok', { baseUrl: 'https://cf.local/v4', fetchImpl });
      const res = await client.createDnsRecord('zone-1', 'mcp.example.com', 'same-tun');
      expect(res).toEqual({ id: 'dns-same-1', upserted: true });
      expect(calls.map((c) => c.method)).toEqual(['POST', 'GET']);
    });

    it('refuses to overwrite non-tunnel A or third-party CNAME records with 409 Vietnamese guidance', async () => {
      const calls: CapturedRequest[] = [];
      const fetchImpl = (async (input: unknown, init?: { method?: string }) => {
        const method = init?.method ?? 'GET';
        const url = String(input);
        calls.push({ method, url });
        if (method === 'POST') {
          return {
            ok: false,
            status: 400,
            json: async () => ({
              success: false,
              errors: [{ code: 81053, message: 'Record already exists' }],
            }),
          } as Response;
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            result: [
              {
                id: 'dns-shopify',
                type: 'CNAME',
                name: 'shop.example.com',
                content: 'shops.myshopify.com',
                proxied: true,
              },
            ],
          }),
        } as Response;
      }) as typeof fetch;

      const client = makeCloudflareClient('tok', { baseUrl: 'https://cf.local/v4', fetchImpl });
      const caught = await client
        .createDnsRecord('zone-1', 'shop.example.com', 'tun-123')
        .catch((e: unknown) => e);
      expect(caught).toBeInstanceOf(CloudflareApiError);
      expect((caught as CloudflareApiError).status).toBe(409);
      expect((caught as CloudflareApiError).message).toContain('shops.myshopify.com');
      expect((caught as CloudflareApiError).message).toContain('mcp.example.com');
      expect(calls.some((c) => c.method === 'PUT')).toBe(false);
    });
  });

  describe('config-store: hostname normalization, connector token extraction & 0600 storage', () => {
    it('normalizes pasted URLs and hostnames cleanly and rejects malformed inputs', () => {
      expect(normalizePublicHostname('  HTTPS://MCP.MyDomain.VN:8443/mcp?token=abc#top ')).toBe(
        'mcp.mydomain.vn',
      );
      expect(normalizePublicHostname('http://sub.agent.co.uk/')).toBe('sub.agent.co.uk');
      expect(normalizePublicHostname('api.example.com.')).toBe('api.example.com');
      expect(normalizePublicHostname('')).toBeNull();
      expect(normalizePublicHostname('not a domain')).toBeNull();
      expect(normalizePublicHostname('localhost')).toBeNull();
      expect(normalizePublicHostname('127.0.0.1')).toBeNull();
      expect(normalizePublicHostname('user@mcp.example.com')).toBeNull();
    });

    it('extracts connector tokens and decodes {a,t} metadata from raw tokens and full CLI commands', () => {
      const rawToken = makeConnectorTokenFixture({
        a: 'acc-zt-001',
        t: 'tun-zt-999',
        s: 'super-secret-bytes',
      });
      expect(rawToken.startsWith('eyJ')).toBe(true);

      expect(extractCloudflareConnectorToken(rawToken)).toEqual({
        token: rawToken,
        accountId: 'acc-zt-001',
        tunnelId: 'tun-zt-999',
      });

      expect(
        extractCloudflareConnectorToken(`cloudflared.exe service install ${rawToken}`),
      ).toEqual({
        token: rawToken,
        accountId: 'acc-zt-001',
        tunnelId: 'tun-zt-999',
      });

      expect(
        extractCloudflareConnectorToken(`sudo cloudflared service install "${rawToken}"`),
      ).toEqual({
        token: rawToken,
        accountId: 'acc-zt-001',
        tunnelId: 'tun-zt-999',
      });

      expect(
        extractCloudflareConnectorToken(
          `cloudflared tunnel --no-autoupdate run --token ${rawToken}`,
        ),
      ).toEqual({
        token: rawToken,
        accountId: 'acc-zt-001',
        tunnelId: 'tun-zt-999',
      });

      const nonJsonFixture = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9';
      expect(extractCloudflareConnectorToken(nonJsonFixture)).toEqual({
        token: nonJsonFixture,
      });

      expect(extractCloudflareConnectorToken('no-token-here')).toBeNull();
    });

    it('persists API config and Connector config at 0600 and never leaks secrets in maskedCloudflareConfig', () => {
      const root = makeTempDir();
      const before = maskedCloudflareConfig(root);
      expect(before.configured).toBe(false);
      expect(before.createTokenUrl).toBe(CLOUDFLARE_CREATE_TOKEN_DEEPLINK);
      expect(before.connector).toEqual({ configured: false });

      const secretApiToken = 'cf_secret_api_token_9876';
      saveCloudflareConfig(root, {
        accountId: 'acc-1',
        accountName: 'Main Org',
        zoneId: 'zone-1',
        domain: 'example.com',
        apiToken: secretApiToken,
        tokenType: 'account',
        zones: [{ zoneId: 'zone-1', domain: 'example.com', accountId: 'acc-1', status: 'active' }],
        linkedAt: '2026-12-21T00:00:00.000Z',
      });
      expect(statSync(cloudflareConfigPath(root)).mode & 0o777).toBe(0o600);
      expect(loadCloudflareConfig(root)?.tokenType).toBe('account');

      const secretConnector = makeConnectorTokenFixture({
        a: 'acc-zt',
        t: 'tun-zt',
        s: 'top-secret-zt-key',
      });
      saveCloudflareConnectorConfig(root, {
        connectorToken: secretConnector,
        hostname: 'zt.example.com',
        tunnelId: 'tun-zt',
        accountId: 'acc-zt',
        linkedAt: '2026-12-21T01:00:00.000Z',
      });
      expect(statSync(cloudflareConnectorConfigPath(root)).mode & 0o777).toBe(0o600);
      expect(loadCloudflareConnectorConfig(root)?.hostname).toBe('zt.example.com');

      const masked = maskedCloudflareConfig(root);
      expect(masked.configured).toBe(true);
      expect(masked.accountName).toBe('Main Org');
      expect(masked.tokenType).toBe('account');
      expect(masked.connector?.configured).toBe(true);
      expect(masked.connector?.hostname).toBe('zt.example.com');
      expect(masked.connector?.tunnelId).toBe('tun-zt');

      const serialized = JSON.stringify(masked);
      expect(serialized).not.toContain(secretApiToken);
      expect(serialized).not.toContain(secretConnector);

      clearCloudflareConnectorConfig(root);
      expect(loadCloudflareConnectorConfig(root)).toBeNull();
      expect(maskedCloudflareConfig(root).connector).toEqual({ configured: false });
    });
  });

  describe('TunnelManager: startConnector, setConnectorHostname & startNamed verifyReachabilityOnStart', () => {
    it('starts a connector tunnel from pasted CLI command, updates hostname dynamically, and stops/dismisses without API deletion', async () => {
      const spawned: string[] = [];
      let exited = false;
      const manager = new TunnelManager({
        spawn: (cmd) => {
          spawned.push(cmd);
          return { sessionId: 'conn-sess-1', pid: 7777 };
        },
        stopSession: () => {
          exited = true;
        },
        hasObservedExit: () => exited,
        readSession: () => '2026-12-21T00:00:00Z INF Registered tunnel connection connIndex=0',
        onExit: () => () => undefined,
        urlPollMs: 5,
        urlTimeoutMs: 2_000,
      });

      const rawTok = makeConnectorTokenFixture({ a: 'acc-1', t: 'tun-1', s: 'sec-1' });
      const record = await manager.startConnector({
        targetPort: 7420,
        connectorToken: `sudo cloudflared service install "${rawTok}"`,
        actor: 'operator',
      });

      expect(record.state).toBe('running');
      expect(record.kind).toBe('named');
      expect(record.provider).toBe('cloudflare');
      expect(record.authSource).toBe('connector-token');
      expect(record.publicUrl).toBeUndefined();
      expect(record.cfTunnelId).toBeUndefined();
      expect(record.dnsRecordId).toBeUndefined();
      expect(spawned[0]).toContain('tunnel --protocol http2 --no-autoupdate run --token');
      expect(spawned[0]).toContain(rawTok);

      const updated = manager.setConnectorHostname(
        record.id,
        'https://MCP-ZeroTrust.Example.com:443/mcp',
      );
      expect(updated.hostname).toBe('mcp-zerotrust.example.com');
      expect(updated.publicUrl).toBe('https://mcp-zerotrust.example.com');

      const stopped = manager.stop(record.id);
      expect(stopped.state).toBe('stopped');
      expect(manager.dismiss(record.id)).toEqual({ dismissed: record.id });
    });

    it('verifies live reachability on startNamed when verifyReachabilityOnStart is true and rolls back on DNS failure', async () => {
      const cfCalls: string[] = [];
      const hook = {
        loadConfig: () => ({
          accountId: 'acc-1',
          zoneId: 'zone-1',
          domain: 'example.com',
          apiToken: 'tok-1',
          linkedAt: '2026-12-21T00:00:00.000Z',
        }),
        makeClient: () => ({
          createTunnel: async () => {
            cfCalls.push('createTunnel');
            return { id: 'cf-tun-live', token: 'tun-tok-live' };
          },
          putTunnelIngress: async () => {
            cfCalls.push('putTunnelIngress');
          },
          createDnsRecord: async () => {
            cfCalls.push('createDnsRecord');
            return { id: 'dns-live', upserted: true };
          },
          deleteDnsRecord: async () => {
            cfCalls.push('deleteDnsRecord');
          },
          deleteTunnel: async () => {
            cfCalls.push('deleteTunnel');
          },
        }),
      };

      // Case 1: Reachability passes when ORIGIN_UNREACHABLE (edge resolves, local MCP not bound yet)
      let exitedOk = false;
      const okManager = new TunnelManager({
        spawn: () => ({ sessionId: 's-ok', pid: 1111 }),
        stopSession: () => {
          exitedOk = true;
        },
        hasObservedExit: () => exitedOk,
        readSession: () => 'INF Registered tunnel connection connIndex=0',
        onExit: () => () => undefined,
        cloudflare: hook,
        verifyReachabilityOnStart: true,
        verifyReachabilityFn: async (publicUrl) => ({
          reachable: false,
          checkedUrl: `${publicUrl}/healthz`,
          hostname: 'mcp.example.com',
          latencyMs: 12,
          reason: 'ORIGIN_UNREACHABLE',
          messageVi: 'Origin unreachable',
          messageEn: 'Origin unreachable',
        }),
        urlPollMs: 5,
        urlTimeoutMs: 2_000,
      });

      const liveRec = await okManager.startNamed({
        targetPort: 7430,
        hostname: 'https://MCP.Example.com/mcp',
      });
      expect(liveRec.state).toBe('running');
      expect(liveRec.authSource).toBe('api-token');
      expect(liveRec.dnsUpserted).toBe(true);
      expect(liveRec.publicUrl).toBe('https://mcp.example.com');

      // Case 2: Local ISP DNS lags (DNS_ISP_BLOCKED) AFTER cloudflared registers NAMED_UP ->
      // NEVER destructively delete the working Cloudflare Tunnel & CNAME; keep running + attach reachabilityWarning!
      cfCalls.length = 0;
      let exitedLag = false;
      const lagManager = new TunnelManager({
        spawn: () => ({ sessionId: 's-lag', pid: 2222 }),
        stopSession: () => {
          exitedLag = true;
        },
        hasObservedExit: () => exitedLag,
        readSession: () => 'INF Registered tunnel connection connIndex=0',
        onExit: () => () => undefined,
        cloudflare: hook,
        verifyReachabilityOnStart: true,
        verifyReachabilityFn: async (publicUrl) => ({
          reachable: false,
          checkedUrl: `${publicUrl}/healthz`,
          hostname: 'lagging.example.com',
          latencyMs: 25,
          reason: 'DNS_ISP_BLOCKED',
          messageVi: 'DNS nhà mạng đang cập nhật bản ghi mới cho lagging.example.com.',
          messageEn: 'Local ISP DNS still propagating.',
        }),
        urlPollMs: 5,
        urlTimeoutMs: 2_000,
      });

      const lagRec = await lagManager.startNamed({
        targetPort: 7431,
        hostname: 'lagging.example.com',
      });
      expect(lagRec.state).toBe('running');
      expect(lagRec.publicUrl).toBe('https://lagging.example.com');
      expect(lagRec.reachabilityWarning).toContain('lagging.example.com');
      expect(cfCalls).toEqual(['createTunnel', 'putTunnelIngress', 'createDnsRecord']);

      // Case 3: cloudflared times out BEFORE registering NAMED_UP -> rolls back DNS + tunnel cleanly
      cfCalls.length = 0;
      let exitedDead = false;
      const deadManager = new TunnelManager({
        spawn: () => ({ sessionId: 's-dead', pid: 3333 }),
        stopSession: () => {
          exitedDead = true;
        },
        hasObservedExit: () => exitedDead,
        readSession: () => 'INF Starting tunnel connector...',
        onExit: () => () => undefined,
        cloudflare: hook,
        verifyReachabilityOnStart: true,
        urlPollMs: 5,
        urlTimeoutMs: 40,
      });

      await expect(
        deadManager.startNamed({ targetPort: 7432, hostname: 'dead.example.com' }),
      ).rejects.toThrow(/Timed out/);
      expect(cfCalls).toEqual([
        'createTunnel',
        'putTunnelIngress',
        'createDnsRecord',
        'deleteDnsRecord',
        'deleteTunnel',
      ]);
    });
  });

  describe('dashboard server: /cloudflare/discover, zero-reentry switch, /cloudflare/connector & secret redaction', () => {
    it('auto-discovers zones, switches multi-zone domains without token re-entry, runs connector tunnels, and redacts secrets everywhere', async () => {
      let zonesMode: 'single' | 'multi' = 'single';
      const cfServer = createServer((req, res) => {
        res.setHeader('content-type', 'application/json');
        if (req.url?.startsWith('/user/tokens/verify')) {
          res.statusCode = 400;
          res.end(JSON.stringify({ success: false, errors: [{ message: 'Invalid API Token' }] }));
          return;
        }
        if (req.url?.startsWith('/zones/z-two/dns_records')) {
          res.end(
            JSON.stringify({
              success: true,
              result: req.method === 'GET' ? [] : { id: 'dns-gemini-2' },
            }),
          );
          return;
        }
        if (req.url?.startsWith('/zones')) {
          const zones =
            zonesMode === 'single'
              ? [
                  {
                    id: 'z-one',
                    name: 'one.example.com',
                    status: 'active',
                    account: { id: 'acc-auto', name: 'Auto Account' },
                  },
                ]
              : [
                  {
                    id: 'z-one',
                    name: 'one.example.com',
                    status: 'active',
                    account: { id: 'acc-auto', name: 'Auto Account' },
                  },
                  {
                    id: 'z-two',
                    name: 'two.example.org',
                    status: 'active',
                    account: { id: 'acc-auto', name: 'Auto Account' },
                  },
                ];
          res.end(JSON.stringify({ success: true, result: zones }));
          return;
        }
        if (req.url?.startsWith('/accounts/acc-auto/tokens/verify')) {
          res.end(JSON.stringify({ success: true, result: { id: 'tok-acc', status: 'active' } }));
          return;
        }
        if (req.url === '/accounts/acc-auto/cfd_tunnel' && req.method === 'POST') {
          res.end(
            JSON.stringify({
              success: true,
              result: { id: 'cf-tun-gemini-1', token: 'eyJ_cf_tun_gemini_tok' },
            }),
          );
          return;
        }
        if (req.url?.endsWith('/configurations') && req.method === 'PUT') {
          res.end(JSON.stringify({ success: true, result: { version: 1 } }));
          return;
        }
        if (req.url?.endsWith('/token') && req.method === 'GET') {
          res.end(JSON.stringify({ success: true, result: 'eyJ_cf_tun_gemini_tok' }));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ success: false, errors: [{ message: 'not found' }] }));
      });
      cfServer.listen(0, '127.0.0.1');
      await once(cfServer, 'listening');
      servers.push(cfServer);
      process.env['FOLDERFORGE_CF_API_BASE_URL'] =
        `http://127.0.0.1:${(cfServer.address() as AddressInfo).port}`;

      const root = makeTempDir();
      const cfg = defaultConfig(root);
      cfg.policy.defaultMode = 'dev';
      const container = new Container(cfg);

      // Wire deterministic in-memory TunnelManager so no real cloudflared process is spawned
      const exitedSessions = new Set<string>();
      let seq = 0;
      const stubTunnels = new TunnelManager({
        spawn: (command) => {
          seq += 1;
          const sid = `stub_sess_${seq}`;
          // Also mirror command into a fake process entry check via audit/processes
          void command;
          return { sessionId: sid, pid: 9000 + seq };
        },
        stopSession: (sid) => {
          exitedSessions.add(sid);
        },
        hasObservedExit: (sid) => exitedSessions.has(sid),
        readSession: () => 'INF Registered tunnel connection connIndex=0',
        onExit: () => () => undefined,
        cloudflare: {
          loadConfig: () => loadCloudflareConfig(root),
          makeClient: (apiToken) => makeCloudflareClient(apiToken),
        },
        urlPollMs: 5,
        urlTimeoutMs: 2_000,
      });
      Object.assign(container, { tunnels: stubTunnels });

      const registry = buildRegistry(container);
      const dash = startDashboard(container, registry, { host: '127.0.0.1', port: 0 });
      if (!dash.listening) await once(dash, 'listening');
      servers.push(dash);
      const baseUrl = `http://127.0.0.1:${(dash.address() as AddressInfo).port}`;

      const callApi = async (path: string, body?: unknown, method = 'POST') => {
        const res = await fetch(`${baseUrl}${path}`, {
          method,
          headers: { 'content-type': 'application/json' },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        const text = await res.text();
        return {
          status: res.status,
          text,
          json: JSON.parse(text) as Record<string, unknown>,
        };
      };

      // 1. Single-zone 1-field auto-discovery & auto-save
      const secretApiTok = 'cf_account_token_secret_5555';
      const discSingle = await callApi('/cloudflare/discover', { apiToken: secretApiTok });
      expect(discSingle.status).toBe(200);
      expect(discSingle.json['autoLinked']).toBe(true);
      expect(discSingle.json['tokenType']).toBe('account');
      expect(discSingle.text).not.toContain(secretApiTok);
      expect(existsSync(cloudflareConfigPath(root))).toBe(true);

      // 2. Multi-zone discovery + 409 selection prompt + zero-reentry domain switch
      zonesMode = 'multi';
      const multiConfig = await callApi('/cloudflare/config', { apiToken: secretApiTok });
      expect(multiConfig.status).toBe(409);
      expect(multiConfig.json['error']).toBe('multiple_zones_select_required');

      const pickedFirst = await callApi('/cloudflare/config', {
        apiToken: secretApiTok,
        zoneId: 'z-one',
      });
      expect(pickedFirst.status).toBe(200);
      expect(pickedFirst.json['domain']).toBe('one.example.com');

      const switchedSecond = await callApi('/cloudflare/config', {
        domain: 'two.example.org',
      });
      expect(switchedSecond.status).toBe(200);
      expect(switchedSecond.json['domain']).toBe('two.example.org');
      expect(switchedSecond.json['zoneId']).toBe('z-two');
      expect(switchedSecond.text).not.toContain(secretApiTok);

      // 3. Connector config + POST /tunnels connector launch + POST /tunnels/:id/hostname
      const secretConnTok = makeConnectorTokenFixture({
        a: 'acc-zt-77',
        t: 'tun-zt-88',
        s: 'ultra-secret-connector-payload',
      });
      const savedConn = await callApi('/cloudflare/connector', {
        connectorToken: `cloudflared service install ${secretConnTok}`,
        hostname: 'https://ZT-Init.Example.org/mcp',
      });
      expect(savedConn.status).toBe(200);
      expect((savedConn.json['connector'] as Record<string, unknown>)?.['configured']).toBe(true);
      expect((savedConn.json['connector'] as Record<string, unknown>)?.['hostname']).toBe(
        'zt-init.example.org',
      );
      expect(savedConn.text).not.toContain(secretConnTok);

      const startedTun = await callApi('/tunnels', {
        targetPort: 7555,
        useSavedConnector: true,
      });
      expect(startedTun.status).toBe(201);
      expect(startedTun.json['publicUrl']).toBe('https://zt-init.example.org');
      const tunId = (startedTun.json['data'] as { id: string }).id;

      const updatedHost = await callApi(`/tunnels/${tunId}/hostname`, {
        hostname: 'zt-updated.example.org',
      });
      expect(updatedHost.status).toBe(200);
      expect((updatedHost.json['data'] as { publicUrl?: string }).publicUrl).toBe(
        'https://zt-updated.example.org',
      );

      // Replace existing tunnel on port 7555 in 1 click
      const replacedTun = await callApi('/tunnels', {
        targetPort: 7555,
        useSavedConnector: true,
        hostname: 'zt-v2.example.org',
        replaceExisting: true,
      });
      expect(replacedTun.status).toBe(201);
      expect(replacedTun.json['publicUrl']).toBe('https://zt-v2.example.org');

      // 4. Verify POST /tunnels/flush-dns succeeds cleanly
      const flushedDns = await callApi('/tunnels/flush-dns', {});
      expect(flushedDns.status).toBe(200);
      expect(flushedDns.json['ok']).toBe(true);
      expect(typeof flushedDns.json['method']).toBe('string');

      // 5. Named Tunnel Stop -> 1-Click Resume (POST /tunnels/:id/start) -> Port Retarget (:7410 -> :7411)
      const namedStart = await callApi('/tunnels', {
        targetPort: 7410,
        hostname: 'gemini.two.example.org',
        replaceExisting: true,
      });
      expect(namedStart.status).toBe(201);
      expect(namedStart.json['publicUrl']).toBe('https://gemini.two.example.org');
      const namedId = (namedStart.json['data'] as { id: string }).id;

      const stoppedNamed = await callApi(`/tunnels/${namedId}/stop`, {});
      expect(stoppedNamed.status).toBe(200);
      expect((stoppedNamed.json['data'] as { state: string }).state).toBe('stopped');

      const resumedNamed = await callApi(`/tunnels/${namedId}/start`, {});
      expect(resumedNamed.status).toBe(200);
      expect(resumedNamed.json['publicUrl']).toBe('https://gemini.two.example.org');
      expect((resumedNamed.json['data'] as { state: string; targetPort: number }).state).toBe(
        'running',
      );
      expect((resumedNamed.json['data'] as { targetPort: number }).targetPort).toBe(7410);

      // Stop again and retarget the exact same hostname (`gemini.two.example.org`) to `:7411`
      // via `POST /tunnels` (`replaceExisting: true`) — must reuse tunnel cleanly without "already exposed"!
      await callApi(`/tunnels/${namedId}/stop`, {});
      const retargetedNamed = await callApi('/tunnels', {
        targetPort: 7411,
        hostname: 'gemini.two.example.org',
        replaceExisting: true,
      });
      expect(retargetedNamed.status).toBe(201);
      expect(retargetedNamed.json['publicUrl']).toBe('https://gemini.two.example.org');
      expect((retargetedNamed.json['data'] as { id: string; targetPort: number }).id).toBe(namedId);
      expect((retargetedNamed.json['data'] as { targetPort: number }).targetPort).toBe(7411);

      // 6. Verify audit & status endpoints never expose raw tokens
      const auditRes = await fetch(`${baseUrl}/audit`);
      const auditText = await auditRes.text();
      expect(auditText).not.toContain(secretApiTok);
      expect(auditText).not.toContain(secretConnTok);
    });
  });

  describe('api-client: existing tunnel reuse on 409 & lingering connection cleanup on deleteTunnel (code 1023)', () => {
    it('reuses an existing Cloudflare tunnel when POST /cfd_tunnel returns 409 already exists', async () => {
      const calls: CapturedRequest[] = [];
      const fetchImpl = (async (input: unknown, init?: { method?: string }) => {
        const method = init?.method ?? 'GET';
        const url = String(input);
        calls.push({ method, url });
        if (method === 'POST' && url.endsWith('/accounts/acc-1/cfd_tunnel')) {
          return {
            ok: false,
            status: 409,
            json: async () => ({
              success: false,
              errors: [{ code: 1013, message: 'A tunnel with that name already exists' }],
            }),
          } as Response;
        }
        if (
          method === 'GET' &&
          url.includes('/accounts/acc-1/cfd_tunnel?name=ff-gemini.musashishao.tech&is_deleted=false')
        ) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              result: [{ id: 'existing-tun-uuid', name: 'ff-gemini.musashishao.tech' }],
            }),
          } as Response;
        }
        if (method === 'GET' && url.endsWith('/accounts/acc-1/cfd_tunnel/existing-tun-uuid/token')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              result: 'eyJ_existing_tunnel_token_reused',
            }),
          } as Response;
        }
        throw new Error(`Unexpected call: ${method} ${url}`);
      }) as typeof fetch;

      const client = makeCloudflareClient('tok', { baseUrl: 'https://cf.local/v4', fetchImpl });
      const reused = await client.createTunnel('acc-1', 'ff-gemini.musashishao.tech', 'sec-b64');
      expect(reused).toEqual({
        id: 'existing-tun-uuid',
        token: 'eyJ_existing_tunnel_token_reused',
      });
      expect(calls.map((c) => c.method)).toEqual(['POST', 'GET', 'GET']);
    });

    it('clears lingering active connections and retries DELETE when Cloudflare returns 400 code 1023', async () => {
      const calls: CapturedRequest[] = [];
      let clearedConnections = false;
      const fetchImpl = (async (input: unknown, init?: { method?: string }) => {
        const method = init?.method ?? 'GET';
        const url = String(input);
        calls.push({ method, url });
        if (method === 'DELETE' && url.endsWith('/accounts/acc-1/cfd_tunnel/tun-busy/connections')) {
          clearedConnections = true;
          return {
            ok: true,
            status: 200,
            json: async () => ({ success: true, result: null }),
          } as Response;
        }
        if (method === 'DELETE' && url.endsWith('/accounts/acc-1/cfd_tunnel/tun-busy')) {
          if (!clearedConnections) {
            return {
              ok: false,
              status: 400,
              json: async () => ({
                success: false,
                errors: [
                  { code: 1023, message: 'Cannot delete tunnel because it has active connections.' },
                ],
              }),
            } as Response;
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              result: { id: 'tun-busy', account_tag: 'acc-1' },
            }),
          } as Response;
        }
        throw new Error(`Unexpected call: ${method} ${url}`);
      }) as typeof fetch;

      const client = makeCloudflareClient('tok', { baseUrl: 'https://cf.local/v4', fetchImpl });
      await client.deleteTunnel('acc-1', 'tun-busy');
      expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
        'DELETE https://cf.local/v4/accounts/acc-1/cfd_tunnel/tun-busy',
        'DELETE https://cf.local/v4/accounts/acc-1/cfd_tunnel/tun-busy/connections',
        'DELETE https://cf.local/v4/accounts/acc-1/cfd_tunnel/tun-busy',
      ]);
    });
  });
});
