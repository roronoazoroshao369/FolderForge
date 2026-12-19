import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { agentPrincipalFromCredential, withExecutionContext } from '../../src/core/principal.js';
import type { ToolPrincipal } from '../../src/core/types.js';
import { Container } from '../../src/runtime/container.js';
import { defaultConfig } from '../../src/runtime/config.js';
import { buildRegistry } from '../../src/tools/index.js';
import { defineTool } from '../../src/tools/registry.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const owner: ToolPrincipal = { id: 'credential:owner', role: 'admin', authMode: 'token' };

function setup(useAlias = false) {
  const parent = mkdtempSync(join(tmpdir(), 'ff-project-binding-'));
  roots.push(parent);
  const a = join(parent, 'a');
  const b = join(parent, 'b');
  mkdirSync(a);
  mkdirSync(b);
  writeFileSync(join(a, 'README.md'), 'Project A');
  writeFileSync(join(b, 'README.md'), 'Project B');
  const alias = join(parent, 'alias');
  if (useAlias) symlinkSync(a, alias, 'dir');
  const config = defaultConfig(useAlias ? alias : a);
  config.workspace.allowedDirectories = [parent];
  config.policy.defaultMode = 'dev';
  const container = new Container(config);
  const registry = buildRegistry(container);
  return { parent, a, b, alias, container, registry };
}

function remote(mode: 'token' | 'oauth', root: string): ToolPrincipal {
  const principal: ToolPrincipal = mode === 'token'
    ? agentPrincipalFromCredential('fixture-token')
    : {
        id: 'oauth:fixture', role: 'agent', authMode: 'oauth',
        readScope: 'read', writeScope: 'write', scopes: ['read', 'write'],
      };
  return withExecutionContext(principal, root, 'fixture-session');
}

