import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Server as HttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it } from 'vitest';
import { credentialPrincipalId, withExecutionContext } from '../../src/core/principal.js';
import type { ToolPrincipal } from '../../src/core/types.js';
import { Container } from '../../src/runtime/container.js';
import { defaultConfig } from '../../src/runtime/config.js';
import { createMcpServer } from '../../src/server/mcp-server.js';
import { startHttpTransport } from '../../src/server/transports/http.js';
import { buildRegistry, resolveActiveTools } from '../../src/tools/index.js';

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

// Real SDK transport and actual governed runtime, but a disposable owner-grant
// fixture. This is not a signed Fleet executor or external chat-web acceptance.
describe('UA-019 legacy MCP SDK owner-authorized subset fixture', () => {
  it('returns repeated direct and adaptive results and refuses out-of-grant calls and revoked authority', async () => {
    const fixture = mkdtempSync(join(tmpdir(), 'ff-legacy-full-access-fixture-'));
    roots.push(fixture);
    const root = join(fixture, 'workspace');
    const outside = join(fixture, 'outside');
    mkdirSync(root);
    mkdirSync(outside);
    writeFileSync(join(root, 'README.md'), 'SDK fixture data');
    writeFileSync(join(outside, 'private.txt'), 'outside grant sentinel');
    execFileSync('git', ['init', '-b', 'main'], { cwd: root });

    const config = defaultConfig(root);
    config.policy.defaultMode = 'dev';
    config.capsule.enforcement = 'remote';
    const container = new Container(config);
    const registry = buildRegistry(container);
    registry.setActive(resolveActiveTools(registry, { preset: 'adaptive' }));
    const token = 'ua019-legacy-disposable-fixture';
    let connectedPrincipal: ToolPrincipal | undefined;
    const server = await startHttpTransport(
      principal => {
        const bound = withExecutionContext(principal, root);
        connectedPrincipal = bound;
        return createMcpServer(registry, {
          name: 'ua019-legacy-fixture', version: '1.0.0',
          container, principal: bound,
        });
      },
      {
        host: '127.0.0.1', port: 0, authMode: 'token', token,
        workspaceBinding: { root, currentRoot: () => container.projectRoot() },
      },
    );
    servers.push(server);
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('HTTP fixture did not bind');
    const base = new URL(`http://127.0.0.1:${address.port}/mcp`);
    const unauthorized = await fetch(base, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'file_write', arguments: { path: 'anonymous.txt', content: 'forbidden' } },
      }),
    });
    expect(unauthorized.status).toBe(401);
    await unauthorized.text();
    expect(existsSync(join(root, 'anonymous.txt'))).toBe(false);

    const client = new Client({ name: 'ua019-sdk-fixture', version: '1.0.0' }, { capabilities: {} });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(base, {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }));

    const listed = (await client.listTools()).tools.map(tool => tool.name);
    expect(listed).toEqual(expect.arrayContaining([
      'file_read', 'file_write', 'search_text', 'git_status', 'call_runtime_tool',
    ]));
    expect(listed).not.toContain('artifact_get'); // selected adaptive surface, not unavailable authority
    const call = (name: string, args: Record<string, unknown> = {}) =>
      client.callTool({ name, arguments: args });
    const nested = (name: string, args: Record<string, unknown> = {}) =>
      call('call_runtime_tool', { name, arguments: args });

    const missing = await call('file_read', { path: 'README.md' });
    expect(missing.isError).toBe(true);
    expect(JSON.stringify(missing)).toMatch(/Capsule.*required/);

    expect(connectedPrincipal?.id).toBe(credentialPrincipalId(token));
    const sessionId = connectedPrincipal?.sessionId;
    if (!sessionId) throw new Error('Expected authenticated session context');
    const capsule = container.capsules.create({
      workspaceRoot: root,
      principalId: credentialPrincipalId(token),
      sessionId,
      profile: 'develop',
      grantedScopes: ['group:file', 'group:search', 'group:git', 'group:artifact'],
    });

    // More than the former default sliding window of 60 invocations, through
    // the actual client transport rather than calls directly into the registry.
    const repeated = await Promise.all(Array.from({ length: 65 }, () =>
      call('file_read', { path: 'README.md' })));
    for (const result of repeated) {
      expect(result.isError).not.toBe(true);
      expect(JSON.stringify(result)).toContain('SDK fixture data');
    }
    const nestedRead = await nested('file_read', { path: 'README.md' });
    expect(nestedRead.isError).not.toBe(true);
    expect(JSON.stringify(nestedRead)).toContain('SDK fixture');

    const searchArgs = { query: 'SDK fixture', glob: 'README.md' };
    const expectSearchMatch = (raw: unknown, line: number, text: string) => {
      const result = CallToolResultSchema.parse(raw);
      expect(result.isError).not.toBe(true);
      const first = result.content[0];
      if (first?.type !== 'text') throw new Error('Expected a text search receipt');
      expect(JSON.parse(first.text).data).toEqual({
        count: 1, matches: [{ file: 'README.md', line, text }],
      });
    };
    expectSearchMatch(await call('search_text', searchArgs), 1, 'SDK fixture data');
    const updated = await call('file_write', { path: 'README.md', content: 'Title\nSDK fixture revised' });
    expect(updated.isError).not.toBe(true);
    // The same session and query must receive the new line through the adaptive route.
    expectSearchMatch(await nested('search_text', searchArgs), 2, 'SDK fixture revised');

    const git = await call('git_status');
    expect(git.isError).not.toBe(true);
    expect(git.structuredContent).toMatchObject({ branch: 'main' });

    const directWrite = await call('file_write', { path: 'direct.txt', content: 'direct write' });
    const nestedWrite = await nested('file_write', { path: 'nested.txt', content: 'nested write' });
    expect(directWrite.isError).not.toBe(true);
    expect(nestedWrite.isError).not.toBe(true);
    expect(readFileSync(join(root, 'direct.txt'), 'utf8')).toBe('direct write');
    expect(readFileSync(join(root, 'nested.txt'), 'utf8')).toBe('nested write');

    const artifactText = 'client-visible artifact bytes';
    const artifactId = `art_${createHash('sha256').update(artifactText).digest('hex')}`;
    const stored = await nested('artifact_put', {
      data: Buffer.from(artifactText).toString('base64'), mimeType: 'text/plain',
    });
    expect(stored.isError).not.toBe(true);
    expect(JSON.stringify(stored)).toContain(artifactId);
    const downloaded = await nested('artifact_get', { id: artifactId, includeContent: true });
    expect(downloaded.isError).not.toBe(true);
    expect(downloaded.content).toContainEqual({ type: 'text', text: artifactText });

    for (const denied of [
      await call('file_read', { path: join(outside, 'private.txt') }),
      await nested('file_write', { path: join(outside, 'blocked.txt'), content: 'forbidden' }),
    ]) {
      expect(denied.isError).toBe(true);
      expect(JSON.stringify(denied)).toMatch(/escapes the capsule workspace/);
      expect(JSON.stringify(denied)).not.toContain('outside grant sentinel');
    }
    expect(existsSync(join(outside, 'blocked.txt'))).toBe(false);
    const ungranted = await nested('policy_get');
    expect(ungranted.isError).toBe(true);
    expect(JSON.stringify(ungranted)).toMatch(/Capsule scope does not grant/);
    const hardDeny = await nested('git_push', { remote: 'origin', branch: 'main' });
    expect(hardDeny.isError).toBe(true);
    expect(JSON.stringify(hardDeny)).toMatch(/outside every capsule autonomous boundary/);

    container.capsules.revoke(capsule.id, 'admin:fixture-owner');
    for (const denied of [
      await call('file_read', { path: 'README.md' }),
      await nested('file_write', { path: 'revoked.txt', content: 'forbidden' }),
    ]) {
      expect(denied.isError).toBe(true);
      expect(JSON.stringify(denied)).toMatch(/revoked/);
    }
    expect(existsSync(join(root, 'revoked.txt'))).toBe(false);
  }, 30_000);
});
