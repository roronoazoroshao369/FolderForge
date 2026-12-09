import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest, type Server as HttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { Server as ModernSdkServer } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it } from 'vitest';
import { credentialPrincipalId, projectPrincipalId, scopedSessionId } from '../../src/core/principal.js';
import type { ToolPrincipal } from '../../src/core/types.js';
import { workspaceFingerprint } from '../../src/operator/trusted-host-scope.js';
import type { ManagedAuthorizedRunContext } from '../../src/workspace/workspace-context.js';
import { startHttpTransport, type HttpTransportOptions } from '../../src/server/transports/http.js';
import { Container } from '../../src/runtime/container.js';
import { defaultConfig } from '../../src/runtime/config.js';
import { buildRegistry } from '../../src/tools/index.js';
import { createMcpServer } from '../../src/server/mcp-server.js';


const token = 'managed-authority-http-fixture';
const digest = createHash('sha256').update(token).digest('hex');
const roots: string[] = [];
const servers: HttpServer[] = [];
const clients: Client[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const server of servers.splice(0)) {
    await new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function fixture(protocolMode: 'legacy' | 'dual' = 'legacy', sessionTtlMs?: number, realTools = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ff-managed-http-')));
  roots.push(root);
  let revision = 1;
  let deny = false;
  let wrongRoot = false;
  let contextOverride: Partial<ManagedAuthorizedRunContext> = {};
  let dispatches = 0;
  let factories = 0;
  let onRootCheck: (() => void) | undefined;
  let onAuthorize: (() => Promise<void>) | undefined;
  const guards: Array<() => Promise<ManagedAuthorizedRunContext>> = [];
  const calls: Array<{ principal: ToolPrincipal; credential: string }> = [];
  const managedAuthority = async (principal: ToolPrincipal, credential: string): Promise<ManagedAuthorizedRunContext> => {
    calls.push({ principal, credential });
    await onAuthorize?.();
    if (deny) throw new Error('private-broker-error-must-not-escape');
    return {
      workspaceId: 'fixture-fleet-id', canonicalRoot: wrongRoot ? join(root, 'wrong') : root,
      workspaceFingerprint: workspaceFingerprint(root),
      grantId: 'grant-fixture', grantRevision: revision, principalId: principal.id,
      sessionId: principal.sessionId ?? null, capsuleId: 'fleet:fixture-fleet-id:lease-fixture',
      operationId: `operation-${calls.length}`, executionMode: 'trusted-host', effectiveLimits: {},
      authority: 'managed-launch', leaseId: 'lease-fixture', executorSessionId: 'executor-session-fixture',
      executorPid: 42, authMode: 'api-key', toolsPreset: 'full', policyMode: 'danger',
      ...contextOverride,
    };
  };
  const config = defaultConfig(root);
  config.policy.defaultMode = 'danger';
  const container = realTools ? new Container(config) : undefined;
  const registry = container ? buildRegistry(container) : undefined;
  const server = await startHttpTransport((principal, guard) => {
    factories++;
    if (guard) guards.push(guard);
    expect(principal.capsuleId).toBeUndefined(); // logical Fleet identity is not Workspace Capsule authorization
    if (container && registry && guard) {
      return createMcpServer(registry, { name: 'managed-fixture', version: '1', container, principal, managedAuthority: guard });
    }
    const sdk = new Server({ name: 'managed-fixture', version: '1' }, { capabilities: { tools: {} } });
    sdk.setRequestHandler(ListToolsRequestSchema, async () => {
      dispatches++;
      return { tools: [{ name: 'fixture_read', description: 'fixture', inputSchema: { type: 'object' } }] };
    });
    return sdk;
  }, {
    host: '127.0.0.1', port: 0, authMode: 'token', apiKeys: [token], protocolMode,
    workspaceBinding: { root, currentRoot: () => { onRootCheck?.(); return root; } },
    managedAuthority,
    ...(sessionTtlMs !== undefined ? { sessionTtlMs } : {}),
    modernServerFactory: (_principal, guard) => {
      factories++;
      if (guard) guards.push(guard);
      const sdk = new ModernSdkServer({ name: 'managed-modern-fixture', version: '1' }, { capabilities: { tools: {} } });
      sdk.setRequestHandler('tools/list', async () => {
        dispatches++;
        return { tools: [{ name: 'fixture_read', description: 'fixture', inputSchema: { type: 'object' } }] };
      });
      return sdk;
    },
  });
  servers.push(server);
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('fixture did not bind');
  const url = new URL(`http://127.0.0.1:${address.port}/mcp`);
  const connect = async () => {
    const client = new Client({ name: 'managed-client', version: '1' }, { capabilities: {} });
    const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers: { 'x-api-key': token } } });
    clients.push(client);
    await client.connect(transport);
    return { client, sessionId: transport.sessionId! };
  };
  const rpc = async (method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}) => {
    const response = await fetch(url, {
      method: 'POST', headers: { 'x-api-key': token, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method, params }),
    });
    return { status: response.status, body: await response.text(), sessionId: response.headers.get('mcp-session-id') };
  };
  // The SDK client asynchronously opens an optional SSE GET after initialized.
  // For tests that pause a particular request, use the same HTTP handshake
  // without that independent request racing to claim the fixture callback.
  const connectWithoutBackgroundSse = async (): Promise<string> => {
    const initialized = await rpc('initialize', {
      protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'managed-raw-client', version: '1' },
    });
    expect(initialized.status).toBe(200);
    expect(initialized.sessionId).toBeTruthy();
    const sessionId = initialized.sessionId!;
    const notification = await fetch(url, {
      method: 'POST', headers: {
        'x-api-key': token, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
        'mcp-session-id': sessionId, 'mcp-protocol-version': '2025-11-25',
      },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    expect(notification.status).toBe(202);
    await notification.text();
    return sessionId;
  };
  return {
    root, url, connect, connectWithoutBackgroundSse, rpc, calls, guards, dispatches: () => dispatches, factories: () => factories,
    revoke: () => { deny = true; }, revise: () => { revision++; }, wrongRoot: () => { wrongRoot = true; },
    override: (value: Partial<ManagedAuthorizedRunContext>) => { contextOverride = value; },
    onRootCheck: (handler: (() => void) | undefined) => { onRootCheck = handler; },
    onAuthorize: (handler: (() => Promise<void>) | undefined) => { onAuthorize = handler; },
  };
}

