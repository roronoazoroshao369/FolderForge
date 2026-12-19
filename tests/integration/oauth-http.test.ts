import { createServer as createHttpServer, request as httpRequest, type Server as HttpServer } from 'node:http';
import { createConnection, createServer as createNetServer } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CompactSign, decodeJwt, exportJWK, generateKeyPair, SignJWT, type KeyLike } from 'jose';
import type { ToolDefinition, ToolPrincipal, ToolResult } from '../../src/core/types.js';
import type { ToolRegistry } from '../../src/tools/registry.js';
import type { Container } from '../../src/runtime/container.js';
import { createMcpServer } from '../../src/server/mcp-server.js';
import { createModernMcpServer } from '../../src/server/protocol/modern-adapter.js';
import { startHttpTransport, type HttpTransportOptions } from '../../src/server/transports/http.js';
import { projectPrincipalId } from '../../src/core/principal.js';
import { createOAuthRuntime } from '../../src/server/auth/oauth.js';
import { McpTaskManager } from '../../src/server/mcp-task-manager.js';
import { AuditLog } from '../../src/audit/audit-log.js';

interface TestKey {
  kid: string;
  privateKey: KeyLike;
  publicJwk: Record<string, unknown>;
}

interface AuthorizationFixture {
  issuer: string;
  server: HttpServer;
  setKey(key: TestKey): void;
  setPkceMethods(methods: string[]): void;
  setCimdSupported(supported: boolean): void;
  setJwksUri(uri: string): void;
}

const servers: HttpServer[] = [];
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections?.();
        })
    )
  );
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function freePort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Could not allocate test port');
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve()))
  );
  return address.port;
}

async function createKey(kid: string): Promise<TestKey> {
  const { privateKey, publicKey } = await generateKeyPair('RS256', { extractable: true });
  const publicJwk = (await exportJWK(publicKey)) as Record<string, unknown>;
  return { kid, privateKey, publicJwk: { ...publicJwk, kid, alg: 'RS256', use: 'sig' } };
}

async function startAuthorizationFixture(initialKey: TestKey): Promise<AuthorizationFixture> {
  let currentKey = initialKey;
  let pkceMethods = ['S256'];
  let cimdSupported = true;
  let jwksUri: string | undefined;
  const port = await freePort();
  const issuer = `http://127.0.0.1:${port}`;
  const server = createHttpServer((req, res) => {
    const path = new URL(req.url ?? '/', issuer).pathname;
    if (path === '/.well-known/oauth-authorization-server') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: jwksUri ?? `${issuer}/jwks`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code'],
          code_challenge_methods_supported: pkceMethods,
          client_id_metadata_document_supported: cimdSupported,
          token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'],
        })
      );
      return;
    }
    if (path === '/jwks') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ keys: [currentKey.publicJwk] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  servers.push(server);
  return {
    issuer,
    server,
    setKey(key) {
      currentKey = key;
    },
    setPkceMethods(methods) {
      pkceMethods = methods;
    },
    setCimdSupported(supported) {
      cimdSupported = supported;
    },
    setJwksUri(uri) {
      jwksUri = uri;
    },
  };
}

async function signToken(options: {
  key: TestKey;
  issuer: string;
  audience: string;
  scopes?: string[];
  subject?: string;
  clientId?: string;
  expiresInSeconds?: number;
  notBeforeSeconds?: number;
  tokenType?: string;
  roles?: string[];
  organizationId?: string;
  teamIds?: string[];
}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    scope: (options.scopes ?? ['folderforge:read']).join(' '),
    client_id: options.clientId ?? 'chatgpt-test-client',
    ...('roles' in options ? { roles: options.roles } : {}),
    ...('organizationId' in options ? { org_id: options.organizationId } : {}),
    ...('teamIds' in options ? { team_ids: options.teamIds } : {}),
  })
    .setProtectedHeader({
      alg: 'RS256',
      kid: options.key.kid,
      typ: options.tokenType ?? 'at+jwt',
    })
    .setIssuer(options.issuer)
    .setAudience(options.audience)
    .setSubject(options.subject ?? 'user-123')
    .setIssuedAt(now)
    .setNotBefore(now + (options.notBeforeSeconds ?? 0))
    .setExpirationTime(now + (options.expiresInSeconds ?? 300))
    .sign(options.key.privateKey);
}

// Deliberately bypass the typed identity fields to exercise malformed claims
// in otherwise correctly signed access tokens.
async function signRawIdentityToken(
  fixture: { key: TestKey; auth: AuthorizationFixture; resource: string },
  identityClaims: Record<string, unknown>,
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ ...identityClaims, scope: 'folderforge:read folderforge:write' })
    .setProtectedHeader({ alg: 'RS256', kid: fixture.key.kid, typ: 'at+jwt' })
    .setIssuer(fixture.auth.issuer)
    .setAudience(fixture.resource)
    .setIssuedAt(now)
    .setExpirationTime(now + 300)
    .sign(fixture.key.privateKey);
}

function parseRpcResponse(text: string, contentType: string): Record<string, unknown> {
  if (contentType.includes('text/event-stream')) {
    const data = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    if (!data.length) throw new Error(`Empty MCP event stream: ${text}`);
    return JSON.parse(data.at(-1)!) as Record<string, unknown>;
  }
  return JSON.parse(text) as Record<string, unknown>;
}

async function rpc(
  url: string,
  token: string,
  method: string,
  params: Record<string, unknown> | undefined,
  id: number,
  extraHeaders: Record<string, string> = {}
): Promise<{ response: Response; message: Record<string, unknown> }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      ...extraHeaders,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }),
  });
  const text = await response.text();
  return {
    response,
    message: parseRpcResponse(text, response.headers.get('content-type') ?? ''),
  };
}

function tool(name: string, mutates: boolean): ToolDefinition {
  return {
    name,
    description: name,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    group: 'test',
    audience: 'agent',
    mutates,
    risk: mutates ? 'HIGH' : 'LOW',
    annotations: {
      title: name,
      readOnlyHint: !mutates,
      destructiveHint: mutates,
      idempotentHint: !mutates,
      openWorldHint: false,
    },
    handler: async () => ({ ok: true }),
  };
}

