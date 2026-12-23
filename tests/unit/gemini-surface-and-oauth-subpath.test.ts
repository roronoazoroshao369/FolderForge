import { createServer as createNetServer } from 'node:net';
import type { Server as HttpServer } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createBuiltinOAuthGateway, deriveWebMcpCredentials } from '../../src/server/auth/builtin-oauth.js';
import { createMcpServer, GEMINI_MAX_ADVERTISED_TOOLS } from '../../src/server/mcp-server.js';
import { createModernMcpServer } from '../../src/server/protocol/modern-adapter.js';
import { startHttpTransport } from '../../src/server/transports/http.js';
import { buildGatewayTools } from '../../src/tools/adaptive-surface.js';
import { defineTool, ToolRegistry } from '../../src/tools/registry.js';
import type { FolderForgeConfig, ToolPrincipal } from '../../src/core/types.js';
import { AuditLog } from '../../src/audit/audit-log.js';
import { PolicyEngine } from '../../src/policy/policy-engine.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const servers: HttpServer[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections?.();
        }),
    ),
  );
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function freePort(): Promise<number> {
  const srv = createNetServer();
  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', resolve);
  });
  const addr = srv.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind ephemeral port');
  await new Promise<void>((resolve, reject) => srv.close((err) => (err ? reject(err) : resolve())));
  return addr.port;
}

function parseRpcPayload(text: string, contentType: string): Record<string, unknown> {
  if (contentType.includes('text/event-stream')) {
    const lines = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    return JSON.parse(lines.at(-1)!) as Record<string, unknown>;
  }
  return JSON.parse(text) as Record<string, unknown>;
}

