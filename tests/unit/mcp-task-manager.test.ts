import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { AuditLog } from '../../src/audit/audit-log.js';
import type { ToolPrincipal, ToolResult } from '../../src/core/types.js';
import { McpTaskManager, type TaskAuthority } from '../../src/server/mcp-task-manager.js';
import type { ToolRegistry } from '../../src/tools/registry.js';

const roots: string[] = [];
const owner: ToolPrincipal = { id: 'agent:owner', role: 'agent', authMode: 'stdio' };
const stranger: ToolPrincipal = { id: 'agent:stranger', role: 'agent', authMode: 'stdio' };

function root(): string {
  const value = mkdtempSync(join(tmpdir(), 'folderforge-mcp-task-'));
  roots.push(value);
  return value;
}

function registry(
  call: (
    args: Record<string, unknown>,
    signal: AbortSignal,
    reportProgress?: (progress: number, total?: number, message?: string) => Promise<void>,
    assertAuthority?: () => Promise<void>,
    workspaceAttachment?: () => Promise<{ canonicalRoot: string; workspaceFingerprint: string }>,
  ) => Promise<ToolResult>,
): ToolRegistry {
  return {
    get: vi.fn((name: string) =>
      name === 'demo'
        ? {
            name: 'demo',
            description: 'demo',
            audience: 'agent',
            inputSchema: { type: 'object' },
            outputSchema: { type: 'object' },
          }
        : undefined,
    ),
    callAgent: vi.fn(
      async (
        _name: string,
        args: Record<string, unknown>,
        control: { signal: AbortSignal; reportProgress?: (progress: number, total?: number, message?: string) => Promise<void>; assertAuthority?: () => Promise<void>; workspaceAttachment?: () => Promise<{ canonicalRoot: string; workspaceFingerprint: string }> },
      ) => call(args, control.signal, control.reportProgress, control.assertAuthority, control.workspaceAttachment),
    ),
  } as unknown as ToolRegistry;
}

