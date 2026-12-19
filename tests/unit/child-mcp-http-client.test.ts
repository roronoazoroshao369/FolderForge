import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { ChildMcpError, ChildMcpRequestError } from '../../src/adapters/child-mcp/client.js';
import {
  HttpChildClient,
  MAX_HTTP_MCP_RESPONSE_BYTES,
  redactChildHeaders,
  validateChildMcpUrl,
} from '../../src/adapters/child-mcp/http-client.js';
import {
  AdapterUnavailableError,
  ChildMcpRegistry,
} from '../../src/adapters/child-mcp/registry.js';
import type { AdapterDef } from '../../src/core/types.js';

const servers: Server[] = [];
const clients: HttpChildClient[] = [];
const registries: ChildMcpRegistry[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.stopAndWait(200)));
  await Promise.all(registries.splice(0).map((registry) => registry.stopAllAndWait(200)));
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolveClose) => {
          server.close(() => resolveClose());
          server.closeAllConnections?.();
        })
    )
  );
});

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

interface MockMcpHttpState {
  url: string;
  sseUrl: string;
  sessionsCreated: string[];
  deletedSessions: string[];
  observedAuthHeaders: Array<string | undefined>;
  observedApiKeys: Array<string | undefined>;
  expireActiveSessions: () => void;
  setDynamicTools: (names: string[]) => void;
}

