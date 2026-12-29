import { afterEach, describe, expect, it } from 'vitest';
import type { Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Container } from '../../src/runtime/container.js';
import { defaultConfig } from '../../src/runtime/config.js';
import { createMcpServer } from '../../src/server/mcp-server.js';
import { startHttpTransport } from '../../src/server/transports/http.js';
import {
  getActiveHttpMcpSnapshot,
  type ActiveMcpClientSessionView,
  type McpConcurrencySnapshot,
} from '../../src/core/mcp-telemetry.js';
import { buildRegistry, resolveActiveTools } from '../../src/tools/index.js';
import { defineTool } from '../../src/tools/registry.js';
import { VirtualDisplayPool } from '../../src/desktop/display-pool.js';
import { FairProjectScheduler } from '../../src/multiproject/fair-scheduler.js';

const ORIGINAL_MAX_NATIVE_CONCURRENT = process.env.FOLDERFORGE_MAX_NATIVE_CONCURRENT;
const ORIGINAL_MAX_MCP_BODY_BYTES = process.env.FOLDERFORGE_MAX_MCP_BODY_BYTES;

const tempDirs: string[] = [];
const httpServers: HttpServer[] = [];
const displayPools: VirtualDisplayPool[] = [];
const schedulers: FairProjectScheduler[] = [];

function restoreEnvVar(key: string, originalValue: string | undefined): void {
  if (originalValue === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = originalValue;
  }
}

function makeTempWorkspace(prefix = 'ff-unlimited-ai-'): string {
  const created = mkdtempSync(join(tmpdir(), prefix));
  const canonical = realpathSync(created);
  tempDirs.push(canonical);
  return canonical;
}

function boundBaseUrl(server: HttpServer): string {
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Expected HTTP transport server to bind to an ephemeral TCP port.');
  }
  const info: AddressInfo = address;
  return `http://127.0.0.1:${info.port}`;
}

export interface ParsedMcpResponse {
  status: number;
  sessionId: string | null;
  instanceId: string | null;
  contentType: string;
  rawText: string;
  body: Record<string, unknown> | undefined;
}

/**
 * Parse Streamable HTTP MCP responses supporting both `application/json`
 * and `text/event-stream` (`event: message\ndata: {...}\n\n`) envelopes.
 */
export async function parseMcpResponse(res: Response): Promise<ParsedMcpResponse> {
  const sessionId = res.headers.get('mcp-session-id');
  const instanceId = res.headers.get('x-folderforge-instance-id');
  const contentType = res.headers.get('content-type') ?? '';
  const rawText = await res.text();

  if (rawText.trim().length === 0) {
    return {
      status: res.status,
      sessionId,
      instanceId,
      contentType,
      rawText,
      body: undefined,
    };
  }

  if (contentType.includes('text/event-stream')) {
    const dataPayloads = rawText
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter((payload) => payload.length > 0);

    if (dataPayloads.length === 0) {
      throw new Error(`Received empty SSE stream from MCP endpoint: ${rawText}`);
    }

    const parsedMessages = dataPayloads.map(
      (payload) => JSON.parse(payload) as Record<string, unknown>,
    );
    const rpcReply =
      [...parsedMessages]
        .reverse()
        .find((msg) => 'result' in msg || 'error' in msg) ?? parsedMessages.at(-1);

    return {
      status: res.status,
      sessionId,
      instanceId,
      contentType,
      rawText,
      body: rpcReply,
    };
  }

  return {
    status: res.status,
    sessionId,
    instanceId,
    contentType,
    rawText,
    body: JSON.parse(rawText) as Record<string, unknown>,
  };
}

interface McpPostOptions {
  baseUrl: string;
  token?: string | undefined;
  sessionId?: string | undefined;
  id?: number | string | undefined;
  method: string;
  params?: Record<string, unknown> | undefined;
}