describe('Wave 6: /mcp/gemini <=85 Tool Surface, Subpath OAuth Discovery & offline_access', () => {
  it('supports /mcp/gemini secret paths, subpath .well-known resource metadata, and offline_access scope', async () => {
    const gateway = createBuiltinOAuthGateway({
      primaryCredential: 'wave6-gemini-oauth-secret-key',
      serverName: 'FolderForge Wave 6',
      mcpPath: '/mcp',
    });
    const secretSeg = gateway.credentials.secretPathSegment;

    expect(gateway.matchesSecretPath(`/mcp/${secretSeg}`)).toBe(true);
    expect(gateway.isGeminiSecretPath(`/mcp/${secretSeg}`)).toBe(false);
    expect(gateway.matchesSecretPath(`/mcp/gemini/${secretSeg}`)).toBe(true);
    expect(gateway.isGeminiSecretPath(`/mcp/gemini/${secretSeg}`)).toBe(true);
    expect(gateway.isGeminiSecretPath(`/mcp/gemini?access_key=${secretSeg}`)).toBe(true);
    expect(gateway.matchesSecretPath('/mcp/gemini/k_invalid')).toBe(false);

    const port = await freePort();
    const { createServer } = await import('node:http');
    const httpSrv = createServer((req, res) => {
      void gateway.handleHttpRequest(req, res).then((handled) => {
        if (!handled) {
          res.writeHead(404);
          res.end('not found');
        }
      });
    });
    servers.push(httpSrv);
    await new Promise<void>((resolve) => httpSrv.listen(port, '127.0.0.1', () => resolve()));
    const base = `http://127.0.0.1:${port}`;

    const geminiMetaRes = await fetch(`${base}/.well-known/oauth-protected-resource/mcp/gemini`, {
      headers: { 'x-forwarded-host': 'mcp.myforge.dev', 'x-forwarded-proto': 'https' },
    });
    expect(geminiMetaRes.status).toBe(200);
    const geminiMeta = (await geminiMetaRes.json()) as {
      resource: string;
      scopes_supported: string[];
    };
    expect(geminiMeta.resource).toBe('https://mcp.myforge.dev/mcp/gemini');
    expect(geminiMeta.scopes_supported).toContain('offline_access');
    expect(geminiMeta.scopes_supported).toContain('folderforge.mcp.read');
  });

  it('caps /mcp/gemini tools/list at <=85 tools while preserving full 150-tool runtime access via call_runtime_tool', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ff-gemini-surface-'));
    tempDirs.push(root);
    const config: FolderForgeConfig = {
      server: {
        name: 'folderforge-test',
        transport: 'http',
        http: { host: '127.0.0.1', port: 0, token: 'test-token-wave6' },
        dashboard: { enabled: false, host: '127.0.0.1', port: 0 },
      },
      workspace: { defaultProject: root, allowedDirectories: [root] },
      policy: { mode: 'danger' },
      terminal: { defaultTimeoutMs: 5000, maxOutputBytes: 65536 },
      audit: { durability: 'best-effort', requireForHighRisk: false, requireForAuthenticatedHttp: false },
      capsule: { enforcement: 'optional', defaultTtlMs: 60000, maxTtlMs: 300000 },
    };
    const policy = new PolicyEngine(config);
    const audit = new AuditLog(root, config.audit);
    const registry = new ToolRegistry({
      config,
      audit,
      policy,
      projectRoot: () => root,
    });

    // Register 145 synthetic tools + mcp_tool_search + gateway pair (= 148 total > 100 cap)
    const syntheticTools = Array.from({ length: 145 }, (_, idx) =>
      defineTool({
        name: `synthetic_tool_${String(idx + 1).padStart(3, '0')}`,
        description: `Synthetic tool number ${idx + 1}`,
        group: 'custom',
        mutates: false,
        risk: 'LOW',
        inputSchema: { type: 'object', properties: { echo: { type: 'string' } } },
        handler: async (args) => ({ ok: true, data: { toolIndex: idx + 1, echo: args.echo ?? 'pong' } }),
      }),
    );
    registry.registerAll([
      defineTool({
        name: 'mcp_tool_search',
        description: 'Search tools',
        group: 'workspace',
        mutates: false,
        risk: 'LOW',
        inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
        handler: async () => ({ ok: true, data: { matches: ['synthetic_tool_140'] } }),
      }),
      ...syntheticTools,
    ]);
    registry.registerAll(buildGatewayTools(registry));

    const port = await freePort();
    const token = 'test-token-wave6';
    const derived = deriveWebMcpCredentials(token);
    const httpSrv = await startHttpTransport(
      (principal: ToolPrincipal, _guard, options) =>
        createMcpServer(registry, {
          name: 'folderforge-test',
          version: '3.2.4',
          principal,
          ...(options?.surfaceProfile ? { surfaceProfile: options.surfaceProfile } : {}),
        }),
      {
        host: '127.0.0.1',
        port,
        protocolMode: 'dual',
        modernServerFactory: (principal, _guard, options) =>
          createModernMcpServer(registry, {
            name: 'folderforge-test',
            version: '3.2.4',
            principal,
            ...(options?.surfaceProfile ? { surfaceProfile: options.surfaceProfile } : {}),
          }),
        authMode: 'token',
        token,
      },
    );
    servers.push(httpSrv);
    const base = `http://127.0.0.1:${port}`;

    // 1. Standard /mcp exposes ALL 148 tools (unrestricted)
    const fullListRes = await fetch(`${base}/mcp/${derived.secretPathSegment}`, {
      method: 'POST',
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(fullListRes.status).toBe(200);
    const fullPayload = parseRpcPayload(
      await fullListRes.text(),
      fullListRes.headers.get('content-type') ?? '',
    );
    const fullTools = ((fullPayload.result as { tools: Array<{ name: string }> }).tools);
    expect(fullTools.length).toBe(148);

    // 2. /mcp/gemini/<secret> caps tools/list strictly at GEMINI_MAX_ADVERTISED_TOOLS (85 <= 100)
    const geminiListRes = await fetch(`${base}/mcp/gemini/${derived.secretPathSegment}`, {
      method: 'POST',
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    expect(geminiListRes.status).toBe(200);
    const geminiPayload = parseRpcPayload(
      await geminiListRes.text(),
      geminiListRes.headers.get('content-type') ?? '',
    );
    const geminiTools = ((geminiPayload.result as { tools: Array<{ name: string }> }).tools);
    expect(geminiTools.length).toBe(GEMINI_MAX_ADVERTISED_TOOLS);
    expect(geminiTools.length).toBeLessThanOrEqual(100);
    const geminiNames = new Set(geminiTools.map((t) => t.name));
    expect(geminiNames.has('mcp_tool_search')).toBe(true);
    expect(geminiNames.has('call_runtime_tool')).toBe(true);
    expect(geminiNames.has('tool_manifest')).toBe(true);

    // 3. Tool #140 (not in the first 85 advertised tools) remains 100% callable via call_runtime_tool on /mcp/gemini!
    expect(geminiNames.has('synthetic_tool_140')).toBe(false);
    const gatewayCallRes = await fetch(`${base}/mcp/gemini/${derived.secretPathSegment}`, {
      method: 'POST',
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'call_runtime_tool',
          arguments: { name: 'synthetic_tool_140', arguments: { echo: 'from-gemini-web' } },
        },
      }),
    });
    expect(gatewayCallRes.status).toBe(200);
    const callPayload = parseRpcPayload(
      await gatewayCallRes.text(),
      gatewayCallRes.headers.get('content-type') ?? '',
    );
    const callResultText = JSON.stringify(callPayload.result);
    expect(callResultText).toContain('from-gemini-web');
    expect(callResultText).toContain('140');

    // 4. Modern-era MCP (2026-07-28) on /mcp/gemini/<secret> also caps tools/list at <= 85
    const modernGeminiRes = await fetch(`${base}/mcp/gemini/${derived.secretPathSegment}`, {
      method: 'POST',
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'tools/list',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/list',
        params: {
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientInfo': { name: 'gemini-modern', version: '1.0' },
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
    });
    expect(modernGeminiRes.status).toBe(200);
    const modernPayload = parseRpcPayload(
      await modernGeminiRes.text(),
      modernGeminiRes.headers.get('content-type') ?? '',
    );
    const modernTools = ((modernPayload.result as { tools: Array<{ name: string }> }).tools);
    expect(modernTools.length).toBeLessThanOrEqual(GEMINI_MAX_ADVERTISED_TOOLS);
    expect(modernTools.length).toBeGreaterThan(0);
  });
});