function createRegistryFixture(onCall?: (name: string) => Promise<void>): {
  registry: ToolRegistry;
  calls: Array<{ name: string; principal?: ToolPrincipal }>;
} {
  const dispatch = tool('dispatch_test', true);
  dispatch.classifyCall = (args) => {
    const readOnly = args.operation === 'read';
    return {
      name: `dispatch_test:${String(args.operation ?? 'unknown')}`,
      risk: readOnly ? 'LOW' : 'HIGH',
      mutates: !readOnly,
      governanceArgs: args,
    };
  };
  const tools = new Map([
    ['read_test', tool('read_test', false)],
    ['write_test', tool('write_test', true)],
    ['dispatch_test', dispatch],
  ]);
  const calls: Array<{ name: string; principal?: ToolPrincipal }> = [];
  const registry = {
    listAgentActive: () => [...tools.values()],
    get: (name: string) => tools.get(name),
    classifyCall: (name: string, args: Record<string, unknown>) => {
      const selected = tools.get(name);
      if (!selected) return undefined;
      return selected.classifyCall?.(args) ?? {
        name,
        risk: selected.risk,
        mutates: selected.mutates,
        governanceArgs: args,
      };
    },
    callAgent: async (
      name: string,
      _args: Record<string, unknown>,
      control?: { principal?: ToolPrincipal }
    ): Promise<ToolResult> => {
      calls.push({ name, ...(control?.principal ? { principal: control.principal } : {}) });
      await onCall?.(name);
      return { ok: true, data: { called: name } };
    },
  } as unknown as ToolRegistry;
  return { registry, calls };
}

async function startOAuthMcp(options?: {
  key?: TestKey;
  container?: Container;
  workspaceBinding?: HttpTransportOptions['workspaceBinding'];
  protocolMode?: HttpTransportOptions['protocolMode'];
  clockToleranceSeconds?: number;
  onCall?: (name: string) => Promise<void>;
}): Promise<{
  key: TestKey;
  auth: AuthorizationFixture;
  resource: string;
  base: string;
  server: HttpServer;
  mcpServers: ReturnType<typeof createMcpServer>[];
  calls: Array<{ name: string; principal?: ToolPrincipal }>;
}> {
  const key = options?.key ?? (await createKey('key-1'));
  const auth = await startAuthorizationFixture(key);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const resource = `${base}/mcp`;
  const { registry, calls } = createRegistryFixture(options?.onCall);
  const mcpServers: ReturnType<typeof createMcpServer>[] = [];
  const server = await startHttpTransport(
    (principal) => {
      const mcpServer = createMcpServer(registry, {
        name: 'folderforge-oauth-test',
        version: '0.0.0',
        principal,
        ...(options?.container ? { container: options.container } : {}),
      });
      mcpServers.push(mcpServer);
      return mcpServer;
    },
    {
      host: '127.0.0.1',
      port,
      authMode: 'oauth',
      ...(options?.workspaceBinding ? { workspaceBinding: options.workspaceBinding } : {}),
      ...(options?.protocolMode ? { protocolMode: options.protocolMode } : {}),
      modernServerFactory: principal => createModernMcpServer(registry, {
        name: 'folderforge-oauth-modern-test', version: '0.0.0', principal,
      }),
      oauth: {
        resource,
        issuer: auth.issuer,
        scopes: ['folderforge:read', 'folderforge:write'],
        readScope: 'folderforge:read',
        writeScope: 'folderforge:write',
        clientRegistration: 'cimd',
        algorithms: ['RS256'],
        clockToleranceSeconds: options?.clockToleranceSeconds ?? 0,
        requestTimeoutMs: 2_000,
        jwksCacheTtlMs: 60_000,
        jwksCooldownMs: 0,
        allowInsecureHttpForDevelopment: true,
      },
    }
  );
  servers.push(server);
  return { key, auth, resource, base, calls, server, mcpServers };
}

async function initializeOAuthSession(resource: string, token: string): Promise<string> {
  const initialized = await rpc(resource, token, 'initialize', {
    protocolVersion: '2025-11-25', capabilities: {},
    clientInfo: { name: 'request-expiry-fixture', version: '1' },
  }, 1);
  expect(initialized.response.status).toBe(200);
  const sessionId = initialized.response.headers.get('mcp-session-id');
  expect(sessionId).toBeTruthy();
  const acknowledged = await fetch(resource, {
    method: 'POST', headers: {
      authorization: `Bearer ${token}`, 'content-type': 'application/json',
      accept: 'application/json, text/event-stream', 'mcp-session-id': sessionId!,
    }, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  });
  expect(acknowledged.status).toBe(202);
  await acknowledged.text();
  return sessionId!;
}

async function readSse(reader: ReadableStreamDefaultReader<Uint8Array>, timeoutMs = 2_000): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      reader.read().then(chunk => chunk.done ? 'closed' : new TextDecoder().decode(chunk.value), () => 'closed'),
      new Promise<string>(resolve => { timer = setTimeout(() => resolve('timeout'), timeoutMs); }),
    ]);
  } finally { if (timer) clearTimeout(timer); }
}

async function openOAuthSse(resource: string, token: string, sessionId?: string): Promise<ReadableStreamDefaultReader<Uint8Array>> {
  const response = await fetch(resource, {
    headers: {
      authorization: `Bearer ${token}`, accept: 'text/event-stream',
      ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
    },
  });
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('text/event-stream');
  expect(response.headers.get('mcp-session-id')).toBe(sessionId ?? null);
  return response.body!.getReader();
}