async function startMockMcpServer(
  options: {
    requireBearer?: string;
    oversizedToolBytes?: number;
  } = {}
): Promise<MockMcpHttpState> {
  const activeSessions = new Set<string>();
  const sessionsCreated: string[] = [];
  const deletedSessions: string[] = [];
  const observedAuthHeaders: Array<string | undefined> = [];
  const observedApiKeys: Array<string | undefined> = [];
  const sseClients = new Map<string, ServerResponse>();
  let sessionCounter = 0;
  let toolNames = ['alpha_tool', 'beta_tool'];

  const dispatchRpc = (
    rpc: { id?: number; method?: string; params?: Record<string, unknown> },
    res: ServerResponse,
    sseSink?: ServerResponse
  ): void => {
    const id = rpc.id;
    const method = rpc.method;
    const params = rpc.params ?? {};

    const sendJson = (payload: unknown, headers: Record<string, string> = {}): void => {
      const body = JSON.stringify(payload);
      res.writeHead(200, {
        'Content-Type': 'application/json',
        ...headers,
      });
      res.end(body);
    };

    if (method === 'initialize') {
      sessionCounter += 1;
      const sid = `mcp-session-${sessionCounter}`;
      activeSessions.add(sid);
      sessionsCreated.push(sid);
      const reply = {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: LATEST_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: 'mock-remote-mcp', version: '1.0.0' },
        },
      };
      if (sseSink) {
        res.writeHead(202).end();
        sseSink.write(`event: message\ndata: ${JSON.stringify(reply)}\n\n`);
        return;
      }
      sendJson(reply, { 'Mcp-Session-Id': sid });
      return;
    }

    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      res.writeHead(202).end();
      return;
    }

    if (method === 'ping') {
      const reply = { jsonrpc: '2.0', id, result: {} };
      if (sseSink) {
        res.writeHead(202).end();
        sseSink.write(`event: message\ndata: ${JSON.stringify(reply)}\n\n`);
        return;
      }
      sendJson(reply);
      return;
    }

    if (method === 'tools/list') {
      const cursor = typeof params.cursor === 'string' ? params.cursor : undefined;
      let result: Record<string, unknown>;
      if (toolNames.length > 1 && cursor === undefined) {
        result = {
          tools: [{ name: toolNames[0]!, description: 'First remote tool' }],
          nextCursor: 'page-2',
        };
      } else {
        result = {
          tools: toolNames.slice(1).map((name) => ({ name, description: `Tool ${name}` })),
        };
      }
      const reply = { jsonrpc: '2.0', id, result };
      if (sseSink) {
        res.writeHead(202).end();
        sseSink.write(`event: message\ndata: ${JSON.stringify(reply)}\n\n`);
        return;
      }
      sendJson(reply);
      return;
    }

    if (method === 'tools/call') {
      const name = String(params.name ?? '');
      const callArgs = (params.arguments as Record<string, unknown> | undefined) ?? {};

      if (name === 'sse_echo') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
        });
        if (callArgs.emitListChanged === true) {
          const notif = JSON.stringify({
            jsonrpc: '2.0',
            method: 'notifications/tools/list_changed',
            params: {},
          });
          res.write(`: heartbeat comment\nevent: message\ndata: ${notif}\n\n`);
        }
        const reply = JSON.stringify({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `sse:${String(callArgs.text ?? '')}` }],
          },
        });
        const midpoint = Math.floor(reply.length / 2);
        res.write(`event: message\ndata: ${reply.slice(0, midpoint)}`);
        setTimeout(() => {
          res.end(`${reply.slice(midpoint)}\n\n`);
        }, 5);
        return;
      }

      if (name === 'slow_hang') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(': keepalive\n\n');
        reqOnClose(res, () => {
          res.end();
        });
        return;
      }

      if (name === 'oversized') {
        const bigSize = options.oversizedToolBytes ?? 4096;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: 'A'.repeat(bigSize) }] },
          })
        );
        return;
      }

      const reply = {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: `json:${String(callArgs.text ?? '')}` }],
        },
      };
      if (sseSink) {
        res.writeHead(202).end();
        sseSink.write(`event: message\ndata: ${JSON.stringify(reply)}\n\n`);
        return;
      }
      sendJson(reply);
      return;
    }

    sendJson({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Unknown method: ${String(method)}` },
    });
  };

  const server = createServer(async (req, res) => {
    observedAuthHeaders.push(req.headers.authorization);
    observedApiKeys.push(
      typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : undefined
    );

    if (options.requireBearer && req.headers.authorization !== `Bearer ${options.requireBearer}`) {
      res.writeHead(401, { 'Content-Type': 'text/plain' });
      res.end(`Unauthorized credential: ${String(req.headers.authorization ?? 'missing')}`);
      return;
    }

    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');

    if (req.method === 'GET' && reqUrl.pathname === '/sse') {
      sessionCounter += 1;
      const sseId = `sse-${sessionCounter}`;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      sseClients.set(sseId, res);
      req.on('close', () => {
        sseClients.delete(sseId);
      });
      res.write(`event: endpoint\ndata: /messages?sseId=${sseId}\n\n`);
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/messages') {
      const sseId = reqUrl.searchParams.get('sseId') ?? '';
      const sseSink = sseClients.get(sseId);
      if (!sseSink) {
        res.writeHead(404).end('Unknown SSE session');
        return;
      }
      const raw = await readBody(req);
      const parsed = JSON.parse(raw) as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
      };
      dispatchRpc(parsed, res, sseSink);
      return;
    }

    if (reqUrl.pathname === '/mcp') {
      if (req.method === 'DELETE') {
        const sid = req.headers['mcp-session-id'];
        if (typeof sid === 'string') {
          activeSessions.delete(sid);
          deletedSessions.push(sid);
        }
        res.writeHead(204).end();
        return;
      }

      if (req.method === 'POST') {
        const raw = await readBody(req);
        const parsed = JSON.parse(raw) as {
          id?: number;
          method?: string;
          params?: Record<string, unknown>;
        };
        if (parsed.method !== 'initialize') {
          const sid = req.headers['mcp-session-id'];
          if (typeof sid !== 'string' || !activeSessions.has(sid)) {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            res.end('Session expired or missing');
            return;
          }
        }
        dispatchRpc(parsed, res);
        return;
      }
    }

    res.writeHead(404).end('Not found');
  });

  servers.push(server);
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Expected bound TCP port');

  return {
    url: `http://127.0.0.1:${addr.port}/mcp`,
    sseUrl: `http://127.0.0.1:${addr.port}/sse`,
    sessionsCreated,
    deletedSessions,
    observedAuthHeaders,
    observedApiKeys,
    expireActiveSessions: () => activeSessions.clear(),
    setDynamicTools: (names: string[]) => {
      toolNames = [...names];
    },
  };
}

function reqOnClose(res: ServerResponse, cb: () => void): void {
  res.on('close', cb);
}

function extractText(result: unknown): string {
  const content = (result as { content?: Array<{ type?: string; text?: string }> })?.content;
  const block = content?.find((entry) => entry.type === 'text');
  if (!block || typeof block.text !== 'string') {
    throw new Error('Expected text content block');
  }
  return block.text;
}

