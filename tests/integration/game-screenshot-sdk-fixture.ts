import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import type { Server as HttpServer } from 'node:http';
import { createServer, type Server as TcpServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { expect, onTestFinished } from 'vitest';
import { credentialPrincipalId, withExecutionContext } from '../../src/core/principal.js';
import type { ToolPrincipal } from '../../src/core/types.js';
import { Container } from '../../src/runtime/container.js';
import { defaultConfig } from '../../src/runtime/config.js';
import { createMcpServer } from '../../src/server/mcp-server.js';
import { startHttpTransport } from '../../src/server/transports/http.js';
import { buildRegistry } from '../../src/tools/index.js';

interface BridgeRequest {
  id: number;
  op: string;
  params: Record<string, unknown>;
}
type BridgeResponse = { ok: true; data: unknown } | { ok: false; error: string; data?: unknown };

/**
 * Real authenticated Node MCP SDK, ToolRegistry, readonly Observe policy and
 * TCP transport. Only the bridge responder is synthetic.
 * This fixture by itself cannot certify native pixels, display or external chat-web.
 */
export async function withBridge(
  reply: (request: BridgeRequest, root: string) => BridgeResponse,
  grantedScopes: string[] = ['group:game', 'group:artifact'],
) {
  const cleanups: Array<() => Promise<void> | void> = [];
  onTestFinished(async () => {
    const failures: unknown[] = [];
    for (const cleanup of cleanups.reverse()) {
      try { await cleanup(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, 'SDK screenshot fixture cleanup failed');
  });
  const root = mkdtempSync(join(tmpdir(), 'ff-game-screenshot-sdk-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const requests: BridgeRequest[] = [];
  const sockets = new Set<Socket>();
  const bridge: TcpServer = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.setTimeout(3_000, () => socket.destroy());
    socket.setEncoding('utf8');
    let buffer = '';
    socket.on('data', (chunk: string) => {
      if (buffer.length + chunk.length > 4096) { socket.destroy(); return; }
      buffer += chunk;
      const nl = buffer.indexOf('\n');
      if (nl < 0) return;
      socket.removeAllListeners('data');
      let request: BridgeRequest;
      try { request = JSON.parse(buffer.slice(0, nl)) as BridgeRequest; }
      catch { socket.destroy(); return; }
      if (!request || typeof request.id !== 'number' || typeof request.op !== 'string') { socket.destroy(); return; }
      requests.push(request);
      socket.end(JSON.stringify({ id: request.id, ...reply(request, root) }) + '\n');
    });
  });
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    if (bridge.listening) await new Promise<void>((resolve) => bridge.close(() => resolve()));
  });
  await new Promise<void>((resolve, reject) => {
    bridge.once('error', reject);
    bridge.listen(0, '127.0.0.1', resolve);
  });
  const bridgeAddress = bridge.address();
  if (!bridgeAddress || typeof bridgeAddress === 'string') throw new Error('Expected TCP address');

  const config = defaultConfig(root);
  config.policy.defaultMode = 'readonly';
  config.capsule.enforcement = 'remote';
  config.adapters = {
    ...config.adapters,
    godot: { enabled: true, godotPath: 'godot', editorPort: 6550, runtimePort: bridgeAddress.port },
  };
  const container = new Container(config);
  container.policy.setMode('readonly');
  const registry = buildRegistry(container);
  const token = randomUUID(); // Disposable loopback fixture only.
  let principal: ToolPrincipal | undefined;
  const server: HttpServer = await startHttpTransport((auth) => {
    principal = withExecutionContext(auth, root);
    return createMcpServer(registry, { name: 'game-screenshot-sdk-fixture', version: '1', container, principal });
  }, {
    host: '127.0.0.1', port: 0, authMode: 'token', token,
    workspaceBinding: { root, currentRoot: () => container.projectRoot() },
  });
  cleanups.push(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  });
  const httpAddress = server.address();
  if (!httpAddress || typeof httpAddress === 'string') throw new Error('Expected HTTP address');
  const client = new Client({ name: 'game-screenshot-sdk', version: '1' }, { capabilities: {} });
  cleanups.push(() => client.close());
  // Bound initialization (including its notification), listing, and all tool calls as one SDK phase.
  const deadline = AbortSignal.timeout(12_000);
  const options = { timeout: 3_000, signal: deadline };
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${httpAddress.port}/mcp`), {
    fetch: (url, init) => fetch(url, {
      ...init, redirect: 'error', signal: init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline,
    }),
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  }), options);
  const screenshot = (await client.listTools(undefined, options)).tools.find(tool => tool.name === 'game_screenshot');
  expect(screenshot?.annotations?.readOnlyHint).toBe(true);
  expect(principal?.id).toBe(credentialPrincipalId(token));
  const sessionId = principal?.sessionId;
  if (!sessionId) throw new Error('Expected authenticated session context');
  container.capsules.create({
    workspaceRoot: root, principalId: credentialPrincipalId(token), sessionId,
    profile: 'observe', grantedScopes,
  });
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    CallToolResultSchema.parse(await client.callTool({ name, arguments: args }, CallToolResultSchema, options));
  return { call, container, registry, root, requests };
}

/** Verify both tool responses from their public content, without reading the store out of band. */
function checkedFrame(result: CallToolResult, original: Buffer): { id: string; bytes: Buffer } {
  expect(result.isError).not.toBe(true);
  expect(result.content).toHaveLength(2);
  const [text, image] = result.content;
  if (text?.type !== 'text' || image?.type !== 'image' || image.mimeType !== 'image/png') {
    throw new Error('Expected screenshot metadata followed by a single PNG image');
  }
  const receipt = JSON.parse(text.text) as { data: { artifact: { id: string } } };
  const sha256 = createHash('sha256').update(original).digest('hex');
  expect(receipt).toMatchObject({
    data: { artifact: { id: `art_${sha256}`, sha256, mimeType: 'image/png', bytes: original.length } },
  });
  const bytes = Buffer.from(image.data, 'base64');
  expect(bytes.equals(original)).toBe(true);
  return { id: receipt.data.artifact.id, bytes };
}

/** Replay exactly two supplied frames on loopback; this is not on-demand capture from a live game. */
export async function retrieveScreenshotPair(frames: readonly [Buffer, Buffer]): Promise<[Buffer, Buffer]> {
  let next = 0;
  const fixture = await withBridge(request => {
    const frame = frames[next];
    if (!frame || request.op !== 'capture_screenshot' ||
        !request.params || Object.keys(request.params).length !== 0) {
      return { ok: false, error: 'Unexpected fixture capture request' };
    }
    next++;
    return { ok: true, data: { pngBase64: frame.toString('base64') } };
  });
  const before = checkedFrame(await fixture.call('game_screenshot'), frames[0]);
  const after = checkedFrame(await fixture.call('game_screenshot'), frames[1]);
  expect(before.id).not.toBe(after.id);
  const get = async (id: string, original: Buffer) =>
    checkedFrame(await fixture.call('artifact_get', { id, includeContent: true }), original).bytes;
  const retrieved: [Buffer, Buffer] = [await get(before.id, frames[0]), await get(after.id, frames[1])];
  expect(fixture.requests).toEqual(Array.from({ length: 2 }, () => ({
    id: expect.any(Number), op: 'capture_screenshot', params: {},
  })));
  return retrieved;
}