describe('private managed static HTTP authority', () => {
  it.skipIf(process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch))(
    'delivers only an uncertain receipt when real managed delete loses authority after unlink', async () => {
      const f = await fixture('legacy', undefined, true);
      const target = join(f.root, 'private-delete-target.txt');
      const next = join(f.root, 'preserve-next.txt');
      writeFileSync(target, 'private sentinel');
      writeFileSync(next, 'preserve sentinel');
      const sessionId = await f.connectWithoutBackgroundSse();
      f.onAuthorize(async () => { if (!existsSync(target)) f.revoke(); });
      const headers = { 'mcp-session-id': sessionId, 'mcp-protocol-version': '2025-11-25' };
      const response = await f.rpc('tools/call', { name: 'file_delete', arguments: { path: 'private-delete-target.txt' } }, headers);
      expect(response.status).toBe(200);
      expect(existsSync(target)).toBe(false);
      const payload = response.body.split('\n').find(line => line.startsWith('data: '))?.slice(6) ?? response.body;
      const envelope = JSON.parse(payload);
      expect(envelope.result).toEqual({
        isError: true,
        content: [
          { type: 'text', text: 'WORKSPACE_AUTHORITY_STALE: Execution may have occurred. Result withheld. Do not retry automatically.' },
          { type: 'text', text: JSON.stringify({ execution: 'outcome_uncertain' }, null, 2) },
        ],
      });
      expect(response.body).not.toContain('private-delete-target');
      expect(response.body).not.toContain('private-broker-error');
      const rejected = await f.rpc('tools/call', { name: 'file_delete', arguments: { path: 'preserve-next.txt' } }, headers);
      expect(rejected.status).toBe(403);
      expect(existsSync(next)).toBe(true);
    },
  );


  it('keeps ten concurrent sessions on one shared credential bound to one agent principal', async () => {
    const f = await fixture();
    const sessions = await Promise.all(Array.from({ length: 10 }, () => f.connect()));
    const sessionIds = sessions.map(({ sessionId }) => sessionId);
    expect(sessionIds.every(id => typeof id === 'string' && id.length > 0)).toBe(true);
    expect(new Set(sessionIds).size).toBe(sessions.length);

    const before = f.calls.length;
    const results = await Promise.all(sessions.map(({ client }) => client.listTools()));
    for (const result of results) expect(result.tools.map(tool => tool.name)).toEqual(['fixture_read']);
    expect(f.dispatches()).toBe(sessions.length);

    const observed = f.calls.slice(before);
    const principalId = credentialPrincipalId(token);
    expect(new Set(observed.map(({ principal }) => principal.sessionId))).toEqual(
      new Set(sessionIds.map(id => scopedSessionId(principalId, id))),
    );
    expect(new Set(observed.map(({ principal }) => principal.id))).toEqual(new Set([principalId]));
    const projectId = projectPrincipalId(f.root);
    expect(observed.every(({ credential, principal }) =>
      credential === digest && principal.authMode === 'token' && principal.role === 'agent' && principal.projectId === projectId,
    )).toBe(true);
  });

  it('passes only verified full digest and server-issued scoped identity, then rechecks each exchange', async () => {
    const f = await fixture();
    const connected = await f.connect();
    expect(connected.sessionId).toBeTruthy();
    const before = f.calls.length;
    expect((await connected.client.listTools()).tools.map(tool => tool.name)).toContain('fixture_read');
    expect(before).toBeGreaterThan(0);
    expect(f.calls.length).toBeGreaterThan(before);
    expect(f.calls).toEqual(expect.arrayContaining([{
      principal: {
        id: credentialPrincipalId(token), role: 'agent', authMode: 'token',
        projectId: projectPrincipalId(f.root), sessionId: scopedSessionId(credentialPrincipalId(token), connected.sessionId),
      }, credential: digest,
    }]));
    expect(f.calls.every(call => call.credential === digest && call.principal.sessionId === scopedSessionId(credentialPrincipalId(token), connected.sessionId))).toBe(true);
    expect(f.guards).toHaveLength(1);
    const first = await f.guards[0]!();
    expect(first.grantRevision).toBe(1);
    f.revise();
    await expect(f.guards[0]!()).rejects.toThrow('WORKSPACE_MANAGED_AUTHORITY');
    const rejected = await f.rpc('tools/list', {}, { 'mcp-session-id': connected.sessionId });
    expect(rejected.status).toBe(403);
    expect(f.dispatches()).toBe(1);
    const fresh = await f.connect();
    expect(fresh.sessionId).not.toBe(connected.sessionId);
    expect((await fresh.client.listTools()).tools).toHaveLength(1);
  });

  it('never invokes broker or SDK for invalid credentials or forged session; denies missing owner authority without leaking broker errors', async () => {
    const f = await fixture();
    expect((await f.rpc('tools/list', {}, { 'x-api-key': 'invalid' })).status).toBe(401);
    expect((await f.rpc('tools/list', {}, { 'mcp-session-id': 'client-forged-id' })).status).toBe(404);
    expect(f.calls).toHaveLength(0);
    expect(f.factories()).toBe(0);
    f.revoke();
    const denied = await f.rpc('initialize', {
      protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'client', version: '1' },
    });
    expect(denied.status).toBe(403);
    expect(denied.body).not.toContain('private-broker-error');
    expect(denied.sessionId).toBeNull();
    expect(f.factories()).toBe(0);
  });

  it('reauthorizes after delayed POST input and blocks dispatch if grant is revoked', async () => {
    const f = await fixture();
    const sessionId = await f.connectWithoutBackgroundSse();
    const reached = Promise.withResolvers<void>();
    f.onRootCheck(() => reached.resolve());
    const result = Promise.withResolvers<{ status: number | undefined; body: string }>();
    const request = httpRequest(f.url, {
      method: 'POST', headers: {
        'x-api-key': token, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
        'transfer-encoding': 'chunked', 'mcp-session-id': sessionId,
      },
    }, response => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(Buffer.from(chunk)));
      response.on('end', () => result.resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString() }));
      response.on('error', result.reject);
    });
    request.on('error', result.reject);
    request.write('{');
    await reached.promise;
    f.onRootCheck(undefined);
    f.revoke();
    request.end('"jsonrpc":"2.0","id":7,"method":"tools/list"}');
    expect((await result.promise).status).toBe(403);
    expect(f.dispatches()).toBe(0);
  });

  it('pins each valid modern stateless invocation to fresh server-generated identity and denies mismatched root', async () => {
    const f = await fixture('dual');
    const params = { _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientInfo': { name: 'modern-managed', version: '1' },
      'io.modelcontextprotocol/clientCapabilities': {},
    } };
    const headers = { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/list' };
    expect((await f.rpc('tools/list', params, headers)).body).toContain('fixture_read');
    expect((await f.rpc('tools/list', params, headers)).body).toContain('fixture_read');
    expect(f.dispatches()).toBe(2);
    expect(new Set(f.calls.map(call => call.principal.sessionId)).size).toBe(2);
    expect(f.calls.every(call => call.principal.sessionId?.startsWith('session:') && call.credential === digest)).toBe(true);
    f.wrongRoot();
    expect((await f.rpc('tools/list', params, headers)).status).toBe(403);
    expect(f.dispatches()).toBe(2);
    expect(f.factories()).toBe(2);
  });

  it('rejects changed workspace object identity even with unchanged grant revision', async () => {
    const f = await fixture();
    const connected = await f.connect();
    f.override({ workspaceFingerprint: '123:456:789' });
    expect((await f.rpc('tools/list', {}, { 'mcp-session-id': connected.sessionId })).status).toBe(403);
    expect(f.dispatches()).toBe(0);
  });

  it('invalidates the captured guard on DELETE even if the grant remains current', async () => {
    const f = await fixture();
    const connected = await f.connect();
    expect((await f.guards[0]!()).grantRevision).toBe(1);
    const deletion = await fetch(f.url, {
      method: 'DELETE', headers: { 'x-api-key': token, 'mcp-session-id': connected.sessionId },
    });
    expect(deletion.status).toBe(200);
    await deletion.text();
    const callCount = f.calls.length;
    await expect(f.guards[0]!()).rejects.toThrow('WORKSPACE_MANAGED_AUTHORITY');
    expect(f.calls).toHaveLength(callCount);
  });

  it('invalidates a session guard when the idle sweeper retires it', async () => {
    const f = await fixture('legacy', 100);
    const initialized = await f.rpc('initialize', {
      protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'idle-client', version: '1' },
    });
    expect(initialized.sessionId).toBeTruthy();
    // Observe actual session retirement instead of relying on a fixed sleep.
    await expect.poll(async () => {
      const response = await fetch(new URL('/healthz', f.url));
      return (await response.json() as { activeSessions: number }).activeSessions;
    }).toBe(0);
    const callCount = f.calls.length;
    await expect(f.guards[0]!()).rejects.toThrow('WORKSPACE_MANAGED_AUTHORITY');
    expect(f.calls).toHaveLength(callCount);
  });

  it('invalidates a transport guard after a modern stateless response completes', async () => {
    const f = await fixture('dual');
    const params = { _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientInfo': { name: 'modern-managed', version: '1' },
      'io.modelcontextprotocol/clientCapabilities': {},
    } };
    const headers = { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/list' };
    expect((await f.rpc('tools/list', params, headers)).body).toContain('fixture_read');
    const callCount = f.calls.length;
    await expect(f.guards[0]!()).rejects.toThrow('WORKSPACE_MANAGED_AUTHORITY');
    expect(f.calls).toHaveLength(callCount);
  });

  it('cannot dispatch an in-flight broker response after its session has been deleted', async () => {
    const f = await fixture();
    const sessionId = await f.connectWithoutBackgroundSse();
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    f.onAuthorize(() => {
      f.onAuthorize(undefined); // Delay the first broker RPC only.
      reached.resolve();
      return release.promise;
    });
    const pending = f.rpc('tools/list', {}, { 'mcp-session-id': sessionId });
    await reached.promise;
    try {
      expect(f.dispatches()).toBe(0);
      const deletion = await fetch(f.url, {
        method: 'DELETE', headers: { 'x-api-key': token, 'mcp-session-id': sessionId },
      });
      expect(deletion.status).toBe(200);
      await deletion.text();
    } finally {
      release.resolve();
    }
    const rejected = await pending;
    expect([403, 404]).toContain(rejected.status);
    await expect(f.guards[0]!()).rejects.toThrow('WORKSPACE_MANAGED_AUTHORITY');
    expect(f.dispatches()).toBe(0);
  });

  it('does not start managed authority on an unbound or unauthenticated listener', async () => {
    const make = () => new Server({ name: 'invalid-managed', version: '1' });
    const managedAuthority: NonNullable<HttpTransportOptions['managedAuthority']> = async () => { throw new Error('unreachable'); };
    const options = { host: '127.0.0.1', port: 0, managedAuthority, allowUnauthenticatedTunnel: true };
    // Ensure servers are closed even if the expected startup denial regresses.
    await expect(startHttpTransport(make, { ...options, authMode: 'none' }).then(server => { servers.push(server); return server; })).rejects.toThrow('managed');
    await expect(startHttpTransport(make, { ...options, authMode: 'token', token }).then(server => { servers.push(server); return server; })).rejects.toThrow('managed');
  });
});
