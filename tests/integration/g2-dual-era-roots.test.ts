import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client as ModernClient, StreamableHTTPClientTransport as ModernTransport } from '@modelcontextprotocol/client';
import { Client as LegacyClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport as LegacyTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { expect, it } from 'vitest';
import { credentialPrincipalId, projectPrincipalId, scopedSessionId, withExecutionContext } from '../../src/core/principal.js';
import type { AuditEnvelopeV2 } from '../../src/evidence/ports.js';
import { defaultConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import { createMcpServer } from '../../src/server/mcp-server.js';
import { createModernMcpServer } from '../../src/server/protocol/modern-adapter.js';
import { startHttpTransport } from '../../src/server/transports/http.js';
import { buildRegistry } from '../../src/tools/index.js';

// One real registry, selector and persisted capsule store, two authenticated
// listeners. Calls are sequenced by active project: not simultaneous slots,
// Fleet grants, an OS boundary or an external agent acceptance test.
it('preserves the other project’s legacy session and modern reads after one Observe grant is revoked', async () => {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'ff-dual-roots-')));
  const servers: Server[] = [];
  const clients: Array<{ close(): Promise<void> }> = [];
  try {
    const alpha = mkdtempSync(join(parent, 'alpha'));
    const bravo = mkdtempSync(join(parent, 'bravo'));
    const config = defaultConfig(alpha);
    config.workspace.allowedDirectories = [alpha, bravo];
    config.policy.defaultMode = 'readonly';
    config.capsule.enforcement = 'remote';
    const container = new Container(config);
    const registry = buildRegistry(container);
    registry.setActive(['file_read']);
    const open = async (root: string, initial: string) => {
      writeFileSync(join(root, 'note.txt'), initial);
      container.workspace.activate(root);
      const credential = randomUUID();
      const identity = { name: 'g2-observe', version: '1', container };
      const server = await startHttpTransport(
        principal => createMcpServer(registry, {
          ...identity, principal: withExecutionContext(principal, container.projectRoot()),
        }),
        {
          host: '127.0.0.1', port: 0, authMode: 'token', token: credential,
          workspaceBinding: { root, currentRoot: () => container.projectRoot() },
          protocolMode: 'dual',
          modernServerFactory: principal => createModernMcpServer(registry, {
            ...identity, principal: withExecutionContext(principal, container.projectRoot()),
            allowedToolNames: new Set(['file_read']),
          }),
        },
      );
      servers.push(server);
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected an HTTP listener.');
      const endpoint = new URL('http://127.0.0.1:' + address.port + '/mcp');
      const options = { requestInit: { headers: { authorization: 'Bearer ' + credential } } };
      const transport = new LegacyTransport(endpoint, options);
      const legacy = new LegacyClient({ name: 'g2-legacy', version: '1' }, { capabilities: {} });
      const modern = new ModernClient({ name: 'g2-modern', version: '1' },
        { versionNegotiation: { mode: { pin: '2026-07-28' } } });
      clients.push(legacy, modern);
      await legacy.connect(transport);
      await modern.connect(new ModernTransport(endpoint, options));
      for (const client of [legacy, modern]) {
        expect((await client.listTools()).tools.map(tool => tool.name)).toContain('file_read');
      }
      const session = transport.sessionId;
      if (!session) throw new Error('Legacy transport did not receive a session.');
      // The same principal can use either protocol. Modern requests are stateless,
      // so the fixture owner binds each Observe grant to a project and principal.
      const capsule = container.capsules.create({
        workspaceRoot: root, principalId: credentialPrincipalId(credential),
        profile: 'observe', grantedScopes: ['tool:file_read'],
      });
      expect(capsule.projectId).toBe(projectPrincipalId(root));
      const read = async () => {
        const call = { name: 'file_read', arguments: { path: 'note.txt' } };
        const legacyResult = CallToolResultSchema.parse(await legacy.callTool(call));
        expect(transport.sessionId === session).toBe(true);
        const modernResult = CallToolResultSchema.parse(await modern.callTool(call));
        return [legacyResult, modernResult];
      };
      const check = async (text: string) => {
        for (const result of await read()) {
          expect(result.isError).not.toBe(true);
          const first = result.content[0];
          if (first?.type !== 'text') throw new Error('Expected a text read receipt.');
          expect(JSON.parse(first.text).data).toEqual({ content: text, size: Buffer.byteLength(text) });
        }
      };
      await check(initial);
      return { capsule, root, session, read, check };
    };

    const a = await open(alpha, 'alpha one');
    const b = await open(bravo, 'bravo one');
    expect(a.capsule.projectId).not.toBe(b.capsule.projectId);
    expect(a.capsule.principalId !== b.capsule.principalId).toBe(true);
    expect(a.session !== b.session).toBe(true);

    container.workspace.setCurrent(a.root);
    container.capsules.revoke(a.capsule.id, 'admin:fixture-owner');
    for (const result of await a.read()) {
      expect(result.isError).toBe(true);
      expect(result.content).toContainEqual({ type: 'text', text: expect.stringContaining('Capsule has been revoked') });
      expect(JSON.stringify(result)).not.toContain('alpha one');
    }

    container.workspace.setCurrent(b.root);
    // A changed fixture prevents a cached initial response from passing.
    writeFileSync(join(b.root, 'note.txt'), 'bravo mới');
    await b.check('bravo mới');
    const persisted = new Container(config).capsules;
    expect(persisted.describe()).toMatchObject({ total: 2, active: 1, revoked: 1 });
    expect(persisted.get(a.capsule.id)).toMatchObject({ revokedBy: 'admin:fixture-owner', usage: { calls: 2, mutations: 0 } });
    expect(persisted.get(b.capsule.id)).toMatchObject({ usage: { calls: 4, mutations: 0 } });
    expect(container.audit.verify().ok).toBe(true);
    const events = container.audit.exportRaw().trim().split('\n').map(line => (JSON.parse(line) as AuditEnvelopeV2).event);
    for (const slot of [a, b]) {
      const { principalId, id, projectId } = slot.capsule;
      const receipts = events.filter(e => e.tool === 'file_read' && e.detail?.requesterId === principalId &&
        e.detail.projectId === projectId && e.detail.capsuleId === id &&
        (e.type === 'tool_result' || e.type === 'policy_deny'));
      expect(receipts.map(e => e.type)).toEqual(slot === a
        ? ['tool_result', 'tool_result', 'policy_deny', 'policy_deny']
        : ['tool_result', 'tool_result', 'tool_result', 'tool_result']);
      const session = scopedSessionId(principalId, slot.session);
      expect(receipts.map(e => e.detail?.sessionId === session)).toEqual([true, false, true, false]);
    }
  } finally {
    await Promise.allSettled(clients.map(client => client.close()));
    await Promise.all(servers.map(server => new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections();
    })));
    rmSync(parent, { recursive: true, force: true });
  }
}, 30_000);