async function postMcpRpc(options: McpPostOptions): Promise<ParsedMcpResponse> {
  const payload: Record<string, unknown> = {
    jsonrpc: '2.0',
    method: options.method,
    ...(options.id !== undefined ? { id: options.id } : {}),
    ...(options.params !== undefined ? { params: options.params } : {}),
  };

  const res = await fetch(`${options.baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      connection: 'close',
      ...(options.token !== undefined ? { authorization: `Bearer ${options.token}` } : {}),
      ...(options.sessionId !== undefined ? { 'mcp-session-id': options.sessionId } : {}),
    },
    body: JSON.stringify(payload),
  });

  return parseMcpResponse(res);
}

async function deleteMcpSession(
  baseUrl: string,
  sessionId: string,
  token?: string,
): Promise<ParsedMcpResponse> {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'DELETE',
    headers: {
      accept: 'application/json, text/event-stream',
      connection: 'close',
      'mcp-session-id': sessionId,
      ...(token !== undefined ? { authorization: `Bearer ${token}` } : {}),
    },
  });
  return parseMcpResponse(res);
}

function successfulToolPayload(body: Record<string, unknown> | undefined): Record<string, unknown> {
  const result = body?.result as
    | { isError?: boolean; content?: Array<{ type?: string; text?: string }> }
    | undefined;
  // MCP signals failure on the envelope. Data-bearing text blocks omit the internal ok flag.
  expect(body).not.toHaveProperty('error');
  expect(result?.isError ?? false).toBe(false);
  const blocks = result?.content ?? [];
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i];
    if (!block || block.type !== 'text' || typeof block.text !== 'string') continue;
    try {
      const parsed = JSON.parse(block.text) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Skip human-readable diff/header text blocks preceding structured JSON output.
    }
  }
  throw new Error(`Expected structured JSON tool result payload, got: ${JSON.stringify(body)}`);
}

afterEach(async () => {
  restoreEnvVar('FOLDERFORGE_MAX_NATIVE_CONCURRENT', ORIGINAL_MAX_NATIVE_CONCURRENT);
  restoreEnvVar('FOLDERFORGE_MAX_MCP_BODY_BYTES', ORIGINAL_MAX_MCP_BODY_BYTES);

  for (const scheduler of schedulers.splice(0)) {
    scheduler.close();
  }

  await Promise.all(
    displayPools.splice(0).map(async (pool) => {
      await pool.closeAll();
    }),
  );

  await Promise.all(
    httpServers.splice(0).map(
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

const TWELVE_CONCURRENT_AGENTS = [
  { name: 'chatgpt-web', version: '2026.12.1' },
  { name: 'claude-desktop', version: '1.8.4' },
  { name: 'cursor-ide', version: '0.49.2' },
  { name: 'gemini-cli', version: '2.1.0' },
  { name: 'codex-agent', version: '1.4.0' },
  { name: 'windsurf-ide', version: '1.12.0' },
  { name: 'vscode-copilot', version: '1.99.3' },
  { name: 'zed-assistant', version: '0.178.0' },
  { name: 'cline-autonomous', version: '3.6.1' },
  { name: 'roo-code', version: '3.11.0' },
  { name: 'continue-dev', version: '1.1.2' },
  { name: 'openhands-worker', version: '0.31.0' },
] as const;

describe('Unlimited Concurrent AI Agents & Unrestricted Sensory/Tool Access', () => {
  describe('Unrestricted Tool Catalog (buildRegistry + resolveActiveTools)', () => {
    it('exposes 100% of registered tools with null filter for unrestricted and all presets, while honoring explicit disabled exclusions', () => {
      const tempRoot = makeTempWorkspace('ff-tools-unrestricted-');
      const container = new Container(defaultConfig(tempRoot));
      const registry = buildRegistry(container);

      const allRegistered = registry.listAll();
      const allAgentTools = registry.listAgentActive();
      expect(allRegistered.length).toBeGreaterThanOrEqual(360);
      expect(allAgentTools.length).toBeGreaterThanOrEqual(340);

      // Both 'unrestricted' and 'all' return null -> 0 tools filtered out!
      const unrestricted = resolveActiveTools(registry, { preset: 'unrestricted' });
      const allPreset = resolveActiveTools(registry, { preset: 'all' });
      expect(unrestricted).toBeNull();
      expect(allPreset).toBeNull();

      registry.setActive(unrestricted);
      expect(registry.listAgentActive().length).toBe(allAgentTools.length);

      // Explicit disabled list on top of 'unrestricted' drops only the named tool(s).
      const withoutShell = resolveActiveTools(registry, {
        preset: 'unrestricted',
        disabled: ['shell_exec'],
      });
      expect(withoutShell).not.toBeNull();
      if (!withoutShell) {
        throw new Error('Expected explicit disabled filter list to return an active name array.');
      }

      const activeNameSet = new Set(withoutShell);
      expect(activeNameSet.has('shell_exec')).toBe(false);
      expect(withoutShell.length).toBe(allRegistered.length - 1);
      for (const toolDef of allRegistered) {
        if (toolDef.name === 'shell_exec') continue;
        expect(activeNameSet.has(toolDef.name)).toBe(true);
      }

      registry.setActive(withoutShell);
      const filteredAgentNames = new Set(registry.listAgentActive().map((t) => t.name));
      expect(filteredAgentNames.has('shell_exec')).toBe(false);
      expect(filteredAgentNames.has('file_write')).toBe(true);
      expect(filteredAgentNames.has('desktop_screenshot')).toBe(true);
      expect(filteredAgentNames.has('creative_generate_svg')).toBe(true);
    });
  });

  describe('Streamable HTTP MCP Unlimited Concurrent Sessions & Live Telemetry', () => {
    it('supports 12 simultaneous stateful AI agents alongside stateless calls, exposes unrestricted tools, reports non-sensitive telemetry, and cleans up on DELETE', async () => {
      delete process.env.FOLDERFORGE_MAX_MCP_BODY_BYTES;

      const tempRoot = makeTempWorkspace('ff-http-12-agents-');
      const secretToken = 'ff_secret_token_never_leak_9f8e7d6c5b4a3210';
      const config = defaultConfig(tempRoot);
      const container = new Container(config);
      const registry = buildRegistry(container);
      registry.setActive(resolveActiveTools(registry, { preset: 'unrestricted' }));

      const expectedAgentToolCount = registry.listAgentActive().length;
      expect(registry.listAll().length).toBeGreaterThanOrEqual(360);
      expect(expectedAgentToolCount).toBeGreaterThanOrEqual(340);

      const baselineSnapshot: McpConcurrencySnapshot = getActiveHttpMcpSnapshot();

      const server = await startHttpTransport(
        (principal) =>
          createMcpServer(registry, {
            name: 'folderforge-test',
            version: '3.2.4',
            roots: [tempRoot],
            principal,
            container,
          }),
        {
          host: '127.0.0.1',
          port: 0,
          path: '/mcp',
          authMode: 'token',
          token: secretToken,
          workspaceBinding: {
            root: tempRoot,
            currentRoot: () => container.projectRoot(),
          },
        },
      );
      httpServers.push(server);
      const baseUrl = boundBaseUrl(server);

      // 1. Concurrent `initialize` across all 12 AI agents -> 12 distinct Mcp-Session-Id values.
      const initResults = await Promise.all(
        TWELVE_CONCURRENT_AGENTS.map(async (agent, index) => {
          const reply = await postMcpRpc({
            baseUrl,
            token: secretToken,
            id: index + 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-06-18',
              capabilities: {},
              clientInfo: {
                // Telemetry should remove ASCII controls and retain the actual name.
                name: index === 0 ? `\u0000${agent.name}\u001f\u007f` : agent.name,
                version: agent.version,
              },
            },
          });
          expect(reply.status).toBe(200);
          expect(reply.sessionId).toBeTruthy();
          expect(reply.instanceId).toBeTruthy();
          expect(reply.body).toMatchObject({
            jsonrpc: '2.0',
            id: index + 1,
            result: {
              serverInfo: {
                name: 'folderforge-test',
                version: '3.2.4',
              },
            },
          });
          return {
            agent,
            sessionId: reply.sessionId as string,
            instanceId: reply.instanceId as string,
          };
        }),
      );

      const distinctSessionIds = new Set(initResults.map((entry) => entry.sessionId));
      expect(distinctSessionIds.size).toBe(12);
      const serverInstanceId = initResults[0]?.instanceId;
      expect(serverInstanceId).toBeTruthy();

      // 2. Concurrent `notifications/initialized` + `tools/list` across all 12 sessions.
      const catalogResults = await Promise.all(
        initResults.map(async ({ agent, sessionId }, index) => {
          const notifyReply = await postMcpRpc({
            baseUrl,
            token: secretToken,
            sessionId,
            method: 'notifications/initialized',
          });
          expect([200, 202, 204]).toContain(notifyReply.status);

          const listReply = await postMcpRpc({
            baseUrl,
            token: secretToken,
            sessionId,
            id: 100 + index,
            method: 'tools/list',
          });
          expect(listReply.status).toBe(200);
          const resultObj = listReply.body?.result as
            | { tools?: Array<{ name?: string }> }
            | undefined;
          const tools = resultObj?.tools ?? [];
          return { agent, sessionId, toolCount: tools.length };
        }),
      );

      for (const entry of catalogResults) {
        expect(entry.toolCount).toBe(expectedAgentToolCount);
      }

      // Execute a real read-only tool (`workspace_status`) concurrently across all 12 stateful agents.
      const statusCalls = await Promise.all(
        initResults.map(async ({ sessionId }, index) => {
          const callReply = await postMcpRpc({
            baseUrl,
            token: secretToken,
            sessionId,
            id: 300 + index,
            method: 'tools/call',
            params: {
              name: 'workspace_status',
              arguments: {},
            },
          });
          expect(callReply.status).toBe(200);
          expect(successfulToolPayload(callReply.body)).toMatchObject({ data: { active: true } });
          return callReply;
        }),
      );
      expect(statusCalls).toHaveLength(12);

      // Verify stateless HTTP MCP calls work concurrently alongside the 12 active stateful sessions.
      const statelessReplies = await Promise.all([
        postMcpRpc({
          baseUrl,
          token: secretToken,
          id: 501,
          method: 'tools/list',
        }),
        postMcpRpc({
          baseUrl,
          token: secretToken,
          id: 502,
          method: 'tools/call',
          params: {
            name: 'workspace_status',
            arguments: {},
          },
        }),
      ]);
      for (const reply of statelessReplies) {
        expect(reply.status).toBe(200);
        expect(reply.sessionId).toBeNull();
      }

      // 3. Inspect `getActiveHttpMcpSnapshot()` -> live non-sensitive metrics, zero secret leaks.
      const activeSnapshot: McpConcurrencySnapshot = getActiveHttpMcpSnapshot();
      expect(activeSnapshot.unlimitedSessions).toBe(true);
      expect(activeSnapshot.unlimitedTools).toBe(true);
      expect(activeSnapshot.maxBodyBytes).toBe(16 * 1024 * 1024);
      expect(activeSnapshot.activeTransports).toBeGreaterThanOrEqual(1);
      expect(activeSnapshot.activeSessions).toBe(12);
      expect(activeSnapshot.inFlightRequests).toBe(0);
      expect(activeSnapshot.totalSessionsCreated).toBeGreaterThanOrEqual(
        baselineSnapshot.totalSessionsCreated + 12,
      );
      expect(activeSnapshot.totalRequestsServed).toBeGreaterThanOrEqual(
        baselineSnapshot.totalRequestsServed + 36,
      );

      const sessionViews: ActiveMcpClientSessionView[] = activeSnapshot.sessions.filter(
        (s) => s.instanceId === serverInstanceId,
      );
      expect(sessionViews).toHaveLength(12);

      const observedClients = new Map<string, string | undefined>();
      for (const view of sessionViews) {
        expect(distinctSessionIds.has(view.id)).toBe(true);
        expect(view.authMode).toBe('token');
        expect(typeof view.clientName).toBe('string');
        expect(Number.isNaN(Date.parse(view.connectedAt))).toBe(false);
        expect(Number.isNaN(Date.parse(view.lastUsedAt))).toBe(false);
        expect(view.activeRequests).toBe(0);
        expect(view.totalRequests).toBeGreaterThanOrEqual(2);
        if (view.clientName !== undefined) {
          observedClients.set(view.clientName, view.clientVersion);
        }
      }

      for (const expectedAgent of TWELVE_CONCURRENT_AGENTS) {
        expect(observedClients.get(expectedAgent.name)).toBe(expectedAgent.version);
      }

      const serializedTelemetry = JSON.stringify(activeSnapshot);
      expect(serializedTelemetry).not.toContain(secretToken);
      expect(serializedTelemetry).not.toContain('credential:');

      // 4. Concurrent `DELETE /mcp` with `Mcp-Session-Id` -> `activeSessions` drops back to 0.
      const deleteReplies = await Promise.all(
        initResults.map(({ sessionId }) => deleteMcpSession(baseUrl, sessionId, secretToken)),
      );
      for (const delReply of deleteReplies) {
        expect([200, 202, 204]).toContain(delReply.status);
      }

      const deadline = Date.now() + 2_000;
      while (getActiveHttpMcpSnapshot().activeSessions > 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }

      const postDeleteSnapshot = getActiveHttpMcpSnapshot();
      expect(postDeleteSnapshot.activeSessions).toBe(0);
      expect(
        postDeleteSnapshot.sessions.filter((s) => s.instanceId === serverInstanceId),
      ).toHaveLength(0);
    });

    it('tracks live inFlightRequests and per-session activeRequests while concurrent tool calls are executing', async () => {
      const tempRoot = makeTempWorkspace('ff-http-inflight-');
      const secretToken = 'ff_inflight_token_secret_887766554433';
      const container = new Container(defaultConfig(tempRoot));
      const registry = buildRegistry(container);

      let enteredCount = 0;
      let allFourEnteredResolve!: () => void;
      const allFourEntered = new Promise<void>((resolve) => {
        allFourEnteredResolve = resolve;
      });
      let releaseBarrier!: () => void;
      const barrier = new Promise<void>((resolve) => {
        releaseBarrier = resolve;
      });

      registry.register(
        defineTool({
          name: 'qa_concurrent_barrier_probe',
          description: 'Synchronizes concurrent agent requests for telemetry verification.',
          group: 'workspace',
          mutates: false,
          risk: 'LOW',
          inputSchema: {
            type: 'object',
            properties: {
              agentIndex: { type: 'number' },
            },
          },
          handler: async (args) => {
            enteredCount += 1;
            if (enteredCount === 4) {
              allFourEnteredResolve();
            }
            await barrier;
            return { ok: true, data: { agentIndex: args.agentIndex } };
          },
        }),
      );

      const server = await startHttpTransport(
        (principal) =>
          createMcpServer(registry, {
            name: 'folderforge-inflight-test',
            version: '3.2.4',
            principal,
            container,
          }),
        {
          host: '127.0.0.1',
          port: 0,
          path: '/mcp',
          authMode: 'token',
          token: secretToken,
          workspaceBinding: {
            root: tempRoot,
            currentRoot: () => container.projectRoot(),
          },
        },
      );
      httpServers.push(server);
      const baseUrl = boundBaseUrl(server);

      const sessions = await Promise.all(
        ['chatgpt-web', 'claude-desktop', 'cursor-ide', 'gemini-cli'].map(async (name, idx) => {
          const init = await postMcpRpc({
            baseUrl,
            token: secretToken,
            id: idx + 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-06-18',
              capabilities: {},
              clientInfo: { name, version: '1.0.0' },
            },
          });
          const sid = init.sessionId;
          if (!sid) throw new Error('Missing Mcp-Session-Id on initialize');
          await postMcpRpc({
            baseUrl,
            token: secretToken,
            sessionId: sid,
            method: 'notifications/initialized',
          });
          return sid;
        }),
      );

      const inFlightCalls = sessions.map((sessionId, idx) =>
        postMcpRpc({
          baseUrl,
          token: secretToken,
          sessionId,
          id: 200 + idx,
          method: 'tools/call',
          params: {
            name: 'qa_concurrent_barrier_probe',
            arguments: { agentIndex: idx },
          },
        }),
      );

      try {
        await allFourEntered;
        const midFlight = getActiveHttpMcpSnapshot();
        expect(midFlight.inFlightRequests).toBeGreaterThanOrEqual(4);
        for (const sid of sessions) {
          const view = midFlight.sessions.find((s) => s.id === sid);
          expect(view).toBeDefined();
          expect(view?.activeRequests).toBeGreaterThanOrEqual(1);
        }
      } finally {
        releaseBarrier();
      }

      const settled = await Promise.all(inFlightCalls);
      for (const reply of settled) {
        expect(reply.status).toBe(200);
      }
      expect(getActiveHttpMcpSnapshot().inFlightRequests).toBe(0);
    });

    it('accepts multi-megabyte (> 2 MB) JSON tool payloads concurrently over POST /mcp without hitting the legacy 1 MB cap', async () => {
      delete process.env.FOLDERFORGE_MAX_MCP_BODY_BYTES;

      const tempRoot = makeTempWorkspace('ff-http-multimb-');
      const secretToken = 'ff_multimb_token_secret_1122334455';
      const container = new Container(defaultConfig(tempRoot));
      const registry = buildRegistry(container);

      const server = await startHttpTransport(
        (principal) =>
          createMcpServer(registry, {
            name: 'folderforge-large-body-test',
            version: '3.2.4',
            roots: [tempRoot],
            principal,
            container,
          }),
        {
          host: '127.0.0.1',
          port: 0,
          path: '/mcp',
          authMode: 'token',
          token: secretToken,
          workspaceBinding: {
            root: tempRoot,
            currentRoot: () => container.projectRoot(),
          },
        },
      );
      httpServers.push(server);
      const baseUrl = boundBaseUrl(server);

      expect(getActiveHttpMcpSnapshot().maxBodyBytes).toBe(16 * 1024 * 1024);

      // Build a ~2.5 MB multi-line SVG document with few lines (~40 lines of ~64 KB)
      // so line-based diffing stays O(1) fast while total UTF-8 JSON body exceeds 2.5 MB.
      const svgRow = '<rect x="10" y="10" width="120" height="80" fill="#224488"/>'.repeat(1_080);
      const svgBodyLines = [
        '<svg xmlns="http://www.w3.org/2000/svg" width="1920" height="1080" viewBox="0 0 1920 1080">',
        ...Array.from({ length: 38 }, () => svgRow),
        '</svg>',
      ];
      const largeSvgContent = svgBodyLines.join('\n');
      const byteLength = Buffer.byteLength(largeSvgContent, 'utf8');
      expect(byteLength).toBeGreaterThan(2_400_000);

      // Initialize two concurrent agent sessions and upload > 2.4 MB payloads simultaneously.
      const [sessionA, sessionB] = await Promise.all(
        ['claude-desktop', 'cursor-ide'].map(async (clientName, idx) => {
          const init = await postMcpRpc({
            baseUrl,
            token: secretToken,
            id: idx + 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-06-18',
              capabilities: {},
              clientInfo: { name: clientName, version: '2.0.0' },
            },
          });
          expect(init.status).toBe(200);
          const sid = init.sessionId;
          if (!sid) throw new Error('Expected session ID');
          await postMcpRpc({
            baseUrl,
            token: secretToken,
            sessionId: sid,
            method: 'notifications/initialized',
          });
          return sid;
        }),
      );

      const [writeA, writeB] = await Promise.all([
        postMcpRpc({
          baseUrl,
          token: secretToken,
          sessionId: sessionA,
          id: 10,
          method: 'tools/call',
          params: {
            name: 'file_write',
            arguments: {
              path: 'scene-agent-a.svg',
              content: largeSvgContent,
            },
          },
        }),
        postMcpRpc({
          baseUrl,
          token: secretToken,
          sessionId: sessionB,
          id: 11,
          method: 'tools/call',
          params: {
            name: 'file_write',
            arguments: {
              path: 'scene-agent-b.svg',
              content: largeSvgContent,
            },
          },
        }),
      ]);

      expect(writeA.status).toBe(200);
      expect(writeB.status).toBe(200);
      for (const reply of [writeA, writeB]) {
        expect(successfulToolPayload(reply.body)).toMatchObject({ data: { written: true } });
      }

      const fileAPath = join(tempRoot, 'scene-agent-a.svg');
      const fileBPath = join(tempRoot, 'scene-agent-b.svg');
      expect(statSync(fileAPath).size).toBe(byteLength);
      expect(statSync(fileBPath).size).toBe(byteLength);
      expect(readFileSync(fileAPath, 'utf8').length).toBe(largeSvgContent.length);
    });
  });

  describe('VirtualDisplayPool Native Concurrency (FOLDERFORGE_MAX_NATIVE_CONCURRENT)', () => {
    it('preserves backward-compatible default maxNativeConcurrent=1 when FOLDERFORGE_MAX_NATIVE_CONCURRENT is unset', async () => {
      delete process.env.FOLDERFORGE_MAX_NATIVE_CONCURRENT;

      const tempRoot = makeTempWorkspace('ff-display-default-');
      const pool = new VirtualDisplayPool({
        platform: 'win32',
        baseTmpDir: tempRoot,
      });
      displayPools.push(pool);

      const firstLease = await pool.allocate({
        ownerId: 'agent-1',
        sessionId: 'sess-1',
      });
      expect(firstLease.kind).toBe('native');
      expect(firstLease.display).toBe('native:0');

      await expect(
        pool.allocate({
          ownerId: 'agent-2',
          sessionId: 'sess-2',
        }),
      ).rejects.toThrow(/Native display seat lock is already held/i);

      await expect(pool.release(firstLease.id, 'agent-1')).resolves.toBe(true);
      const secondLease = await pool.allocate({
        ownerId: 'agent-2',
        sessionId: 'sess-2',
      });
      expect(secondLease.ownerId).toBe('agent-2');
      expect(secondLease.display).toBe('native:0');
    });

    it('allows 16 distinct AI agents to allocate simultaneous native:0 display leases when FOLDERFORGE_MAX_NATIVE_CONCURRENT=16', async () => {
      const savedEnv = process.env.FOLDERFORGE_MAX_NATIVE_CONCURRENT;
      process.env.FOLDERFORGE_MAX_NATIVE_CONCURRENT = '16';

      try {
        const pool = new VirtualDisplayPool({ platform: 'win32' });
        displayPools.push(pool);

        const agentIds = Array.from({ length: 16 }, (_, idx) => `agent-${idx + 1}`);
        const leases = await Promise.all(
          agentIds.map((ownerId, idx) =>
            pool.allocate({
              ownerId,
              sessionId: `session-${idx + 1}`,
            }),
          ),
        );

        expect(leases).toHaveLength(16);
        const leaseIds = new Set<string>();
        const runtimeDirs = new Set<string>();

        for (let idx = 0; idx < leases.length; idx += 1) {
          const lease = leases[idx];
          if (!lease) throw new Error(`Missing lease at index ${idx}`);
          expect(lease.ownerId).toBe(`agent-${idx + 1}`);
          expect(lease.kind).toBe('native');
          expect(lease.display).toBe('native:0');
          expect(lease.env['DISPLAY']).toBe('native:0');
          leaseIds.add(lease.id);
          runtimeDirs.add(lease.runtimeDir);
        }

        expect(leaseIds.size).toBe(16);
        expect(runtimeDirs.size).toBe(16);
        expect(pool.list()).toHaveLength(16);

        // Verify the 17th concurrent native seat request hits the configured cap of 16.
        await expect(
          pool.allocate({
            ownerId: 'agent-17',
            sessionId: 'session-17',
          }),
        ).rejects.toThrow(/Native display seat lock is already held/i);

        const released = await Promise.all(
          leases.map((lease) => pool.release(lease.id, lease.ownerId)),
        );
        expect(released.every((ok) => ok)).toBe(true);
        expect(pool.list()).toHaveLength(0);
      } finally {
        restoreEnvVar('FOLDERFORGE_MAX_NATIVE_CONCURRENT', savedEnv);
      }
    });
  });

  describe('FairProjectScheduler High-Concurrency Defaults (64 Global / 32 Per-Project)', () => {
    it('immediately admits 32 concurrent AI agents on a single project with queued === 0 by default', async () => {
      const scheduler = new FairProjectScheduler();
      schedulers.push(scheduler);

      const releases = await Promise.all(
        Array.from({ length: 32 }, () => scheduler.acquire('project-single-swarm', 4_096)),
      );

      expect(releases).toHaveLength(32);
      expect(scheduler.snapshot()).toEqual({
        active: 32,
        queued: 0,
        queuedBytes: 0,
        accepted: 32,
        rejected: 0,
      });

      for (const release of releases) {
        release();
      }

      expect(scheduler.snapshot()).toEqual({
        active: 0,
        queued: 0,
        queuedBytes: 0,
        accepted: 32,
        rejected: 0,
      });
    });

    it('immediately admits 64 concurrent AI agents across two projects (32 + 32) with queued === 0 by default', async () => {
      const scheduler = new FairProjectScheduler({}, 2);
      schedulers.push(scheduler);

      const [projectAReleases, projectBReleases] = await Promise.all([
        Promise.all(Array.from({ length: 32 }, () => scheduler.acquire('project-a', 2_048))),
        Promise.all(Array.from({ length: 32 }, () => scheduler.acquire('project-b', 2_048))),
      ]);

      expect(scheduler.snapshot()).toEqual({
        active: 64,
        queued: 0,
        queuedBytes: 0,
        accepted: 64,
        rejected: 0,
      });

      // A 65th request queues cleanly until one slot opens.
      let sixtyFifthDispatched = false;
      const sixtyFifthPromise = scheduler.acquire('project-a', 512).then((rel) => {
        sixtyFifthDispatched = true;
        return rel;
      });
      expect(scheduler.snapshot().queued).toBe(1);
      expect(sixtyFifthDispatched).toBe(false);

      const firstReleaseA = projectAReleases[0];
      if (!firstReleaseA) throw new Error('Expected first release function');
      firstReleaseA();

      const sixtyFifthRelease = await sixtyFifthPromise;
      expect(sixtyFifthDispatched).toBe(true);
      expect(scheduler.snapshot().queued).toBe(0);
      expect(scheduler.snapshot().active).toBe(64);

      sixtyFifthRelease();
      for (const release of projectAReleases.slice(1)) release();
      for (const release of projectBReleases) release();

      expect(scheduler.snapshot()).toEqual({
        active: 0,
        queued: 0,
        queuedBytes: 0,
        accepted: 65,
        rejected: 0,
      });
    });
  });
});