describe('OAuth HTTP MCP protocol', () => {
  it('publishes RFC 9728 metadata and a discovery challenge', async () => {
    const fixture = await startOAuthMcp();

    for (const path of [
      '/.well-known/oauth-protected-resource/mcp',
      '/.well-known/oauth-protected-resource',
    ]) {
      const response = await fetch(`${fixture.base}${path}`);
      expect(response.status).toBe(200);
      expect(response.headers.get('access-control-allow-origin')).toBe('*');
      expect(await response.json()).toMatchObject({
        resource: fixture.resource,
        authorization_servers: [fixture.auth.issuer],
        scopes_supported: ['folderforge:read', 'folderforge:write'],
        bearer_methods_supported: ['header'],
      });
    }

    const missing = await fetch(`${fixture.base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(missing.status).toBe(401);
    expect(missing.headers.get('www-authenticate')).toContain(
      `resource_metadata="${fixture.base}/.well-known/oauth-protected-resource/mcp"`
    );
    expect(missing.headers.get('www-authenticate')).toContain('scope="folderforge:read"');
  });

  it('binds verified OAuth requests to the configured listener root, not the selected root', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'ff-oauth-project-binding-'));
    roots.push(parent);
    const configured = join(parent, 'configured');
    const other = join(parent, 'other');
    mkdirSync(configured);
    mkdirSync(other);
    let current = other;
    const fixture = await startOAuthMcp({
      workspaceBinding: { root: configured, currentRoot: () => current },
    });
    const token = await signToken({
      key: fixture.key, issuer: fixture.auth.issuer, audience: fixture.resource,
      scopes: ['folderforge:read'],
    });
    const call = (id: number) => rpc(fixture.resource, token, 'tools/call', { name: 'read_test', arguments: {} }, id);
    // An owner switch before listener startup must not decide the credential's
    // project; neither a fresh nor a previously authenticated request retargets it.
    const initiallyDenied = await call(1);
    expect(initiallyDenied.response.status).toBe(403);
    expect(JSON.stringify(initiallyDenied.message)).toContain('WORKSPACE_PRINCIPAL_SCOPE_MISMATCH');
    expect(fixture.calls).toHaveLength(0);

    current = configured;
    const allowed = await call(2);
    expect(allowed.response.status).toBe(200);
    expect((allowed.message.result as { isError?: boolean }).isError).not.toBe(true);
    expect(fixture.calls[0]?.principal).toMatchObject({
      authMode: 'oauth', projectId: projectPrincipalId(configured),
    });
    current = other;
    const denied = await call(3);
    expect(denied.response.status).toBe(403);
    expect(JSON.stringify(denied.message)).toContain('WORKSPACE_PRINCIPAL_SCOPE_MISMATCH');
    expect(fixture.calls).toHaveLength(1);
  });

  it.each(['legacy-stateful', 'legacy-stateful-unbound', 'legacy-stateless', 'modern'] as const)(
    'rejects an OAuth token expiring while the %s request body is incomplete', async (mode) => {
      const root = mkdtempSync(join(tmpdir(), 'ff-oauth-request-expiry-'));
      roots.push(root);
      let onRootCheck: (() => void) | undefined;
      const fixture = await startOAuthMcp({
        protocolMode: mode === 'modern' ? 'dual' : 'legacy',
        ...(mode === 'legacy-stateful-unbound' ? {} : {
          workspaceBinding: { root, currentRoot: () => { onRootCheck?.(); return root; } },
        }),
      });
      const tokenOptions = {
        key: fixture.key, issuer: fixture.auth.issuer, audience: fixture.resource,
        scopes: ['folderforge:read', 'folderforge:write'],
      };
      const token = await signToken({ ...tokenOptions, expiresInSeconds: 300 });
      const headers: Record<string, string> = {};
      if (mode === 'legacy-stateful' || mode === 'legacy-stateful-unbound') {
        headers['mcp-session-id'] = await initializeOAuthSession(fixture.resource, token);
      }
      const params = mode === 'modern' ? {
        name: 'read_test', arguments: {}, _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'request-expiry-fixture', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      } : { name: 'write_test', arguments: {} };
      if (mode === 'modern') Object.assign(headers, {
        'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': 'read_test',
      });
      const body = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params });
      // The first root check is reached only after actual JWT verification.
      // Hold back the body, advance only the clock, then complete the request.
      const authenticated = Promise.withResolvers<void>();
      onRootCheck = () => authenticated.resolve();
      // Standalone transports have no workspace root hook. Observe when the
      // server begins consuming the authenticated request's stream without
      // adding a data listener (which would consume the stream prematurely).
      if (mode === 'legacy-stateful-unbound') {
        fixture.server.prependOnceListener('request', incoming => {
          incoming.on('newListener', event => {
            if (event === 'data' || event === 'readable') authenticated.resolve();
          });
        });
      }
      const completed = Promise.withResolvers<{ status?: number; challenge?: string; body: string }>();
      const delayed = httpRequest(fixture.resource, {
        method: 'POST', headers: {
          authorization: `Bearer ${token}`, 'content-type': 'application/json',
          accept: 'application/json, text/event-stream', 'transfer-encoding': 'chunked', ...headers,
        },
      }, response => {
        const chunks: Buffer[] = [];
        response.on('data', chunk => chunks.push(Buffer.from(chunk)));
        response.on('end', () => completed.resolve({
          status: response.statusCode, challenge: response.headers['www-authenticate'],
          body: Buffer.concat(chunks).toString(),
        }));
        response.on('error', completed.reject);
      });
      delayed.on('error', completed.reject);
      let fakeClock = false;
      try {
        delayed.write(body.slice(0, 1));
        await Promise.race([
          authenticated.promise,
          completed.promise.then(() => { throw new Error('Request completed before authenticated body pause'); }),
        ]);
        onRootCheck = undefined;
        const expiredAt = Date.now() + 600_000;
        vi.useFakeTimers({ toFake: ['Date'] });
        fakeClock = true;
        vi.setSystemTime(expiredAt);
        delayed.end(body.slice(1));
        const denied = await completed.promise;
        expect(denied.status).toBe(401);
        expect(denied.challenge).toContain('error="invalid_token"');
        expect(JSON.parse(denied.body)).toMatchObject({ error: 'invalid_token' });
        expect(fixture.calls).toHaveLength(0);

        // A fresh JWT with equivalent authorization can still use the same
        // legacy session; one expired request must not revoke the principal.
        const renewed = await signToken(tokenOptions);
        const allowed = await rpc(fixture.resource, renewed, 'tools/call', params, 3, headers);
        expect(allowed.response.status).toBe(200);
        expect((allowed.message.result as { isError?: boolean }).isError).not.toBe(true);
        expect(fixture.calls.map(call => call.name)).toEqual([params.name]);
      } finally {
        onRootCheck = undefined;
        delayed.destroy();
        if (fakeClock) vi.useRealTimers();
      }
    }
  );

  it.each(['queued', 'running'] as const)('fences a %s legacy MCP task at its original POST credential lifetime despite session renewal', async mode => {
    const root = mkdtempSync(join(tmpdir(), 'ff-oauth-task-expiry-'));
    roots.push(root);
    const manager = new McpTaskManager(root, text => text, new AuditLog(root));
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const fixture = await startOAuthMcp({
      container: { mcpTasks: manager } as Container,
      clockToleranceSeconds: 5,
      onCall: async name => {
        if (mode === 'running' && name === 'write_test') {
          entered.resolve();
          await gate.promise;
        }
      },
    });
    const tokenOptions = {
      key: fixture.key, issuer: fixture.auth.issuer, audience: fixture.resource,
      scopes: ['folderforge:read', 'folderforge:write'],
    };
    const longToken = await signToken({ ...tokenOptions, expiresInSeconds: 1200 });
    const shortToken = await signToken({ ...tokenOptions, expiresInSeconds: 300 });
    const headers = { 'mcp-session-id': await initializeOAuthSession(fixture.resource, longToken) };
    const server = fixture.mcpServers[0]!;
    const original = server.notification.bind(server);
    let firstNotification = true;
    const notification = vi.spyOn(server, 'notification').mockImplementation(async request => {
      if (mode === 'queued' && firstNotification && request.method === 'notifications/tasks/status') {
        firstNotification = false;
        entered.resolve();
        await gate.promise;
      }
      return original(request);
    });
    const schedule = async (token: string, name: string, id: number): Promise<string> => {
      const response = await rpc(fixture.resource, token, 'tools/call', {
        name, arguments: {}, task: { ttl: 600_000 },
      }, id, headers);
      expect(response.response.status).toBe(200);
      return (response.message.result as { task: { taskId: string } }).task.taskId;
    };
    const status = async (taskId: string) => {
      const response = await rpc(fixture.resource, longToken, 'tasks/get', { taskId }, 10, headers);
      return (response.message.result as { status: string }).status;
    };
    try {
      const originalTask = await schedule(shortToken, 'write_test', 2);
      await entered.promise;
      const renewedTask = await schedule(longToken, 'read_test', 3);
      await vi.waitFor(async () => expect(await status(renewedTask)).toBe('completed'));
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime((decodeJwt(shortToken).exp! + 5) * 1000);
      gate.resolve();
      await vi.waitFor(async () => expect(await status(originalTask)).toBe('failed'));
      const payload = await rpc(fixture.resource, longToken, 'tasks/result', { taskId: originalTask }, 11, headers);
      expect(payload.message.result).toMatchObject({ isError: true });
      expect(JSON.stringify(payload.message)).not.toContain('"called":"write_test"');
      expect(fixture.calls.filter(call => call.name === 'write_test')).toHaveLength(mode === 'queued' ? 0 : 1);
      const subsequentTask = await schedule(longToken, 'read_test', 12);
      await vi.waitFor(async () => expect(await status(subsequentTask)).toBe('completed'));
    } finally {
      gate.resolve();
      notification.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each([
    { clockToleranceSeconds: 0, mode: 'legacy-unbound' },
    { clockToleranceSeconds: 5, mode: 'dual-bound' },
  ] as const)('fences standalone GET SSE at the JWT expiry boundary ($mode, $clockToleranceSeconds seconds tolerance)', async ({ clockToleranceSeconds, mode }) => {
    const root = mkdtempSync(join(tmpdir(), 'ff-oauth-stream-'));
    roots.push(root);
    const fixture = await startOAuthMcp({
      clockToleranceSeconds,
      ...(mode === 'dual-bound' ? {
        protocolMode: 'dual', workspaceBinding: { root, currentRoot: () => root },
      } : {}),
    });
    const tokenOptions = { key: fixture.key, issuer: fixture.auth.issuer, audience: fixture.resource };
    const token = await signToken(tokenOptions);
    const sessionId = await initializeOAuthSession(fixture.resource, token);
    const reader = await openOAuthSse(fixture.resource, token, sessionId);
    let renewedReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const mcpServer = fixture.mcpServers[0]!;
    const deadline = (decodeJwt(token).exp! + clockToleranceSeconds) * 1000;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // Advance wall time only: the expiry timer has NOT fired. The outgoing
      // notification must still be fenced, even after a delayed timer.
      vi.setSystemTime(deadline - 1);
      await mcpServer.sendToolListChanged();
      expect(await readSse(reader)).toContain('notifications/tools/list_changed');
      vi.setSystemTime(deadline);
      await mcpServer.sendToolListChanged();
      expect(await readSse(reader)).toBe('closed');

      // Expiry belongs to this GET, not the MCP session. A renewed token
      // with equivalent claims can immediately reconnect and receive events.
      const renewed = await signToken(tokenOptions);
      renewedReader = await openOAuthSse(fixture.resource, renewed, sessionId);
      await mcpServer.sendToolListChanged();
      expect(await readSse(renewedReader)).toContain('notifications/tools/list_changed');
      const allowed = await rpc(fixture.resource, renewed, 'tools/call', { name: 'read_test', arguments: {} }, 2,
        { 'mcp-session-id': sessionId });
      expect(allowed.response.status).toBe(200);
      expect(fixture.calls.map(call => call.name)).toEqual(['read_test']);
    } finally {
      vi.useRealTimers();
      await reader.cancel().catch(() => {});
      await renewedReader?.cancel().catch(() => {});
    }
  });

  it('closes an idle OAuth GET stream at expiry without revoking the MCP session', async () => {
    const fixture = await startOAuthMcp();
    const tokenOptions = { key: fixture.key, issuer: fixture.auth.issuer, audience: fixture.resource };
    const longToken = await signToken(tokenOptions);
    const sessionId = await initializeOAuthSession(fixture.resource, longToken);
    const shortToken = await signToken({ ...tokenOptions, expiresInSeconds: 4 });
    const reader = await openOAuthSse(fixture.resource, shortToken, sessionId);
    let renewedReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      // SDK's existing one-GET-per-session conflict remains intact.
      const duplicate = await fetch(fixture.resource, {
        headers: {
          authorization: `Bearer ${longToken}`, accept: 'text/event-stream', 'mcp-session-id': sessionId,
        },
      });
      expect(duplicate.status).toBe(409);
      await duplicate.text();
      expect(await readSse(reader, 7_000)).toBe('closed');
      renewedReader = await openOAuthSse(fixture.resource, longToken, sessionId);
      await fixture.mcpServers[0]!.sendToolListChanged();
      expect(await readSse(renewedReader)).toContain('notifications/tools/list_changed');
    } finally {
      await reader.cancel().catch(() => {});
      await renewedReader?.cancel().catch(() => {});
    }
  });

  it('also fences an OAuth GET without an MCP session ID, preserving the SDK stateless route', async () => {
    const fixture = await startOAuthMcp();
    const tokenOptions = { key: fixture.key, issuer: fixture.auth.issuer, audience: fixture.resource };
    const token = await signToken(tokenOptions);
    const reader = await openOAuthSse(fixture.resource, token);
    const mcpServer = fixture.mcpServers[0]!;
    let renewedReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await mcpServer.sendToolListChanged();
      expect(await readSse(reader)).toContain('notifications/tools/list_changed');
      vi.setSystemTime(decodeJwt(token).exp! * 1000);
      await mcpServer.sendToolListChanged();
      expect(await readSse(reader)).toBe('closed');

      const renewed = await signToken(tokenOptions);
      renewedReader = await openOAuthSse(fixture.resource, renewed);
      expect(fixture.mcpServers).toHaveLength(2);
      await fixture.mcpServers[1]!.sendToolListChanged();
      expect(await readSse(renewedReader)).toContain('notifications/tools/list_changed');
    } finally {
      vi.useRealTimers();
      await reader.cancel().catch(() => {});
      await renewedReader?.cancel().catch(() => {});
    }
  });

  it('keeps the renewed GET alive after disconnected and rejected GET deadlines, even beyond Node timer range', async () => {
    const fixture = await startOAuthMcp();
    const tokenOptions = { key: fixture.key, issuer: fixture.auth.issuer, audience: fixture.resource };
    const longToken = await signToken({ ...tokenOptions, expiresInSeconds: 60 * 24 * 60 * 60 });
    const sessionId = await initializeOAuthSession(fixture.resource, longToken);
    const shortToken = await signToken({ ...tokenOptions, expiresInSeconds: 4 });
    const closed = Promise.withResolvers<void>();
    fixture.server.prependOnceListener('request', (_incoming, outgoing) => outgoing.once('close', closed.resolve));
    const reader = await openOAuthSse(fixture.resource, shortToken, sessionId);
    let renewedReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      await reader.cancel();
      await closed.promise;
      renewedReader = await openOAuthSse(fixture.resource, longToken, sessionId);
      const duplicate = await fetch(fixture.resource, {
        headers: {
          authorization: `Bearer ${shortToken}`, accept: 'text/event-stream', 'mcp-session-id': sessionId,
        },
      });
      expect(duplicate.status).toBe(409);
      await duplicate.text();
      const malformed = await fetch(fixture.resource, {
        headers: {
          authorization: `Bearer ${shortToken}`, accept: 'application/json', 'mcp-session-id': sessionId,
        },
      });
      expect(malformed.status).toBe(406);
      await malformed.text();
      const waitMs = decodeJwt(shortToken).exp! * 1000 - Date.now() + 100;
      await new Promise(resolve => setTimeout(resolve, Math.max(0, waitMs)));
      await fixture.mcpServers[0]!.sendToolListChanged();
      expect(await readSse(renewedReader)).toContain('notifications/tools/list_changed');
    } finally {
      await reader.cancel().catch(() => {});
      await renewedReader?.cancel().catch(() => {});
    }
  });

  it('preserves the legacy unbound OAuth session SDK payload boundary and error order', async () => {
    const fixture = await startOAuthMcp();
    const token = await signToken({
      key: fixture.key, issuer: fixture.auth.issuer, audience: fixture.resource,
      scopes: ['folderforge:read', 'folderforge:write'],
    });
    const sessionId = await initializeOAuthSession(fixture.resource, token);
    const headers = {
      authorization: `Bearer ${token}`, 'content-type': 'application/json',
      accept: 'application/json, text/event-stream', 'mcp-session-id': sessionId,
    };
    const send = async (body: string, extraHeaders: Record<string, string> = {}) => {
      const response = await fetch(fixture.resource, {
        method: 'POST', headers: { ...headers, ...extraHeaders }, body,
      });
      return { status: response.status, body: await response.text() };
    };
    const validBody = JSON.stringify({
      jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'write_test', arguments: {} },
    });
    const max = 4 * 1024 * 1024; // existing SDK wire bound, not a usage limit
    const boundaryBody = ' '.repeat(max - Buffer.byteLength(validBody)) + validBody;
    // The SDK checks headers before reading any request body, and its
    // framework-defined body bound is 4 MiB in this standalone mode.
    expect(await send(boundaryBody)).toMatchObject({ status: 200, body: expect.stringContaining('write_test') });
    expect((await send('{', { accept: 'text/plain' })).status).toBe(406);
    expect((await send('{', { 'content-type': 'text/plain' })).status).toBe(415);
    expect((await send(boundaryBody + ' ')).status).toBe(413);
    // Also exercise the streaming limit without a declared Content-Length or
    // EOF. A 413 must be sent, not a socket reset during iterator cleanup;
    // the connection must not remain open indefinitely on a stalled sender.
    const streamed = Promise.withResolvers<{ status: number | undefined; body: string }>();
    const closed = Promise.withResolvers<void>();
    const oversized = httpRequest(fixture.resource, {
      method: 'POST', headers: { ...headers, 'transfer-encoding': 'chunked' },
    }, response => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(Buffer.from(chunk)));
      response.on('end', () => streamed.resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString() }));
      response.on('error', streamed.reject);
    });
    oversized.on('error', streamed.reject);
    oversized.on('socket', socket => socket.once('close', () => closed.resolve()));
    try {
      oversized.write(boundaryBody + ' ');
      expect(await streamed.promise).toMatchObject({ status: 413, body: expect.stringContaining('Payload Too Large') });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const disconnected = await Promise.race([
          closed.promise.then(() => true), new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 2000); }),
        ]);
        expect(disconnected).toBe(true);
      } finally { if (timer) clearTimeout(timer); }
    } finally { oversized.destroy(); }
    expect((await send('{')).status).toBe(400);
    expect(fixture.calls.map(call => call.name)).toEqual(['write_test']);
  });

  it('flushes the declared-overflow rejection while allowing an uploading legacy OAuth client to finish within the bounded drain', async () => {
    const fixture = await startOAuthMcp();
    const token = await signToken({
      key: fixture.key, issuer: fixture.auth.issuer, audience: fixture.resource,
    });
    const sessionId = await initializeOAuthSession(fixture.resource, token);
    const url = new URL(fixture.resource);
    const max = 4 * 1024 * 1024;
    const headers = (length: number) => [
      'POST /mcp HTTP/1.1', `Host: ${url.host}`, `Authorization: Bearer ${token}`,
      'Content-Type: application/json', 'Accept: application/json, text/event-stream',
      `Mcp-Session-Id: ${sessionId}`, `Content-Length: ${length}`, 'Connection: keep-alive', '', '',
    ].join('\r\n');
    // Do not rely on an Undici upload/early-FIN scheduling race. A real raw
    // TCP client receives the first 413 while its declared body is incomplete,
    // then deterministically sends the rest and a second HTTP request.
    const client = createConnection({ host: url.hostname, port: Number(url.port) });
    const first = Promise.withResolvers<string>();
    const second = Promise.withResolvers<string>();
    const connected = Promise.withResolvers<void>();
    let received = '';
    client.once('connect', connected.resolve);
    const fail = (error: Error) => { connected.reject(error); first.reject(error); second.reject(error); };
    client.on('error', fail);
    client.once('close', () => fail(new Error('OAuth test connection closed before both responses')));
    client.on('data', chunk => {
      received += chunk.toString('utf8');
      if (received.includes('Payload Too Large')) first.resolve(received);
      if (received.includes('HTTP/1.1 400') && received.includes('Parse error: Invalid JSON')) second.resolve(received);
    });
    // Avoid dangling rejections if connection or the first response fails.
    void first.promise.catch(() => {});
    void second.promise.catch(() => {});
    try {
      await connected.promise;
      client.write(headers(max + 1) + ' ');
      const early = await first.promise;
      expect(early).toContain('HTTP/1.1 413');
      expect(early.toLowerCase()).toContain('connection: keep-alive');
      // Complete the rejected body, then a deliberately invalid tiny request
      // on the same connection. Its response proves the drain consumed only
      // the original body and did not close/reset a compliant uploading peer.
      client.write(' '.repeat(max) + headers(1) + '{');
      expect(await second.promise).toContain('HTTP/1.1 400');
      expect(fixture.calls).toHaveLength(0);
    } finally { client.destroy(); }
  });

  it('advertises per-tool OAuth scopes and enforces write scope before execution', async () => {
    const fixture = await startOAuthMcp();
    const readToken = await signToken({
      key: fixture.key,
      issuer: fixture.auth.issuer,
      audience: fixture.resource,
      scopes: ['folderforge:read'],
    });

    const listed = await rpc(`${fixture.base}/mcp`, readToken, 'tools/list', undefined, 2);
    expect(listed.response.status).toBe(200);
    const tools = (listed.message.result as { tools: Array<Record<string, unknown>> }).tools;
    const read = tools.find((entry) => entry.name === 'read_test');
    const write = tools.find((entry) => entry.name === 'write_test');
    expect(read?.securitySchemes ?? (read?._meta as Record<string, unknown>)?.securitySchemes).toEqual([
      { type: 'oauth2', scopes: ['folderforge:read'] },
    ]);
    expect(write?.securitySchemes ?? (write?._meta as Record<string, unknown>)?.securitySchemes).toEqual([
      { type: 'oauth2', scopes: ['folderforge:read', 'folderforge:write'] },
    ]);

    const readCall = await rpc(
      `${fixture.base}/mcp`,
      readToken,
      'tools/call',
      { name: 'read_test', arguments: {} },
      3
    );
    expect((readCall.message.result as { isError?: boolean }).isError).not.toBe(true);
    expect(fixture.calls.map((call) => call.name)).toEqual(['read_test']);
    expect(fixture.calls[0]?.principal).toMatchObject({ role: 'agent', authMode: 'oauth' });

    const denied = await rpc(
      `${fixture.base}/mcp`,
      readToken,
      'tools/call',
      { name: 'write_test', arguments: {} },
      4
    );
    const deniedResult = denied.message.result as {
      isError?: boolean;
      _meta?: Record<string, unknown>;
    };
    expect(deniedResult.isError).toBe(true);
    expect(deniedResult._meta?.['mcp/www_authenticate']).toEqual([
      expect.stringContaining('error="insufficient_scope"'),
    ]);
    expect(fixture.calls.map((call) => call.name)).toEqual(['read_test']);

    const writeToken = await signToken({
      key: fixture.key,
      issuer: fixture.auth.issuer,
      audience: fixture.resource,
      scopes: ['folderforge:read', 'folderforge:write'],
    });
    const allowed = await rpc(
      `${fixture.base}/mcp`,
      writeToken,
      'tools/call',
      { name: 'write_test', arguments: {} },
      5
    );
    expect((allowed.message.result as { isError?: boolean }).isError).not.toBe(true);
    expect(fixture.calls.map((call) => call.name)).toEqual(['read_test', 'write_test']);
  });

  it.each([
    { change: 'scope downgrade', claims: { scopes: ['folderforge:read'] } },
    { change: 'role change', claims: { roles: ['viewer'] } },
    { change: 'organization change', claims: { organizationId: 'other-organization' } },
    { change: 'team change', claims: { teamIds: ['other-team'] } },
  ])('rejects legacy session authorization drift: $change', async ({ claims }) => {
    const fixture = await startOAuthMcp();
    const options = {
      key: fixture.key,
      issuer: fixture.auth.issuer,
      audience: fixture.resource,
      scopes: ['folderforge:read', 'folderforge:write'],
      roles: ['agent', 'member'],
      organizationId: 'owner-organization',
      teamIds: ['owner-team', 'development'],
    };
    const initialToken = await signToken(options);
    const initialized = await rpc(`${fixture.base}/mcp`, initialToken, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'oauth-session-fixture', version: '1.0.0' },
    }, 1);
    expect(initialized.response.status).toBe(200);
    const sessionId = initialized.response.headers.get('mcp-session-id');
    expect(sessionId).toBeTruthy();
    const sessionHeaders = { 'mcp-session-id': sessionId! };
    const acknowledged = await fetch(`${fixture.base}/mcp`, {
      method: 'POST',
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        authorization: `Bearer ${initialToken}`,
        ...sessionHeaders,
      },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    expect(acknowledged.status).toBe(202);
    await acknowledged.text();

    const changedToken = await signToken({ ...options, ...claims });
    const denied = await rpc(`${fixture.base}/mcp`, changedToken, 'tools/call',
      { name: 'write_test', arguments: {} }, 2, sessionHeaders);
    expect(denied.response.status).toBe(404);
    expect(fixture.calls).toHaveLength(0);

    // A valid renewal with equivalent rights in a different order can continue
    // the session; security context pinning must not pin the raw JWT.
    const renewedToken = await signToken({
      ...options,
      expiresInSeconds: 600,
      scopes: [...options.scopes].reverse(),
      roles: [...options.roles].reverse(),
      teamIds: [...options.teamIds].reverse(),
    });
    const allowed = await rpc(`${fixture.base}/mcp`, renewedToken, 'tools/call',
      { name: 'write_test', arguments: {} }, 3, sessionHeaders);
    expect(allowed.response.status).toBe(200);
    expect((allowed.message.result as { isError?: boolean }).isError).not.toBe(true);
    expect(fixture.calls.map(call => call.name)).toEqual(['write_test']);
  });

  it('binds legacy OAuth resource discovery, reads and subscriptions to owner-indexed metadata', async () => {
    const processList = vi.fn(() => [{ id: 'OTHER-OWNER-PROCESS' }]);
    const artifactList = vi.fn(() => [{ id: 'OTHER-OWNER-ARTIFACT' }]);
    const workspaceList = vi.fn(() => [{ projectRoot: '/other-owner/workspace' }]);
    const projectRoot = vi.fn(() => { throw new Error('Unowned git reader must never run'); });
    const tasks = vi.fn((principal: ToolPrincipal) => [{ owner: principal.id }]);
    const workflows = vi.fn((principal: ToolPrincipal) => [{ owner: principal.id }]);
    const container = {
      mcpTasks: { snapshot: tasks },
      workflows: { list: workflows },
      processes: { list: processList },
      artifacts: { stats: () => ({ count: 1 }), list: artifactList },
      workspace: { getActive: () => null, list: workspaceList },
      config: { workspace: { allowedDirectories: ['/other-owner/workspace'] } },
      policy: { getMode: () => 'readonly', secret: { redactValue: (value: unknown) => value } },
      projectRoot,
    } as unknown as Container;
    const fixture = await startOAuthMcp({ container });
    const allowedUris = ['folderforge://tasks', 'folderforge://workflows'];
    const hiddenUris = [
      'folderforge://processes', 'folderforge://artifacts',
      'folderforge://workspace/status', 'folderforge://git/status',
    ];
    const owners = new Set<string>();
    for (const [subject, scopes] of [
      ['owner-a', ['folderforge:read']],
      ['owner-b', ['folderforge:read', 'folderforge:write']],
    ] as const) {
      const token = await signToken({
        key: fixture.key, issuer: fixture.auth.issuer, audience: fixture.resource,
        subject, scopes: [...scopes],
      });
      const init = await rpc(fixture.resource, token, 'initialize', {
        protocolVersion: '2025-06-18', capabilities: {},
        clientInfo: { name: 'oauth-resource-fixture', version: '1.0.0' },
      }, 1);
      expect(init.response.status).toBe(200);
      const sessionId = init.response.headers.get('mcp-session-id');
      expect(sessionId).toBeTruthy();
      const sessionHeaders = { 'mcp-session-id': sessionId! };
      const ack = await fetch(fixture.resource, {
        method: 'POST',
        headers: {
          accept: 'application/json, text/event-stream', 'content-type': 'application/json',
          authorization: `Bearer ${token}`, ...sessionHeaders,
        },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      });
      expect(ack.status).toBe(202);
      await ack.text();
      let id = 2;
      const call = (method: string, params?: Record<string, unknown>) =>
        rpc(fixture.resource, token, method, params, id++, sessionHeaders);
      const listing = await call('resources/list');
      expect.soft((listing.message.result as { resources: Array<{ uri: string }> }).resources
        .map(resource => resource.uri).sort()).toEqual(allowedUris);
      for (const uri of hiddenUris) {
        for (const method of ['resources/read', 'resources/subscribe', 'resources/unsubscribe']) {
          const denied = await call(method, { uri });
          expect.soft(denied.message.error, `${method} ${uri}`).toBeTruthy();
        }
      }
      for (const uri of allowedUris) {
        const result = await call('resources/read', { uri });
        const records = JSON.parse((result.message.result as { contents: Array<{ text: string }> }).contents[0]!.text) as Array<{ owner: string }>;
        expect(records).toHaveLength(1);
        owners.add(records[0]!.owner);
        expect((await call('resources/subscribe', { uri })).message.error).toBeUndefined();
        expect((await call('resources/unsubscribe', { uri })).message.error).toBeUndefined();
      }
    }
    expect(owners.size).toBe(2);
    expect.soft(processList).not.toHaveBeenCalled();
    expect.soft(artifactList).not.toHaveBeenCalled();
    expect.soft(workspaceList).not.toHaveBeenCalled();
    expect.soft(projectRoot).not.toHaveBeenCalled();
  });

  it('uses dynamic call classification for OAuth step-up before dispatch', async () => {
    const fixture = await startOAuthMcp();
    const readToken = await signToken({
      key: fixture.key,
      issuer: fixture.auth.issuer,
      audience: fixture.resource,
      scopes: ['folderforge:read'],
    });

    const readDispatch = await rpc(
      `${fixture.base}/mcp`,
      readToken,
      'tools/call',
      { name: 'dispatch_test', arguments: { operation: 'read' } },
      6
    );
    expect((readDispatch.message.result as { isError?: boolean }).isError).not.toBe(true);
    expect(fixture.calls.map((call) => call.name)).toEqual(['dispatch_test']);

    const writeDispatch = await rpc(
      `${fixture.base}/mcp`,
      readToken,
      'tools/call',
      { name: 'dispatch_test', arguments: { operation: 'write' } },
      7
    );
    const denied = writeDispatch.message.result as {
      isError?: boolean;
      _meta?: Record<string, unknown>;
    };
    expect(denied.isError).toBe(true);
    expect(denied._meta?.['mcp/www_authenticate']).toEqual([
      expect.stringContaining('scope="folderforge:read folderforge:write"'),
    ]);
    expect(fixture.calls.map((call) => call.name)).toEqual(['dispatch_test']);
  });

  it.each(['1e400', '1e308'])('rejects a signed JWT with unrepresentable expiry %s', async expiry => {
    const fixture = await startOAuthMcp();
    // JWT claim JSON can contain an exponent which decodes to Infinity or
    // overflows when converted from seconds to milliseconds.
    const claims = JSON.stringify({
      iss: fixture.auth.issuer, aud: fixture.resource, sub: 'user-123',
      scope: 'folderforge:read folderforge:write', exp: 'EXPIRY_PLACEHOLDER',
    }).replace('"EXPIRY_PLACEHOLDER"', expiry);
    const token = await new CompactSign(Buffer.from(claims)).setProtectedHeader({
      alg: 'RS256', kid: fixture.key.kid, typ: 'at+jwt',
    }).sign(fixture.key.privateKey);
    const denied = await rpc(fixture.resource, token, 'tools/call', { name: 'read_test' }, 1);
    expect(denied.response.status).toBe(401);
    expect(denied.response.headers.get('www-authenticate')).toContain('error="invalid_token"');
    expect(fixture.calls).toHaveLength(0);
  });

  it('fails closed for malformed, expired, not-yet-valid, issuer, audience, and signature failures', async () => {
    const fixture = await startOAuthMcp();
    const otherKey = await createKey('attacker');
    const invalidTokens = [
      'not-a-jwt',
      await signToken({
        key: fixture.key,
        issuer: fixture.auth.issuer,
        audience: fixture.resource,
        expiresInSeconds: -10,
      }),
      await signToken({
        key: fixture.key,
        issuer: fixture.auth.issuer,
        audience: fixture.resource,
        notBeforeSeconds: 60,
      }),
      await signToken({
        key: fixture.key,
        issuer: `${fixture.auth.issuer}/wrong`,
        audience: fixture.resource,
      }),
      await signToken({
        key: fixture.key,
        issuer: fixture.auth.issuer,
        audience: `${fixture.base}/other-resource`,
      }),
      await signToken({
        key: otherKey,
        issuer: fixture.auth.issuer,
        audience: fixture.resource,
      }),
      await signToken({
        key: fixture.key,
        issuer: fixture.auth.issuer,
        audience: fixture.resource,
        tokenType: 'id_token+jwt',
      }),
    ];

    for (const token of invalidTokens) {
      const response = await fetch(`${fixture.base}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toContain('error="invalid_token"');
    }

    const apiKeyBypass = await fetch(`${fixture.base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'legacy-secret' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(apiKeyBypass.status).toBe(401);
  });

  it.each([
    { label: 'missing', claims: {} },
    { label: 'empty', claims: { sub: '' } },
    { label: 'non-string', claims: { sub: 123 } },
    { label: 'whitespace-only', claims: { sub: ' \t ' } },
  ])('rejects a correctly signed access token with $label subject before dispatch', async ({ claims }) => {
    const fixture = await startOAuthMcp();
    const token = await signRawIdentityToken(fixture, {
      ...claims,
      client_id: 'chatgpt-test-client',
    });

    const denied = await rpc(fixture.resource, token, 'tools/call', { name: 'write_test', arguments: {} }, 1);
    expect(denied.response.status).toBe(401);
    expect(denied.response.headers.get('www-authenticate')).toContain('error="invalid_token"');
    expect(fixture.calls).toEqual([]);
  });

  it('rejects NUL-delimited identity aliases before principal construction or dispatch', async () => {
    const fixture = await startOAuthMcp();
    // Each distinct tuple would hash the same delimiter-separated input.
    const claims = [
      { sub: 'alice\u0000client', client_id: 'agent' },
      { sub: 'alice', client_id: 'client\u0000agent' },
      { sub: 'alice', azp: 'client\u0000agent' },
    ];
    const results = [];
    for (const [index, identity] of claims.entries()) {
      const token = await signRawIdentityToken(fixture, identity);
      results.push(await rpc(fixture.resource, token, 'tools/call', { name: 'write_test', arguments: {} }, index + 1));
    }
    expect(results.map(({ response }) => response.status)).toEqual([401, 401, 401]);
    for (const { response } of results) {
      expect(response.headers.get('www-authenticate')).toContain('error="invalid_token"');
    }
    expect(fixture.calls).toEqual([]);
  });

  it('preserves effective OAuth client identity for client_id, azp and subject fallback', async () => {
    const fixture = await startOAuthMcp();
    const identities = [
      { sub: 'alice', client_id: 'alice' },
      { sub: 'alice', azp: 'alice' },
      { sub: 'alice' },
    ];
    for (const [index, identity] of identities.entries()) {
      const token = await signRawIdentityToken(fixture, identity);
      const result = await rpc(fixture.resource, token, 'tools/call', { name: 'read_test', arguments: {} }, index + 1);
      expect(result.response.status).toBe(200);
      expect((result.message.result as { isError?: boolean }).isError).not.toBe(true);
    }
    expect(fixture.calls.map(({ principal }) => principal?.oauthClientId)).toEqual(['alice', 'alice', 'alice']);
    expect(new Set(fixture.calls.map(({ principal }) => principal?.id)).size).toBe(1);
  });

  it('accepts a newly rotated JWKS key after an unknown kid refetch', async () => {
    const fixture = await startOAuthMcp();
    const first = await signToken({
      key: fixture.key,
      issuer: fixture.auth.issuer,
      audience: fixture.resource,
    });
    expect((await rpc(`${fixture.base}/mcp`, first, 'tools/list', undefined, 1)).response.status).toBe(200);

    const rotated = await createKey('key-2');
    fixture.auth.setKey(rotated);
    const second = await signToken({
      key: rotated,
      issuer: fixture.auth.issuer,
      audience: fixture.resource,
    });
    expect((await rpc(`${fixture.base}/mcp`, second, 'tools/list', undefined, 2)).response.status).toBe(200);
  });

  it('rejects authorization-server metadata without PKCE S256', async () => {
    const key = await createKey('key-1');
    const auth = await startAuthorizationFixture(key);
    auth.setPkceMethods(['plain']);
    await expect(
      createOAuthRuntime({
        resource: 'http://127.0.0.1:7444/mcp',
        issuer: auth.issuer,
        scopes: ['folderforge:read', 'folderforge:write'],
        readScope: 'folderforge:read',
        writeScope: 'folderforge:write',
        clientRegistration: 'cimd',
        algorithms: ['RS256'],
        allowInsecureHttpForDevelopment: true,
        requestTimeoutMs: 1_000,
      })
    ).rejects.toThrow(/PKCE S256/);
  });

  it('rejects missing CIMD support and a discovered JWKS host with a different port', async () => {
    const key = await createKey('key-1');
    const auth = await startAuthorizationFixture(key);
    const baseConfig = {
      resource: 'http://127.0.0.1:7444/mcp',
      issuer: auth.issuer,
      scopes: ['folderforge:read', 'folderforge:write'],
      readScope: 'folderforge:read',
      writeScope: 'folderforge:write',
      clientRegistration: 'cimd' as const,
      algorithms: ['RS256'],
      allowInsecureHttpForDevelopment: true,
      requestTimeoutMs: 1_000,
    };

    auth.setCimdSupported(false);
    await expect(createOAuthRuntime(baseConfig)).rejects.toThrow(/client_id_metadata_document_supported/);

    auth.setCimdSupported(true);
    auth.setJwksUri('http://127.0.0.1:1/jwks');
    await expect(createOAuthRuntime(baseConfig)).rejects.toThrow(/not trusted/);
  });

  it('enforces a tunnel gateway guard before OAuth while preserving public audience and user identity', async () => {
    const key = await createKey('tunnel-key');
    const auth = await startAuthorizationFixture(key);
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const tunnelId = `tunnel_${'a'.repeat(32)}`;
    const publicResource = `https://api.openai.com/v1/mcp/${tunnelId}`;
    const metadataUrl = `${base}/.well-known/oauth-protected-resource/mcp`;
    const gatewayHeader = 'X-FolderForge-Tunnel-Guard';
    const gatewayToken = 'per-run-gateway-secret';
    const { registry, calls } = createRegistryFixture();
    const server = await startHttpTransport(
      (principal) =>
        createMcpServer(registry, {
          name: 'folderforge-tunnel-oauth-test',
          version: '0.0.0',
          principal,
        }),
      {
        host: '127.0.0.1',
        port,
        authMode: 'oauth',
        gatewayGuard: { header: gatewayHeader, token: gatewayToken },
        oauth: {
          resource: publicResource,
          metadataUrl,
          issuer: auth.issuer,
          scopes: ['folderforge:read', 'folderforge:write'],
          readScope: 'folderforge:read',
          writeScope: 'folderforge:write',
          clientRegistration: 'cimd',
          algorithms: ['RS256'],
          clockToleranceSeconds: 0,
          requestTimeoutMs: 2_000,
          jwksCacheTtlMs: 60_000,
          jwksCooldownMs: 0,
          allowInsecureHttpForDevelopment: true,
        },
      }
    );
    servers.push(server);

    const unguardedMetadata = await fetch(metadataUrl);
    expect(unguardedMetadata.status).toBe(401);
    expect(await unguardedMetadata.json()).toMatchObject({ error: 'gateway_unauthorized' });

    const metadata = await fetch(metadataUrl, {
      headers: { [gatewayHeader]: gatewayToken },
    });
    expect(metadata.status).toBe(200);
    expect(await metadata.json()).toMatchObject({
      resource: publicResource,
      authorization_servers: [auth.issuer],
    });

    const oauthChallenge = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        [gatewayHeader]: gatewayToken,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(oauthChallenge.status).toBe(401);
    expect(oauthChallenge.headers.get('www-authenticate')).toContain(
      `resource_metadata="${metadataUrl}"`
    );

    const token = await signToken({
      key,
      issuer: auth.issuer,
      audience: publicResource,
      scopes: ['folderforge:read'],
      subject: 'tunnel-user',
      clientId: 'chatgpt-tunnel-client',
    });

    const missingGuard = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    expect(missingGuard.status).toBe(401);
    expect(await missingGuard.json()).toMatchObject({ error: 'gateway_unauthorized' });

    const listed = await rpc(
      `${base}/mcp`,
      token,
      'tools/list',
      undefined,
      3,
      { [gatewayHeader]: gatewayToken }
    );
    expect(listed.response.status).toBe(200);

    const called = await rpc(
      `${base}/mcp`,
      token,
      'tools/call',
      { name: 'read_test', arguments: {} },
      4,
      { [gatewayHeader]: gatewayToken }
    );
    expect((called.message.result as { isError?: boolean }).isError).not.toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.principal).toMatchObject({
      authMode: 'oauth',
      oauthClientId: 'chatgpt-tunnel-client',
      scopes: ['folderforge:read'],
    });
  });

});