describe('authenticated project-bound agent dispatch', () => {
  it.each(['token', 'oauth'] as const)('rejects stale %s project context before file reads or writes', async mode => {
    const { a, b, container, registry } = setup();
    const principal = remote(mode, a);
    expect(await registry.callAgent('file_read', { path: 'README.md' }, { principal }))
      .toMatchObject({ ok: true, data: { content: 'Project A' } });
    expect(await registry.call('workspace_activate', { path: b }, { principal: owner })).toMatchObject({ ok: true });
    expect(container.projectRoot()).toBe(b);
    const denied = { ok: false, error: expect.stringContaining('WORKSPACE_PRINCIPAL_SCOPE_MISMATCH') };
    expect(await registry.callAgent('file_read', { path: 'README.md' }, { principal })).toMatchObject(denied);
    expect(await registry.callAgent('file_write', { path: 'blocked.txt', content: 'forbidden' }, { principal }))
      .toMatchObject({ ...denied, execution: 'not_started' });
    expect(existsSync(join(b, 'blocked.txt'))).toBe(false);
    expect(container.audit.recent(10)).toEqual(expect.arrayContaining([expect.objectContaining({
      type: 'policy_deny', summary: expect.stringContaining('WORKSPACE_PRINCIPAL_SCOPE_MISMATCH'),
      detail: expect.objectContaining({ projectId: principal.projectId }),
    })]));
    const fresh = remote(mode, b);
    expect(await registry.callAgent('file_read', { path: 'README.md' }, { principal: fresh }))
      .toMatchObject({ ok: true, data: { content: 'Project B' } });
    expect(await registry.call('workspace_switch', { path: a }, { principal: owner })).toMatchObject({ ok: true });
    expect(await registry.callAgent('file_read', { path: 'README.md' }, { principal }))
      .toMatchObject({ ok: true, data: { content: 'Project A' } });
  });

  it('rejects an original queued OAuth credential expiring during real registry policy evaluation', async () => {
    const { a, container, registry } = setup();
    const principal = remote('oauth', a);
    vi.useFakeTimers({ toFake: ['Date'] });
    const expiry = Date.now() + 500;
    const original = container.policy.evaluate.bind(container.policy);
    const policy = vi.spyOn(container.policy, 'evaluate').mockImplementationOnce((...args) => {
      const decision = original(...args);
      vi.setSystemTime(expiry);
      return decision;
    });
    try {
      expect(await registry.callAgent('file_write', { path: 'blocked.txt', content: 'forbidden' }, {
        principal, credentialExpiresAtMs: expiry,
      })).toMatchObject({ ok: false, execution: 'not_started', error: expect.stringContaining('OAUTH_TASK_CREDENTIAL_EXPIRED') });
      expect(existsSync(join(a, 'blocked.txt'))).toBe(false);
      // A fresh call without the expired task's private deadline is unaffected.
      expect(await registry.callAgent('file_read', { path: 'README.md' }, { principal })).toMatchObject({ ok: true });
    } finally {
      policy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('withholds a real registry handler result when its original OAuth credential expires during execution', async () => {
    const { a, container, registry } = setup();
    const principal = remote('oauth', a);
    const handle = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    vi.useFakeTimers({ toFake: ['Date'] });
    const expiry = Date.now() + 500;
    registry.register(defineTool({
      name: 'test_oauth_queued_result', group: 'file', description: 'Credential lifetime test',
      mutates: true, risk: 'MEDIUM', inputSchema: { type: 'object' },
      handler: async () => {
        entered.resolve();
        await handle.promise;
        return { ok: true, data: { secret: 'late payload' } };
      },
    }));
    const call = registry.callAgent('test_oauth_queued_result', {}, { principal, credentialExpiresAtMs: expiry });
    try {
      await entered.promise;
      vi.setSystemTime(expiry);
      handle.resolve();
      const result = await call;
      expect(result).toMatchObject({ ok: false, execution: 'outcome_uncertain', error: expect.stringContaining('OAUTH_TASK_CREDENTIAL_EXPIRED') });
      expect(JSON.stringify(result)).not.toContain('late payload');
      expect(container.audit.recent(10)).toEqual(expect.arrayContaining([expect.objectContaining({
        type: 'tool_error', summary: expect.stringContaining('OAUTH_TASK_CREDENTIAL_EXPIRED'),
      })]));
    } finally {
      handle.resolve();
      vi.useRealTimers();
    }
  });

  it('fails closed if active project changes between policy check and dispatch', async () => {
    const { a, b, container, registry } = setup();
    const principal = remote('token', a);
    const original = container.policy.evaluate.bind(container.policy);
    const policy = vi.spyOn(container.policy, 'evaluate').mockImplementationOnce((...args) => {
      const decision = original(...args);
      container.workspace.activate(b);
      return decision;
    });
    try {
      expect(await registry.callAgent('file_write', { path: 'blocked.txt', content: 'forbidden' }, { principal }))
        .toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_PRINCIPAL_SCOPE_MISMATCH'), execution: 'not_started' });
      expect(existsSync(join(a, 'blocked.txt'))).toBe(false);
      expect(existsSync(join(b, 'blocked.txt'))).toBe(false);
    } finally {
      policy.mockRestore();
    }
  });

  it.each(['token', 'oauth'] as const)('pins the current workspace through concurrent asynchronous %s handlers', async mode => {
    const { a, b, container, registry } = setup();
    container.workspace.activate(b);
    container.workspace.setCurrent(a);
    const principal = remote(mode, a);
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
    const secondGate = new Promise<void>(resolve => { releaseSecond = resolve; });
    let entered = 0;
    registry.register(defineTool({
      name: 'test_async_root', group: 'file', description: 'Fixture async observation',
      mutates: false, risk: 'LOW', inputSchema: { type: 'object' },
      handler: async (args, ctx) => {
        entered++;
        await (args.first ? firstGate : secondGate);
        if (!args.first) throw new Error('fixture failure');
        return { ok: true, data: { root: ctx.container.projectRoot() } };
      },
    }));
    const first = registry.callAgent('test_async_root', { first: true }, { principal });
    const second = registry.callAgent('test_async_root', { first: false }, { principal });
    try {
      expect(entered).toBe(2);
      expect(await registry.call('workspace_switch', { path: b }, { principal: owner }))
        .toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_CONTEXT_BUSY') });
      expect(await registry.call('workspace_deactivate', { path: a }, { principal: owner }))
        .toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_CONTEXT_BUSY') });
      expect(await registry.call('workspace_activate', { path: b }, { principal: owner }))
        .toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_CONTEXT_BUSY') });
      releaseFirst();
      expect(await first).toMatchObject({ ok: true, data: { root: realpathSync.native(a) } });
      expect(await registry.call('workspace_switch', { path: b }, { principal: owner })).toMatchObject({ ok: false });
      releaseSecond();
      expect(await second).toMatchObject({ ok: false, error: 'fixture failure' });
      expect(await registry.call('workspace_switch', { path: b }, { principal: owner })).toMatchObject({ ok: true });
      expect(container.projectRoot()).toBe(b);
    } finally {
      releaseFirst();
      releaseSecond();
      await Promise.all([first, second]);
    }
  });

  it.skipIf(process.platform === 'win32')('keeps the execution root canonical while an activated display alias is retargeted', async () => {
    const { a, b, alias, container, registry } = setup(true);
    const principal = remote('token', a);
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    registry.register(defineTool({
      name: 'test_alias_root', group: 'file', description: 'Fixture async root observation',
      mutates: false, risk: 'LOW', inputSchema: { type: 'object' },
      handler: async (_args, ctx) => {
        await gate;
        return { ok: true, data: { selected: ctx.container.projectRoot(), bound: ctx.projectRoot } };
      },
    }));
    const pending = registry.callAgent('test_alias_root', {}, { principal });
    try {
      unlinkSync(alias);
      symlinkSync(b, alias, 'dir');
      resume();
      expect(await pending).toMatchObject({ ok: true, data: { selected: realpathSync.native(a), bound: realpathSync.native(a) } });
      expect(container.workspace.projectRoot()).toBe(alias); // display contract preserved
      expect(await registry.callAgent('file_read', { path: 'README.md' }, { principal }))
        .toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_PRINCIPAL_SCOPE_MISMATCH') });
    } finally { resume(); await pending; }
  });

  it('prevents a scoped agent from retargeting its own active workspace, while permitting owner selection afterward', async () => {
    const { a, b, container, registry } = setup();
    container.workspace.activate(b);
    container.workspace.setCurrent(a);
    const principal = remote('token', a);
    expect(await registry.callAgent('workspace_activate', { path: a }, { principal })).toMatchObject({ ok: true });
    expect(await registry.callAgent('workspace_switch', { path: b }, { principal }))
      .toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_CONTEXT_BUSY') });
    expect(await registry.callAgent('workspace_deactivate', { path: a }, { principal }))
      .toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_CONTEXT_BUSY') });
    expect(container.projectRoot()).toBe(a);
    expect(await registry.call('workspace_switch', { path: b }, { principal: owner })).toMatchObject({ ok: true });
  });

  it.skipIf(process.platform === 'win32')('accepts an equivalent canonical workspace alias', async () => {
    const { parent, a, registry } = setup();
    const alias = join(parent, 'alias');
    symlinkSync(a, alias, 'dir');
    const principal = remote('token', alias);
    expect(await registry.callAgent('file_read', { path: 'README.md' }, { principal }))
      .toMatchObject({ ok: true, data: { content: 'Project A' } });
  });

  it('preserves owner and unscoped direct registry multi-project operations', async () => {
    const { a, b, registry } = setup();
    const unscoped = agentPrincipalFromCredential('unscoped-fixture');
    expect(await registry.call('workspace_activate', { path: b }, { principal: owner })).toMatchObject({ ok: true });
    expect(await registry.callAgent('file_read', { path: 'README.md' }, { principal: unscoped }))
      .toMatchObject({ ok: true, data: { content: 'Project B' } });
    expect(await registry.call('workspace_switch', { path: a })).toMatchObject({ ok: true });
    expect(await registry.call('file_read', { path: 'README.md' })).toMatchObject({ ok: true, data: { content: 'Project A' } });
  });
});
