import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request as httpRequest, type Server as HttpServer } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it } from 'vitest';
import { withExecutionContext } from '../../src/core/principal.js';
import { defaultConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import { createMcpServer } from '../../src/server/mcp-server.js';
import { createModernMcpServer } from '../../src/server/protocol/modern-adapter.js';
import { startHttpTransport } from '../../src/server/transports/http.js';
import { buildRegistry } from '../../src/tools/index.js';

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

describe('authenticated MCP HTTP workspace binding', () => {
  it.each(['legacy', 'dual'] as const)('pins a %s listener to its configured workspace across fresh and existing requests', async protocolMode => {
    const parent = mkdtempSync(join(tmpdir(), 'ff-http-project-binding-'));
    roots.push(parent);
    const a = join(parent, 'a');
    const b = join(parent, 'b');
    mkdirSync(a);
    mkdirSync(b);
    writeFileSync(join(a, 'README.md'), 'Workspace A content');
    writeFileSync(join(b, 'README.md'), 'Workspace B content');

    const config = defaultConfig(a);
    config.workspace.allowedDirectories = [parent];
    config.policy.defaultMode = 'dev';
    const container = new Container(config);
    const registry = buildRegistry(container);
    const token = 'http-project-binding-fixture-token';
    let onAuthorityCheck: (() => void) | undefined;
    const server = await startHttpTransport(
      // The same project context binding used by the production HTTP factory.
      principal => createMcpServer(registry, {
        name: 'ff-http-project-binding', version: '1.0.0', container,
        principal: withExecutionContext(principal, container.projectRoot()),
      }),
      {
        host: '127.0.0.1', port: 0, authMode: 'token', token,
        workspaceBinding: {
          root: a,
          currentRoot: () => {
            onAuthorityCheck?.();
            return container.projectRoot();
          },
        },
        protocolMode,
        modernServerFactory: principal => createModernMcpServer(registry, {
          name: 'ff-http-project-binding', version: '1.0.0', container,
          principal: withExecutionContext(principal, container.projectRoot()),
          allowedToolNames: new Set(registry.listAgentActive().map(t => t.name)),
        }),
      },
    );
    servers.push(server);
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('HTTP fixture did not bind');
    const base = new URL(`http://127.0.0.1:${address.port}/mcp`);

    const unauthorized = await fetch(base, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(unauthorized.status).toBe(401);
    await unauthorized.text();

    const connect = async () => {
      const client = new Client({ name: 'ff-project-binding-client', version: '1.0.0' }, { capabilities: {} });
      const transport = new StreamableHTTPClientTransport(base, {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      });
      clients.push(client);
      await client.connect(transport);
      expect(transport.sessionId).toBeTruthy();
      return { client, transport };
    };

    const original = await connect();
    const tools = await original.client.listTools();
    expect(tools.tools.map(tool => tool.name)).toEqual(expect.arrayContaining(['file_read', 'file_write']));
    const readA = await original.client.callTool({ name: 'file_read', arguments: { path: 'README.md' } });
    expect(readA.isError).not.toBe(true);
    expect(JSON.stringify(readA)).toContain('Workspace A content');

    expect(await registry.call('workspace_activate', { path: b }, {
      principal: { id: 'credential:owner-fixture', role: 'admin', authMode: 'token' },
    })).toMatchObject({ ok: true });
    expect(container.projectRoot()).toBe(b);

    const rpc = async (
      method: string,
      params: Record<string, unknown> = {},
      headers: Record<string, string> = {},
    ) => {
      const response = await fetch(base, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`, 'content-type': 'application/json',
          accept: 'application/json, text/event-stream', ...headers,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method, params }),
      });
      return { status: response.status, body: await response.text(), sessionId: response.headers.get('mcp-session-id') };
    };
    const legacyHeaders = {
      'mcp-session-id': original.transport.sessionId!,
      'mcp-protocol-version': '2025-11-25',
    };
    const init = {
      protocolVersion: '2025-11-25', capabilities: {},
      clientInfo: { name: 'fresh-client', version: '1.0.0' },
    };
    const modernMeta = {
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientInfo': { name: 'modern-client', version: '1.0.0' },
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    };
    const modernHeaders = {
      'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': 'file_read',
    };
    for (const denied of [
      await rpc('tools/call', { name: 'file_read', arguments: { path: 'README.md' } }, legacyHeaders),
      await rpc('tools/call', { name: 'file_write', arguments: { path: 'blocked.txt', content: 'forbidden' } }, legacyHeaders),
      await rpc('resources/read', { uri: 'folderforge://workspace/status' }, legacyHeaders),
      await rpc('initialize', init),
      ...(protocolMode === 'dual'
        ? [await rpc('tools/call', { name: 'file_read', arguments: { path: 'README.md' }, ...modernMeta }, modernHeaders)]
        : []),
    ]) {
      expect(denied.status).toBe(403);
      expect(denied.body).toContain('WORKSPACE_PRINCIPAL_SCOPE_MISMATCH');
      expect(denied.body).not.toContain('Workspace B content');
      expect(denied.sessionId).toBeNull();
    }
    expect(existsSync(join(a, 'blocked.txt'))).toBe(false);
    expect(existsSync(join(b, 'blocked.txt'))).toBe(false);

    container.workspace.setCurrent(a);
    const fresh = await connect();
    expect(fresh.transport.sessionId).not.toBe(original.transport.sessionId);
    const restored = await fresh.client.callTool({ name: 'file_read', arguments: { path: 'README.md' } });
    expect(restored.isError).not.toBe(true);
    expect(JSON.stringify(restored)).toContain('Workspace A content');
    if (protocolMode === 'dual') {
      const modern = await rpc('tools/call', { name: 'file_read', arguments: { path: 'README.md' }, ...modernMeta }, modernHeaders);
      expect(modern.status).toBe(200);
      expect(modern.body).toContain('Workspace A content');
    }

    // Deterministically switch workspace after authentication/initial authority
    // validation, while a stateful request body is incomplete. No handler
    // (including resources, which bypass registry tool checks) should run.
    const authorityReached = Promise.withResolvers<void>();
    onAuthorityCheck = () => authorityReached.resolve();
    const delayedResult = Promise.withResolvers<{ status: number | undefined; body: string }>();
    const delayed = httpRequest(base, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`, 'content-type': 'application/json',
        accept: 'application/json, text/event-stream', 'transfer-encoding': 'chunked',
        'mcp-session-id': fresh.transport.sessionId!, 'mcp-protocol-version': '2025-11-25',
      },
    }, response => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(Buffer.from(chunk)));
      response.on('end', () => delayedResult.resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString() }));
      response.on('error', delayedResult.reject);
    });
    delayed.on('error', delayedResult.reject);
    delayed.write('{');
    await authorityReached.promise;
    onAuthorityCheck = undefined;
    container.workspace.setCurrent(b);
    delayed.end('"jsonrpc":"2.0","id":30,"method":"resources/read","params":{"uri":"folderforge://workspace/status"}}');
    const raced = await delayedResult.promise;
    expect(raced.status).toBe(403);
    expect(raced.body).toContain('WORKSPACE_PRINCIPAL_SCOPE_MISMATCH');
  });

  it('preserves explicit auth-none local workspace selection', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'ff-http-local-workspace-'));
    roots.push(parent);
    const a = join(parent, 'a');
    const b = join(parent, 'b');
    mkdirSync(a);
    mkdirSync(b);
    writeFileSync(join(b, 'README.md'), 'Local workspace B');
    const config = defaultConfig(a);
    config.workspace.allowedDirectories = [parent];
    const container = new Container(config);
    const registry = buildRegistry(container);
    const server = await startHttpTransport(
      principal => createMcpServer(registry, {
        name: 'ff-auth-none-local-workspace', version: '1.0.0', container,
        principal: withExecutionContext(principal, container.projectRoot()),
      }),
      {
        host: '127.0.0.1', port: 0, authMode: 'none', allowUnauthenticatedTunnel: true,
        workspaceBinding: { root: a, currentRoot: () => container.projectRoot() },
      },
    );
    servers.push(server);
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('HTTP fixture did not bind');
    const client = new Client({ name: 'ff-local-client', version: '1.0.0' }, { capabilities: {} });
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`), {
      requestInit: { headers: { authorization: 'Bearer unverified' } },
    });
    clients.push(client);
    await client.connect(transport);
    container.workspace.activate(b);
    const result = await client.callTool({ name: 'file_read', arguments: { path: 'README.md' } });
    expect(result.isError).not.toBe(true);
    expect(JSON.stringify(result)).toContain('Local workspace B');
  });
});