describe('HttpChildClient and ChildMcpRegistry Streamable HTTP / SSE support', () => {
  it('completes Streamable HTTP handshake, Mcp-Session-Id tracking, JSON + SSE tool calls, ping, and DELETE on stop', async () => {
    const server = await startMockMcpServer({ requireBearer: 'super-secret-bearer-token-12345' });
    let listChangedCount = 0;

    const client = new HttpChildClient({
      adapter: 'remote-creative',
      url: server.url,
      transport: 'http',
      headers: {
        Authorization: 'Bearer super-secret-bearer-token-12345',
        'X-API-Key': 'api-key-value-98765',
      },
      onToolsListChanged: () => {
        listChangedCount += 1;
      },
    });
    clients.push(client);

    await client.start();
    expect(client.isReady()).toBe(true);
    expect(client.pid()).toBeUndefined();
    expect(client.protocolVersion()).toBe(LATEST_PROTOCOL_VERSION);
    expect(client.supportsToolsListChanged()).toBe(true);
    expect(client.sessionId()).toBe('mcp-session-1');

    const tools = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(['alpha_tool', 'beta_tool']);

    const jsonRes = await client.callTool('json_echo', { text: 'hello-world' });
    expect(extractText(jsonRes)).toBe('json:hello-world');

    const sseRes = await client.callTool('sse_echo', {
      text: 'streamed-reply',
      emitListChanged: true,
    });
    expect(extractText(sseRes)).toBe('sse:streamed-reply');
    expect(listChangedCount).toBe(1);

    await expect(client.ping()).resolves.toEqual({});

    const stats = client.transportStats();
    expect(stats.requestsSent).toBeGreaterThanOrEqual(5);
    expect(stats.responsesReceived).toBeGreaterThanOrEqual(5);
    expect(stats.notificationsReceived).toBe(1);
    expect(stats.pendingRequests).toBe(0);

    await client.stopAndWait(500);
    expect(client.isReady()).toBe(false);
    expect(server.deletedSessions).toEqual(['mcp-session-1']);
    expect(server.observedAuthHeaders.every((h) => h === 'Bearer super-secret-bearer-token-12345')).toBe(
      true
    );
    expect(server.observedApiKeys.every((k) => k === 'api-key-value-98765')).toBe(true);
  });

  it('supports legacy SSE endpoint handshake (transport="sse") with asynchronous message frames', async () => {
    const server = await startMockMcpServer();
    const client = new HttpChildClient({
      adapter: 'legacy-sse',
      url: server.sseUrl,
      transport: 'sse',
    });
    clients.push(client);

    await client.start();
    expect(client.isReady()).toBe(true);

    const tools = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(['alpha_tool', 'beta_tool']);

    const result = await client.callTool('echo', { text: 'over-legacy-sse' });
    expect(extractText(result)).toBe('json:over-legacy-sse');
  });

  it('cancels in-flight callTool requests on AbortSignal without breaking the session', async () => {
    const server = await startMockMcpServer();
    const client = new HttpChildClient({
      adapter: 'cancel-test',
      url: server.url,
    });
    clients.push(client);
    await client.start();

    const controller = new AbortController();
    const pendingCall = client.callTool(
      'slow_hang',
      {},
      { signal: controller.signal, timeoutMs: 10_000 }
    );
    setTimeout(() => controller.abort(new Error('user cancelled call')), 30);

    await expect(pendingCall).rejects.toMatchObject({
      name: 'AbortError',
      message: 'user cancelled call',
    });

    expect(client.isReady()).toBe(true);
    const followUp = await client.callTool('json_echo', { text: 'still-alive' });
    expect(extractText(followUp)).toBe('json:still-alive');
  });

  it('enforces bounded response body size and rejects payloads above maxResponseBytes', async () => {
    const server = await startMockMcpServer({ oversizedToolBytes: 8192 });
    const client = new HttpChildClient({
      adapter: 'bounded-body',
      url: server.url,
      maxResponseBytes: 2048,
    });
    clients.push(client);
    await client.start();

    await expect(client.callTool('oversized', {})).rejects.toBeInstanceOf(ChildMcpRequestError);
    await expect(client.callTool('oversized', {})).rejects.toMatchObject({
      diagnostic: { kind: 'json_rpc_message_too_large' },
    });

    expect(() => {
      new HttpChildClient({
        adapter: 'invalid-cap',
        url: server.url,
        maxResponseBytes: MAX_HTTP_MCP_RESPONSE_BYTES + 1,
      });
    }).toThrow(String(MAX_HTTP_MCP_RESPONSE_BYTES));
  });

  it('enforces URL safety (rejects userinfo, fragments, and non-loopback HTTP unless allowInsecureHttp)', async () => {
    let fetchCalls = 0;
    const mockFetch: typeof fetch = async () => {
      fetchCalls += 1;
      return new Response('{}', { status: 200 });
    };

    for (const badUrl of [
      'https://user:secret@example.com/mcp',
      'https://example.com/mcp#fragment',
      'http://198.51.100.42:8080/mcp',
      'ws://127.0.0.1:8080/mcp',
    ]) {
      const badClient = new HttpChildClient({
        adapter: 'bad-url',
        url: badUrl,
        fetchImpl: mockFetch,
      });
      await expect(badClient.start()).rejects.toMatchObject({
        diagnostic: { phase: 'resolve', kind: 'invalid_adapter_arguments' },
      });
    }
    expect(fetchCalls).toBe(0);

    expect(() =>
      validateChildMcpUrl('http://198.51.100.42:8080/mcp', { allowInsecureHttp: true })
    ).not.toThrow();
    expect(() => validateChildMcpUrl('http://[::1]:8787/mcp')).not.toThrow();
    expect(() => validateChildMcpUrl('http://localhost:8787/mcp')).not.toThrow();
  });

  it('redacts Authorization and X-API-Key secrets across diagnostics and ChildMcpRegistry status', async () => {
    const rawBearer = 'secret-bearer-token-value-xyz987';
    const rawApiKey = 'secret-x-api-key-value-abc123';
    const server = await startMockMcpServer({ requireBearer: 'different-expected-secret' });

    const remoteDef = {
      enabled: true,
      transport: 'http' as const,
      url: server.url,
      headers: {
        Authorization: `Bearer ${rawBearer}`,
        'X-API-Key': rawApiKey,
        'X-Client-Env': 'staging',
      },
      command: '',
      args: [],
    } as AdapterDef;

    expect(redactChildHeaders({ Authorization: `Bearer ${rawBearer}`, 'X-API-Key': rawApiKey })).toEqual(
      {
        Authorization: '[REDACTED]',
        'X-API-Key': '[REDACTED]',
      }
    );

    const registry = new ChildMcpRegistry({}, [{ name: 'remote-auth', def: remoteDef }]);
    registries.push(registry);

    await expect(registry.ensure('remote-auth')).rejects.toBeInstanceOf(ChildMcpError);

    const statusJson = JSON.stringify(registry.status());
    const defJson = JSON.stringify(registry.definition('remote-auth'));
    expect(statusJson).not.toContain(rawBearer);
    expect(statusJson).not.toContain(rawApiKey);
    expect(defJson).not.toContain(rawBearer);
    expect(defJson).not.toContain(rawApiKey);
    expect(registry.status()[0]).toMatchObject({
      name: 'remote-auth',
      state: 'blocked',
      failureDisposition: 'configuration',
      launch: {
        transport: 'http',
        headers: {
          Authorization: '[REDACTED]',
          'X-API-Key': '[REDACTED]',
          'X-Client-Env': 'staging',
        },
      },
    });
  });

  it('integrates HttpChildClient with ChildMcpRegistry catalog discovery, session expiry recovery, and stopAllAndWait', async () => {
    const server = await startMockMcpServer();
    let now = Date.parse('2026-12-19T12:00:00.000Z');

    const implicitRemoteDef = {
      enabled: true,
      url: server.url,
      headers: { Authorization: 'Bearer registry-token-4567' },
      command: '',
      args: [],
    } as AdapterDef;

    const registry = new ChildMcpRegistry(
      {},
      [{ name: 'cloud-mcp', def: implicitRemoteDef }],
      {
        retryBaseMs: 100,
        retryMaxMs: 1_000,
        circuitFailureThreshold: 3,
        circuitOpenMs: 5_000,
        now: () => now,
      }
    );
    registries.push(registry);

    const catalog = await registry.catalog('cloud-mcp');
    expect(catalog.map((t) => t.name)).toEqual(['alpha_tool', 'beta_tool']);
    expect(registry.status()[0]?.pid).toBeUndefined();
    expect(registry.status()[0]).toMatchObject({
      name: 'cloud-mcp',
      ready: true,
      state: 'ready',
    });

    const firstClient = await registry.ensure('cloud-mcp');
    const callRes = await firstClient.callTool('sse_echo', { text: 'via-registry' });
    expect(extractText(callRes)).toBe('sse:via-registry');

    // Simulate remote session expiry (HTTP 404 on next call) and verify backoff + clean re-init.
    server.expireActiveSessions();
    await expect(firstClient.callTool('json_echo', { text: 'expired' })).rejects.toBeInstanceOf(
      ChildMcpError
    );
    expect(registry.status()[0]).toMatchObject({
      state: 'backoff',
      ready: false,
      consecutiveFailures: 1,
    });
    await expect(registry.ensure('cloud-mcp')).rejects.toBeInstanceOf(AdapterUnavailableError);

    now += 100;
    server.setDynamicTools(['gamma_tool', 'delta_tool']);
    const refreshedCatalog = await registry.catalog('cloud-mcp');
    expect(refreshedCatalog.map((t) => t.name)).toEqual(['gamma_tool', 'delta_tool']);
    expect(server.sessionsCreated).toHaveLength(2);

    await registry.stopAllAndWait(500);
    expect(server.deletedSessions).toContain('mcp-session-2');
    expect(registry.status()[0]).toMatchObject({ state: 'stopped', ready: false });
  });
});
