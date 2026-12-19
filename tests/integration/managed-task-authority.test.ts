import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema, CreateTaskResultSchema, TaskStatusNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { agentPrincipalFromCredential, withExecutionContext } from '../../src/core/principal.js';
import { workspaceFingerprint } from '../../src/operator/trusted-host-scope.js';
import { defaultConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import { createMcpServer } from '../../src/server/mcp-server.js';
import type { ManagedAuthorityGuard } from '../../src/server/managed-authority.js';
import { buildRegistry } from '../../src/tools/index.js';
import { defineTool } from '../../src/tools/registry.js';
import { supportsWorkspaceRootHandlePlatform } from '../../src/workspace/workspace-root-handle.js';

const roots: string[] = [];
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ff-managed-task-sdk-')));
  roots.push(root);
  writeFileSync(join(root, 'hello.txt'), 'managed task fixture result');
  const config = defaultConfig(root);
  config.policy.defaultMode = 'dev';
  const container = new Container(config);
  const registry = buildRegistry(container);
  const principal = withExecutionContext(agentPrincipalFromCredential('disposable-task-fixture'), root, 'fixture-session');

  // Test-only broker stand-in; the real SDK/server/registry/task store below
  // exercise the dispatch boundary, not an owner-host or IPC attestation.
  const authority = (grantRevision: number, live = () => true): ManagedAuthorityGuard => async () => {
    if (!live()) throw new Error('WORKSPACE_BINDING_STALE');
    return {
      authority: 'managed-launch', workspaceId: 'fleet-fixture', canonicalRoot: root,
      workspaceFingerprint: workspaceFingerprint(root), grantId: `fixture-grant-${grantRevision}`, grantRevision,
      principalId: principal.id, sessionId: principal.sessionId ?? null,
      capsuleId: 'fleet:fixture:lease', operationId: randomUUID(), executionMode: 'trusted-host', effectiveLimits: {},
      leaseId: 'fixture-lease', executorSessionId: 'fixture-process-session', executorPid: process.pid,
      authMode: 'token', toolsPreset: 'full', policyMode: 'dev',
    };
  };

  async function connect(managedAuthority?: ManagedAuthorityGuard) {
    const server = createMcpServer(registry, {
      name: 'folderforge-managed-task-fixture', version: '0.0.0-test', roots: [root], principal, container,
      ...(managedAuthority ? { managedAuthority } : {}),
    });
    const client = new Client(
      { name: 'managed-task-sdk-fixture', version: '1.0.0' },
      { capabilities: { tasks: { list: {}, cancel: {} } } },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    closers.push(async () => { await client.close().catch(() => undefined); await server.close().catch(() => undefined); });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return client;
  }
  return { root, registry, authority, connect };
}

async function create(client: Client, tool = 'file_read', args: Record<string, unknown> = { path: 'hello.txt' }) {
  const created = await client.request({ method: 'tools/call', params: { name: tool, arguments: args, task: { ttl: 60_000 } } }, CreateTaskResultSchema);
  return created.task.taskId;
}

async function waitCompleted(client: Client, taskId: string) {
  await vi.waitFor(async () => {
    expect((await client.experimental.tasks.getTask(taskId)).status).toBe('completed');
  }, { timeout: 3000 });
}

describe('actual MCP SDK task authority dispatch', () => {
  it.runIf(supportsWorkspaceRootHandlePlatform())('does not bypass the managed descriptor-backed direct-leaf policy through task augmentation', async () => {
    const fixture = setup();
    symlinkSync('hello.txt', join(fixture.root, 'inside-link.txt'));
    const legacy = await fixture.connect();
    const legacyId = await create(legacy, 'file_read', { path: 'inside-link.txt' });
    await waitCompleted(legacy, legacyId);
    expect(JSON.stringify(await legacy.experimental.tasks.getTaskResult(legacyId, CallToolResultSchema)))
      .toContain('managed task fixture result');

    const managed = await fixture.connect(fixture.authority(1));
    const taskId = await create(managed, 'file_read', { path: 'inside-link.txt' });
    await vi.waitFor(async () => {
      expect((await managed.experimental.tasks.getTask(taskId)).status).toBe('failed');
    }, { timeout: 3000 });
    const result = await managed.experimental.tasks.getTaskResult(taskId, CallToolResultSchema);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain('WORKSPACE_ROOT_UNSAFE_LEAF');
    expect(JSON.stringify(result)).not.toContain('managed task fixture result');
  });

  it('keeps status, results, list, cancellation and task resources within the exact creating grant', async () => {
    const fixture = setup();
    const legacy = await fixture.connect();
    const legacyId = await create(legacy);
    await waitCompleted(legacy, legacyId);

    const managed = await fixture.connect(fixture.authority(1));
    const taskId = await create(managed);
    await waitCompleted(managed, taskId);
    const result = await managed.experimental.tasks.getTaskResult(taskId, CallToolResultSchema);
    expect(JSON.stringify(result)).toContain('managed task fixture result');
    expect((await managed.experimental.tasks.listTasks()).tasks.map(t => t.taskId)).toEqual([taskId]);
    expect((await managed.readResource({ uri: 'folderforge://tasks' })).contents[0]?.text).toContain(taskId);
    expect((await managed.readResource({ uri: 'folderforge://tasks' })).contents[0]?.text).not.toContain(legacyId);
    await expect(managed.experimental.tasks.getTask(legacyId)).rejects.toThrow(/not owned/i);
    await expect(legacy.experimental.tasks.getTaskResult(taskId, CallToolResultSchema)).rejects.toThrow(/not owned/i);

    const regranted = await fixture.connect(fixture.authority(2));
    expect((await regranted.experimental.tasks.listTasks()).tasks).toEqual([]);
    expect((await regranted.readResource({ uri: 'folderforge://tasks' })).contents[0]?.text).not.toContain(taskId);
    await expect(regranted.experimental.tasks.getTask(taskId)).rejects.toThrow(/not owned/i);
    await expect(regranted.experimental.tasks.getTaskResult(taskId, CallToolResultSchema)).rejects.toThrow(/not owned/i);
    await expect(regranted.experimental.tasks.cancelTask(taskId)).rejects.toThrow(/not owned/i);
  });

  it('discards a handler result and blocks task/resource reads after the live guard is revoked', async () => {
    const fixture = setup();
    let started!: () => void;
    const running = new Promise<void>(resolve => { started = resolve; });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    fixture.registry.register(defineTool({
      name: 'managed_task_delay', description: 'Disposable delayed task', group: 'file', risk: 'LOW', mutates: false,
      inputSchema: { type: 'object' },
      handler: async () => { started(); await gate; return { ok: true, data: { payload: 'revoked private payload' } }; },
    }));

    let live = true;
    const managed = await fixture.connect(fixture.authority(1, () => live));
    const notices: string[] = [];
    managed.setNotificationHandler(TaskStatusNotificationSchema, async notice => { notices.push(notice.params.status); });
    const taskId = await create(managed, 'managed_task_delay', {});
    try {
      await running;
      live = false;
      release();
      const file = join(fixture.root, '.folderforge', 'mcp-tasks', `${taskId}.json`);
      await vi.waitFor(() => {
        const persisted = readFileSync(file, 'utf8');
        expect(JSON.parse(persisted)).toMatchObject({ task: { status: 'failed' }, result: { ok: false } });
        expect(persisted).not.toContain('revoked private payload');
      }, { timeout: 3000 });
      expect(notices).not.toContain('completed');
      expect(notices).not.toContain('failed');
      await expect(managed.experimental.tasks.getTask(taskId)).rejects.toThrow(/WORKSPACE_BINDING_STALE/i);
      await expect(managed.experimental.tasks.getTaskResult(taskId, CallToolResultSchema)).rejects.toThrow(/WORKSPACE_BINDING_STALE/i);
      await expect(managed.readResource({ uri: 'folderforge://tasks' })).rejects.toThrow(/WORKSPACE_BINDING_STALE/i);
    } finally {
      release();
    }
  });
});