async function terminal(
  manager: McpTaskManager,
  taskId: string,
  principal: ToolPrincipal = owner,
): Promise<ReturnType<McpTaskManager['get']>> {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const task = manager.get(taskId, principal);
    if (['completed', 'failed', 'cancelled'].includes(task.status)) return task;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Task ${taskId} did not reach a terminal status.`);
}

afterEach(() => {
  vi.useRealTimers();
  for (const value of roots.splice(0)) rmSync(value, { recursive: true, force: true });
});

describe('McpTaskManager', () => {
  it.each([undefined, Number.NaN, Number.POSITIVE_INFINITY, -1])('rejects missing or invalid original OAuth expiry (%s)', async credentialExpiresAtMs => {
    const project = root();
    const manager = new McpTaskManager(project, text => text, new AuditLog(project));
    const tools = registry(async () => ({ ok: true }));
    await expect(manager.createToolTask({
      registry: tools, principal: { ...owner, authMode: 'oauth' }, tool: 'demo', args: {},
      ...(credentialExpiresAtMs === undefined ? {} : { credentialExpiresAtMs }),
    })).rejects.toThrow(/OAuth credential expired or unavailable/);
    expect(tools.callAgent).not.toHaveBeenCalled();
    expect(existsSync(join(project, '.folderforge', 'mcp-tasks'))).toBe(false);
  });

  it('fails expired OAuth work on its timer before polling and ignores late progress/result', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const project = root();
    const manager = new McpTaskManager(project, text => text, new AuditLog(project));
    const principal: ToolPrincipal = { ...owner, authMode: 'oauth' };
    const gate = new Deferred();
    const started = new Deferred();
    const notices: string[] = [];
    let observedSignal: AbortSignal | undefined;
    const created = await manager.createToolTask({
      registry: registry(async (_args, signal, progress) => {
        observedSignal = signal;
        started.release();
        await gate.promise;
        await progress?.(1, 1, 'late sensitive progress');
        return { ok: true, data: { payload: 'late sensitive result' } };
      }),
      principal, tool: 'demo', args: {}, credentialExpiresAtMs: Date.now() + 500,
      notify: async task => { notices.push(task.statusMessage ?? ''); },
    });
    const persisted = join(project, '.folderforge', 'mcp-tasks', `${created.taskId}.json`);
    try {
      await started.promise;
      await vi.advanceTimersByTimeAsync(499);
      expect(observedSignal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(observedSignal?.aborted).toBe(true);
      expect(JSON.parse(readFileSync(persisted, 'utf8'))).toMatchObject({ task: { status: 'failed' }, result: { ok: false } });
      gate.release();
      await nextTurn();
      expect(manager.result(created.taskId, principal).result).toMatchObject({
        ok: false, error: expect.stringContaining('Do not replay automatically'),
      });
      expect(notices).toEqual(['Running demo']);
      expect(readFileSync(persisted, 'utf8')).not.toMatch(/late sensitive|credentialExpiresAtMs/);
    } finally {
      gate.release();
    }
  });

  it.each(['progress', 'completion'] as const)('fences OAuth task %s redaction crossing the deadline', async phase => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const project = root();
    const expiry = Date.now() + 500;
    const gate = new Deferred();
    const manager = new McpTaskManager(project, text => {
      if ((phase === 'completion' && text === 'Completed demo') ||
          (phase === 'progress' && text.startsWith('demo: late progress'))) vi.setSystemTime(expiry);
      return text;
    }, new AuditLog(project));
    const principal: ToolPrincipal = { ...owner, authMode: 'oauth' };
    let interim: string | undefined;
    const created = await manager.createToolTask({
      registry: registry(async (_args, _signal, progress) => {
        await gate.promise;
        if (phase === 'progress') {
          await progress?.(1, 1, 'late progress');
          interim = readFileSync(join(project, '.folderforge', 'mcp-tasks', `${created.taskId}.json`), 'utf8');
        }
        return { ok: true, data: { payload: 'late result' } };
      }),
      principal, tool: 'demo', args: {}, credentialExpiresAtMs: expiry,
    });
    gate.release();
    await nextTurn();
    expect(manager.result(created.taskId, principal).result).toMatchObject({ ok: false });
    if (phase === 'progress') {
      expect(JSON.parse(interim!)).toMatchObject({ task: { status: 'failed' }, result: { ok: false } });
      expect(interim).not.toContain('late progress');
    }
  });

  it('rejects a stale grant before creating any task record or dispatching', async () => {
    const project = root();
    const manager = new McpTaskManager(project, (text) => text, new AuditLog(project));
    const sentinel = join(project, 'dispatched');
    await expect(manager.createToolTask({
      registry: registry(async () => {
        writeFileSync(sentinel, 'dispatched');
        return { ok: true };
      }),
      principal: owner, tool: 'demo', args: {},
      authority: { key: 'grant-generation-1', revalidate: () => 'grant-generation-2' },
    })).rejects.toThrow(/authority/i);
    expect(existsSync(sentinel)).toBe(false);
    expect(existsSync(join(project, '.folderforge', 'mcp-tasks'))).toBe(false);
  });

  it('isolates versioned task ownership from legacy records and a later grant for the same principal', async () => {
    const project = root();
    const manager = new McpTaskManager(project, (text) => text, new AuditLog(project));
    const oldAuthority: TaskAuthority = {
      key: 'workspace/grant-1/lease-1/session-1', revalidate: () => oldAuthority.key,
    };
    const newAuthority: TaskAuthority = {
      key: 'workspace/grant-2/lease-2/session-2', revalidate: () => newAuthority.key,
    };
    const tools = registry(async () => ({ ok: true, data: { payload: 42 } }));
    const legacy = await manager.createToolTask({ registry: tools, principal: owner, tool: 'demo', args: {} });
    await terminal(manager, legacy.taskId);
    const managed = await manager.createToolTask({
      registry: tools, principal: owner, tool: 'demo', args: {}, authority: oldAuthority,
    });
    await nextTurn();

    expect(() => manager.get(managed.taskId, owner)).toThrow(/not owned/i);
    const localAdmin: ToolPrincipal = { id: 'admin:local', role: 'admin', authMode: 'stdio' };
    expect(() => manager.get(managed.taskId, localAdmin)).toThrow(/not owned/i);
    expect(() => manager.result(managed.taskId, owner)).toThrow(/not owned/i);
    await expect(manager.cancel(managed.taskId, owner)).rejects.toThrow(/not owned/i);
    expect(manager.list(owner).tasks.map(t => t.taskId)).toEqual([legacy.taskId]);
    await expect(manager.getAuthorized(legacy.taskId, owner, oldAuthority)).rejects.toThrow(/not owned/i);
    await expect(manager.resultAuthorized(legacy.taskId, owner, oldAuthority)).rejects.toThrow(/not owned/i);
    await expect(manager.cancelAuthorized(legacy.taskId, owner, oldAuthority)).rejects.toThrow(/not owned/i);
    await expect(manager.getAuthorized(managed.taskId, owner, newAuthority)).rejects.toThrow(/not owned/i);
    await expect(manager.resultAuthorized(managed.taskId, owner, newAuthority)).rejects.toThrow(/not owned/i);
    await expect(manager.cancelAuthorized(managed.taskId, owner, newAuthority)).rejects.toThrow(/not owned/i);
    expect((await manager.listAuthorized(owner, newAuthority)).tasks).toEqual([]);
    expect((await manager.snapshotAuthorized(owner, oldAuthority)).map(t => t.taskId)).toEqual([managed.taskId]);
    await expect(manager.resultAuthorized(managed.taskId, owner, oldAuthority)).resolves.toMatchObject({
      result: { ok: true, data: { payload: 42 } },
    });
    await expect(manager.getAuthorized(managed.taskId, stranger, oldAuthority)).rejects.toThrow(/not owned/i);

    const persisted = readFileSync(join(project, '.folderforge', 'mcp-tasks', `${managed.taskId}.json`), 'utf8');
    expect(persisted).not.toContain(oldAuthority.key);
    expect(persisted).toMatch(/"authoritySha256": "[a-f0-9]{64}"/);
    const restarted = new McpTaskManager(project, (text) => text, new AuditLog(project));
    expect(() => restarted.get(managed.taskId, owner)).toThrow(/not owned/i);
    await expect(restarted.resultAuthorized(managed.taskId, owner, newAuthority)).rejects.toThrow(/not owned/i);
    await expect(restarted.resultAuthorized(managed.taskId, owner, oldAuthority)).resolves.toMatchObject({
      result: { ok: true, data: { payload: 42 } },
    });
  });

  it('does not dispatch a queued task after its server-private authority is revoked during notification', async () => {
    const project = root();
    const manager = new McpTaskManager(project, (text) => text, new AuditLog(project));
    const gate = new Deferred();
    const notifying = new Deferred();
    const notices: string[] = [];
    let live = true;
    const authority: TaskAuthority = {
      key: 'grant/lease/session', revalidate: () => {
        if (!live) throw new Error('revoked private broker detail');
        return authority.key;
      },
    };
    const sentinel = join(project, 'dispatched');
    const created = await manager.createToolTask({
      registry: registry(async () => {
        writeFileSync(sentinel, 'dispatched');
        return { ok: true };
      }),
      principal: owner, tool: 'demo', args: {}, authority,
      notify: async task => {
        notices.push(task.status);
        notifying.release();
        await gate.promise;
      },
    });
    await notifying.promise;
    live = false;
    gate.release();
    await nextTurn();

    expect(existsSync(sentinel)).toBe(false);
    expect(notices).toEqual(['working']);
    await expect(manager.getAuthorized(created.taskId, owner, authority)).rejects.toThrow(/authority/i);
    const persisted = readFileSync(join(project, '.folderforge', 'mcp-tasks', `${created.taskId}.json`), 'utf8');
    expect(JSON.parse(persisted)).toMatchObject({ task: { status: 'failed' }, result: { ok: false } });
    expect(persisted).not.toContain('revoked private broker detail');
  });

  it.each([false, true])('aborts revoked work and discards late progress/result (handler rejects=%s)', async (rejects) => {
    const project = root();
    const manager = new McpTaskManager(project, (text) => text, new AuditLog(project));
    const gate = new Deferred();
    const started = new Deferred();
    let live = true;
    let signal: AbortSignal | undefined;
    const authority: TaskAuthority = {
      key: 'grant/lease/session', revalidate: async () => live ? authority.key : 'different-grant',
    };
    const notices: string[] = [];
    const created = await manager.createToolTask({
      registry: registry(async (_args, receivedSignal, progress) => {
        signal = receivedSignal;
        started.release();
        await gate.promise;
        await progress?.(1, 1, 'protected late progress');
        if (rejects) throw new Error('protected late error');
        return { ok: true, data: 'protected late result' };
      }),
      principal: owner, tool: 'demo', args: {}, authority,
      notify: async task => { notices.push(task.statusMessage ?? ''); },
    });
    await started.promise;
    live = false;
    gate.release();
    await nextTurn();

    expect(signal?.aborted).toBe(true);
    expect(notices).toEqual(['Running demo']);
    const persisted = readFileSync(join(project, '.folderforge', 'mcp-tasks', `${created.taskId}.json`), 'utf8');
    expect(JSON.parse(persisted)).toMatchObject({ task: { status: 'failed' }, result: { ok: false } });
    expect(persisted).not.toContain('protected late');
    await expect(manager.resultAuthorized(created.taskId, owner, authority)).rejects.toThrow(/authority/i);
  });

  it('rechecks cancellation after the queued dispatch authorization RPC resumes', async () => {
    const project = root();
    const manager = new McpTaskManager(project, (text) => text, new AuditLog(project));
    const gate = new Deferred();
    const revalidating = new Deferred();
    const key = 'workspace/grant/lease/session';
    let block = false;
    const sentinel = join(project, 'dispatched');
    const created = await manager.createToolTask({
      registry: registry(async () => {
        writeFileSync(sentinel, 'dispatched');
        return { ok: true };
      }),
      principal: owner, tool: 'demo', args: {},
      authority: { key, revalidate: async () => {
        if (block) {
          revalidating.release();
          await gate.promise;
        }
        return key;
      } },
      notify: async () => { block = true; },
    });
    await revalidating.promise;
    const current = { key, revalidate: () => key };
    await expect(manager.cancelAuthorized(created.taskId, owner, current)).resolves.toMatchObject({ status: 'cancelled' });
    gate.release();
    await nextTurn();
    expect(existsSync(sentinel)).toBe(false);
    await expect(manager.getAuthorized(created.taskId, owner, current)).resolves.toMatchObject({ status: 'cancelled' });
  });

  it('rechecks retention after the queued dispatch authorization RPC resumes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const project = root();
    const manager = new McpTaskManager(project, (text) => text, new AuditLog(project));
    const gate = new Deferred();
    const revalidating = new Deferred();
    const key = 'workspace/grant/lease/session';
    let block = false;
    const sentinel = join(project, 'dispatched');
    const created = await manager.createToolTask({
      registry: registry(async () => {
        writeFileSync(sentinel, 'dispatched');
        return { ok: true };
      }),
      principal: owner, tool: 'demo', args: {}, ttl: 60_000,
      authority: { key, revalidate: async () => {
        if (block) {
          revalidating.release();
          await gate.promise;
        }
        return key;
      } },
      notify: async () => { block = true; },
    });
    await revalidating.promise;
    vi.setSystemTime(Date.now() + 60_001);
    gate.release();
    await nextTurn();
    expect(existsSync(sentinel)).toBe(false);
    expect(readdirSync(join(project, '.folderforge', 'mcp-tasks'))).toEqual([]);
    await expect(manager.getAuthorized(created.taskId, owner, { key, revalidate: () => key })).rejects.toThrow(/not found/i);
  });

  it('aborts active work on authority denial immediately before a progress notification', async () => {
    const project = root();
    const manager = new McpTaskManager(project, (text) => text, new AuditLog(project));
    const key = 'workspace/grant/lease/session';
    const ready = new Deferred();
    const complete = new Deferred();
    const progressReturned = new Deferred();
    const notices: string[] = [];
    let phase: 'startup' | 'report' | 'notify' = 'startup';
    let signal: AbortSignal | undefined;
    const authority = { key, revalidate: () => {
      if (phase === 'report') { phase = 'notify'; return key; }
      if (phase === 'notify') throw new Error('revoked');
      return key;
    } };
    const created = await manager.createToolTask({
      registry: registry(async (_args, receivedSignal, report) => {
        signal = receivedSignal;
        ready.release();
        phase = 'report';
        await report?.(1, 1, 'not deliverable');
        progressReturned.release();
        await complete.promise;
        return { ok: true, data: 'late result' };
      }),
      principal: owner, tool: 'demo', args: {}, authority,
      notify: async task => { notices.push(task.statusMessage ?? ''); },
    });
    await ready.promise;
    await progressReturned.promise;
    try {
      expect(signal?.aborted).toBe(true);
      expect(notices).toEqual(['Running demo']);
      const persisted = readFileSync(join(project, '.folderforge', 'mcp-tasks', `${created.taskId}.json`), 'utf8');
      expect(JSON.parse(persisted)).toMatchObject({ task: { status: 'failed' }, result: { ok: false } });
      expect(persisted).not.toContain('not deliverable');
    } finally {
      complete.release();
      await nextTurn();
    }
  });

  it('propagates task authority into the inner governed tool dispatch control', async () => {
    const project = root();
    const manager = new McpTaskManager(project, (text) => text, new AuditLog(project));
    const key = 'workspace/grant/lease/session';
    const gate = new Deferred();
    const started = new Deferred();
    let live = true;
    let signal: AbortSignal | undefined;
    const sentinel = join(project, 'inner-dispatched');
    const authority = { key, revalidate: () => live ? key : 'different-grant' };
    const created = await manager.createToolTask({
      registry: registry(async (_args, receivedSignal, _progress, assertAuthority) => {
        signal = receivedSignal;
        started.release();
        await gate.promise;
        // Models the actual registry's post-await check immediately before
        // performing its governed operation.
        await assertAuthority?.();
        writeFileSync(sentinel, 'inner dispatched');
        return { ok: true };
      }),
      principal: owner, tool: 'demo', args: {}, authority,
    });
    await started.promise;
    live = false;
    gate.release();
    await nextTurn();
    expect(existsSync(sentinel)).toBe(false);
    expect(signal?.aborted).toBe(true);
    await expect(manager.resultAuthorized(created.taskId, owner, authority)).rejects.toThrow(/authority/i);
  });

  it('exposes the revalidated workspace attachment only to managed task dispatch, without persisting it', async () => {
    const project = root();
    const manager = new McpTaskManager(project, (text) => text, new AuditLog(project));
    const key = 'workspace/grant/lease/session';
    const marker = { canonicalRoot: '/private-fixture-root', workspaceFingerprint: 'fixture-dev:ino:birth' };
    const observed: unknown[] = [];
    const tools = registry(async (_args, _signal, _progress, _assert, attachment) => {
      observed.push(await attachment?.());
      return { ok: true };
    });
    const legacy = await manager.createToolTask({ registry: tools, principal: owner, tool: 'demo', args: {} });
    await terminal(manager, legacy.taskId);
    const authority: TaskAuthority = { key, revalidate: () => key, workspaceAttachment: async () => marker };
    const managed = await manager.createToolTask({ registry: tools, principal: owner, tool: 'demo', args: {}, authority });
    await vi.waitFor(async () => expect((await manager.getAuthorized(managed.taskId, owner, authority)).status).toBe('completed'));
    expect(observed).toEqual([undefined, marker]);
    const persisted = readFileSync(join(project, '.folderforge', 'mcp-tasks', `${managed.taskId}.json`), 'utf8');
    expect(persisted).not.toContain(marker.canonicalRoot);
    expect(persisted).not.toContain(marker.workspaceFingerprint);
  });

  it('does not expose a workspace attachment after the authority is revoked while obtaining it', async () => {
    const project = root();
    const manager = new McpTaskManager(project, (text) => text, new AuditLog(project));
    const key = 'workspace/grant/lease/session';
    const started = new Deferred();
    const gate = new Deferred();
    let live = true;
    let signal: AbortSignal | undefined;
    const sentinel = join(project, 'attachment-used');
    const authority: TaskAuthority = {
      key, revalidate: () => live ? key : 'different-grant', workspaceAttachment: async () => {
        started.release();
        await gate.promise;
        return { canonicalRoot: '/stale-attachment', workspaceFingerprint: 'stale-fingerprint' };
      },
    };
    const created = await manager.createToolTask({
      registry: registry(async (_args, receivedSignal, _progress, _assert, attachment) => {
        signal = receivedSignal;
        if (!attachment) throw new Error('no attachment');
        await attachment();
        writeFileSync(sentinel, 'used');
        return { ok: true };
      }),
      principal: owner, tool: 'demo', args: {}, authority,
    });
    await started.promise;
    live = false;
    gate.release();
    await nextTurn();
    expect(existsSync(sentinel)).toBe(false);
    expect(signal?.aborted).toBe(true);
    await expect(manager.resultAuthorized(created.taskId, owner, authority)).rejects.toThrow(/authority/i);
  });

  it('persists a redacted bounded result and emits lifecycle notifications', async () => {
    const project = root();
    const notifications: string[] = [];
    const manager = new McpTaskManager(
      project,
      (text) => text.replaceAll('secret-token', '[REDACTED]'),
      new AuditLog(project),
    );
    const tools = registry(async (_args, _signal, progress) => {
      await progress?.(1, 2, 'halfway secret-token');
      return { ok: true, data: { value: 'secret-token', done: true } };
    });

    const created = await manager.createToolTask({
      registry: tools,
      principal: owner,
      tool: 'demo',
      args: { apiKey: 'secret-token' },
      notify: async (task) => {
        notifications.push(`${task.status}:${task.statusMessage ?? ''}`);
      },
    });
    const completed = await terminal(manager, created.taskId);
    expect(completed.status).toBe('completed');
    expect(manager.result(created.taskId, owner).result).toEqual({
      ok: true,
      data: { value: '[REDACTED]', done: true },
    });
    expect(notifications.some((entry) => entry.startsWith('working:'))).toBe(true);
    expect(notifications.some((entry) => entry.startsWith('completed:'))).toBe(true);

    const taskFile = join(
      project,
      '.folderforge',
      'mcp-tasks',
      readdirSync(join(project, '.folderforge', 'mcp-tasks'))[0]!,
    );
    const persisted = readFileSync(taskFile, 'utf8');
    expect(persisted).not.toContain('secret-token');
    expect(persisted).toContain('[REDACTED]');
    expect(persisted).toMatch(/"argsSha256": "[a-f0-9]{64}"/);
  });

  it('permits new tasks with a retained history exceeding the former record count cap', async () => {
    const project = root();
    const directory = join(project, '.folderforge', 'mcp-tasks');
    mkdirSync(directory, { recursive: true });
    const now = new Date().toISOString();
    for (let index = 0; index < 1000; index += 1) {
      const taskId = `task_history_${index}`;
      writeFileSync(join(directory, `${taskId}.json`), JSON.stringify({
        schemaVersion: 1,
        task: { taskId, status: 'completed', ttl: 60_000, createdAt: now, lastUpdatedAt: now, pollInterval: 1000 },
        ownerId: owner.id, tool: 'demo', argsSha256: '0'.repeat(64),
        argsSummary: {}, hasOutputSchema: false, result: { ok: true },
      }));
    }
    const manager = new McpTaskManager(project, (text) => text, new AuditLog(project));
    const created = await manager.createToolTask({
      registry: registry(async () => ({ ok: true })),
      principal: owner, tool: 'demo', args: {},
    });
    expect(await terminal(manager, created.taskId)).toMatchObject({ status: 'completed' });
    expect(manager.get('task_history_0', owner)).toMatchObject({ status: 'completed' });
    expect(() => manager.get('task_history_0', stranger)).toThrow(/not owned/i);
    let count = 0;
    let cursor: string | undefined;
    do {
      const page = manager.list(owner, cursor);
      count += page.tasks.length;
      cursor = page.nextCursor;
    } while (cursor);
    expect(count).toBe(1001);
  });

  it('binds task status, result, and cancellation to the creating principal', async () => {
    const project = root();
    const manager = new McpTaskManager(project, (text) => text, new AuditLog(project));
    const tools = registry(async () => ({ ok: true, data: { ok: true } }));
    const created = await manager.createToolTask({
      registry: tools,
      principal: owner,
      tool: 'demo',
      args: {},
    });
    await terminal(manager, created.taskId);

    expect(() => manager.get(created.taskId, stranger)).toThrow(/not owned/i);
    expect(() => manager.result(created.taskId, stranger)).toThrow(/not owned/i);
    await expect(manager.cancel(created.taskId, stranger)).rejects.toThrow(/not owned/i);
    await expect(manager.cancel(created.taskId, owner)).rejects.toMatchObject({
      code: ErrorCode.InvalidParams,
    });
    expect(manager.list(stranger).tasks).toEqual([]);
  });

  it('marks an oversized persisted result as failed instead of completed', async () => {
    const project = root();
    const manager = new McpTaskManager(project, (text) => text, new AuditLog(project));
    const tools = registry(async () => ({ ok: true, data: { payload: 'x'.repeat(1_100_000) } }));
    const created = await manager.createToolTask({
      registry: tools,
      principal: owner,
      tool: 'demo',
      args: {},
    });

    expect(await terminal(manager, created.taskId)).toMatchObject({
      status: 'failed',
      statusMessage: expect.stringMatching(/exceeded/i),
    });
    expect(manager.result(created.taskId, owner).result).toMatchObject({
      ok: false,
      data: { truncated: true },
    });
  });

  it('cancels a running governed call through its AbortSignal', async () => {
    const project = root();
    const manager = new McpTaskManager(project, (text) => text, new AuditLog(project));
    const tools = registry(
      async (_args, signal) =>
        new Promise<ToolResult>((resolve) => {
          signal.addEventListener(
            'abort',
            () => resolve({ ok: false, error: 'handler observed cancellation' }),
            { once: true },
          );
        }),
    );
    const created = await manager.createToolTask({
      registry: tools,
      principal: owner,
      tool: 'demo',
      args: {},
    });

    const cancelled = await manager.cancel(created.taskId, owner);
    expect(cancelled.status).toBe('cancelled');
    expect(manager.result(created.taskId, owner).result).toEqual({
      ok: false,
      error: 'Task cancelled by caller.',
    });
  });

  it('does not dispatch a cancelled call after the initial notification resumes', async () => {
    const project = root();
    const manager = new McpTaskManager(project, (text) => text, new AuditLog(project));
    const gate = new Deferred();
    const sentinel = join(project, 'dispatched');
    const created = await manager.createToolTask({
      registry: registry(async () => {
        writeFileSync(sentinel, 'dispatched');
        return { ok: true };
      }),
      principal: owner, tool: 'demo', args: {},
      notify: () => gate.promise,
    });

    await manager.cancel(created.taskId, owner);
    gate.release();
    await nextTurn();

    expect(existsSync(sentinel)).toBe(false);
    expect(manager.get(created.taskId, owner).status).toBe('cancelled');
    expect(manager.result(created.taskId, owner).result.ok).toBe(false);
  });

  it('does not dispatch a call whose task expired during the initial notification', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const project = root();
    const manager = new McpTaskManager(project, (text) => text, new AuditLog(project));
    const gate = new Deferred();
    const sentinel = join(project, 'dispatched');
    const created = await manager.createToolTask({
      registry: registry(async () => {
        writeFileSync(sentinel, 'dispatched');
        return { ok: true };
      }),
      principal: owner, tool: 'demo', args: {}, ttl: 60_000,
      notify: () => gate.promise,
    });

    vi.setSystemTime(Date.now() + 60_001);
    gate.release();
    await nextTurn();

    expect(existsSync(sentinel)).toBe(false);
    expect(() => manager.get(created.taskId, owner)).toThrow(/not found/i);
    expect(readdirSync(join(project, '.folderforge', 'mcp-tasks'))).toEqual([]);
  });

  it.each([false, true])('does not resurrect expired tasks on late progress and completion (handler rejects=%s)', async (rejects) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const project = root();
    const manager = new McpTaskManager(project, (text) => text, new AuditLog(project));
    const gate = new Deferred();
    const started = new Deferred();
    const notifications: string[] = [];
    let observedSignal: AbortSignal | undefined;
    const created = await manager.createToolTask({
      registry: registry(async (_args, signal, progress) => {
        observedSignal = signal;
        started.release();
        await gate.promise;
        await progress?.(1, 1, 'late progress');
        if (rejects) throw new Error('late failure');
        return { ok: true };
      }),
      principal: owner, tool: 'demo', args: {}, ttl: 60_000,
      notify: async (task) => { notifications.push(task.statusMessage ?? ''); },
    });

    await started.promise;
    vi.setSystemTime(Date.now() + 60_001);
    expect(manager.list(owner).tasks).toEqual([]);
    expect(observedSignal?.aborted).toBe(true);
    gate.release();
    await nextTurn();

    expect(readdirSync(join(project, '.folderforge', 'mcp-tasks'))).toEqual([]);
    expect(notifications).toEqual(['Running demo']);
    expect(() => manager.get(created.taskId, owner)).toThrow(/not found/i);
    const restarted = new McpTaskManager(project, (text) => text, new AuditLog(project));
    expect(restarted.list(owner).tasks).toEqual([]);
  });

  it.each([false, true])('discards late completion without requiring a prior expiry cleanup (handler rejects=%s)', async (rejects) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const project = root();
    const manager = new McpTaskManager(project, (text) => text, new AuditLog(project));
    const gate = new Deferred();
    const started = new Deferred();
    const notifications: string[] = [];
    let observedSignal: AbortSignal | undefined;
    const created = await manager.createToolTask({
      registry: registry(async (_args, signal) => {
        observedSignal = signal;
        started.release();
        await gate.promise;
        if (rejects) throw new Error('late failure');
        return { ok: true };
      }),
      principal: owner, tool: 'demo', args: {}, ttl: 60_000,
      notify: async (task) => { notifications.push(task.statusMessage ?? ''); },
    });

    await started.promise;
    vi.setSystemTime(Date.now() + 60_001);
    gate.release();
    await nextTurn();

    // No manager operation has triggered expiry cleanup. The late result itself
    // must trigger expiration rather than refresh the persisted record's TTL.
    expect(readdirSync(join(project, '.folderforge', 'mcp-tasks'))).toEqual([]);
    expect(observedSignal?.aborted).toBe(true);
    expect(notifications).toEqual(['Running demo']);
    expect(() => manager.get(created.taskId, owner)).toThrow(/not found/i);
  });

  it('does not cancel or renew a task after its persisted lifetime expires', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const project = root();
    const manager = new McpTaskManager(project, (text) => text, new AuditLog(project));
    const gate = new Deferred();
    const created = await manager.createToolTask({
      registry: registry(async () => ({ ok: true })),
      principal: owner, tool: 'demo', args: {}, ttl: 60_000,
      notify: () => gate.promise,
    });

    vi.setSystemTime(Date.now() + 60_001);
    try {
      await expect(manager.cancel(created.taskId, owner)).rejects.toThrow(/not found/i);
    } finally {
      gate.release();
      await nextTurn();
    }
    expect(readdirSync(join(project, '.folderforge', 'mcp-tasks'))).toEqual([]);
  });

  it.each(['working', 'input_required'] as const)('discards expired persisted %s tasks on restart without renewing or replaying', (status) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const project = root();
    const directory = join(project, '.folderforge', 'mcp-tasks');
    mkdirSync(directory, { recursive: true });
    const taskId = 'task_expired_restart';
    const expired = new Date(Date.now() - 60_001).toISOString();
    const taskFile = join(directory, `${taskId}.json`);
    writeFileSync(taskFile, JSON.stringify({
      schemaVersion: 1,
      task: {
        taskId, status, ttl: 60_000,
        createdAt: expired, lastUpdatedAt: expired, pollInterval: 1000,
      },
      ownerId: owner.id, tool: 'demo', argsSha256: '0'.repeat(64),
      argsSummary: {}, hasOutputSchema: false,
    }));

    const manager = new McpTaskManager(project, (text) => text, new AuditLog(project));
    expect(existsSync(taskFile)).toBe(false);
    expect(manager.list(owner).tasks).toEqual([]);
    expect(() => manager.get(taskId, owner)).toThrow(/not found/i);
  });

  it.each(['working', 'input_required'] as const)('fails unexpired persisted %s tasks on restart instead of replaying uncertain calls', (status) => {
    const project = root();
    const directory = join(project, '.folderforge', 'mcp-tasks');
    mkdirSync(directory, { recursive: true });
    const taskId = 'task_restart';
    const now = new Date().toISOString();
    writeFileSync(
      join(directory, `${taskId}.json`),
      JSON.stringify({
        schemaVersion: 1,
        task: {
          taskId,
          status,
          ttl: 60_000,
          createdAt: now,
          lastUpdatedAt: now,
          pollInterval: 1000,
        },
        ownerId: owner.id,
        tool: 'demo',
        argsSha256: '0'.repeat(64),
        argsSummary: {},
        hasOutputSchema: false,
      }),
    );

    const manager = new McpTaskManager(project, (text) => text, new AuditLog(project));
    expect(manager.get(taskId, owner)).toMatchObject({
      status: 'failed',
      statusMessage: expect.stringMatching(/not replayed/i),
    });
    expect(manager.result(taskId, owner).result.error).toMatch(/does not replay uncertain tool calls/i);
  });
});

class Deferred {
  release!: () => void;
  readonly promise = new Promise<void>((resolve) => { this.release = resolve; });
}

function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
