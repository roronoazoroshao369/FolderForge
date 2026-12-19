import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { simpleGit } from 'simple-git';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { describe, expect, it, vi } from 'vitest';
import {
  McpResourceSubscriptions,
  McpResourceCatalog,
} from '../../src/server/mcp-resources.js';
import { withExecutionContext } from '../../src/core/principal.js';
import { defaultConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import { defineTool, ToolRegistry } from '../../src/tools/registry.js';

vi.mock('simple-git', async (importOriginal) => {
  const actual = await importOriginal<typeof import('simple-git')>();
  return { ...actual, simpleGit: vi.fn(actual.simpleGit) };
});

describe('McpResourceSubscriptions', () => {
  it('emits resource-updated only when a subscribed resource fingerprint changes', async () => {
    let fingerprint = 'a';
    const sendResourceUpdated = vi.fn(async () => undefined);
    const server = { sendResourceUpdated } as unknown as Server;
    const catalog = {
      has: (uri: string) => uri === 'folderforge://test',
      fingerprint: async () => fingerprint,
      assertProjectContext: () => undefined,
      assertCurrentAuthority: async () => undefined,
    } as unknown as McpResourceCatalog;
    const subscriptions = new McpResourceSubscriptions(server, catalog, 10);

    try {
      await subscriptions.subscribe('folderforge://test');
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(sendResourceUpdated).not.toHaveBeenCalled();

      fingerprint = 'b';
      await vi.waitFor(() => expect(sendResourceUpdated).toHaveBeenCalledWith({ uri: 'folderforge://test' }));
      const count = sendResourceUpdated.mock.calls.length;
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(sendResourceUpdated).toHaveBeenCalledTimes(count);

      subscriptions.unsubscribe('folderforge://test');
      fingerprint = 'c';
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(sendResourceUpdated).toHaveBeenCalledTimes(count);
    } finally {
      subscriptions.dispose();
    }
  });

  it('allows subscriptions to all known resources beyond the former arbitrary count cap', async () => {
    const sendResourceUpdated = vi.fn(async () => undefined);
    const server = { sendResourceUpdated } as unknown as Server;
    const uris = Array.from({ length: 40 }, (_, index) => `folderforge://resource-${index}`);
    let fingerprint = 'before';
    const catalog = {
      has: (uri: string) => uris.includes(uri),
      fingerprint: async () => fingerprint,
      assertProjectContext: () => undefined,
      assertCurrentAuthority: async () => undefined,
    } as unknown as McpResourceCatalog;
    const subscriptions = new McpResourceSubscriptions(server, catalog, 10);
    try {
      for (const uri of uris) await subscriptions.subscribe(uri);
      fingerprint = 'after';
      await vi.waitFor(() => expect(sendResourceUpdated).toHaveBeenCalledTimes(40));
      expect(sendResourceUpdated).toHaveBeenCalledWith({ uri: uris.at(-1) });
    } finally {
      subscriptions.dispose();
    }
  });

  it('does not recreate a closed subscription timer after a pending fingerprint resolves', async () => {
    const sendResourceUpdated = vi.fn(async () => undefined);
    const server = { sendResourceUpdated } as unknown as Server;
    let finish!: (value: string) => void;
    const pending = new Promise<string>(resolve => { finish = resolve; });
    const fingerprint = vi.fn(() => pending);
    const catalog = {
      has: () => true,
      fingerprint,
      assertProjectContext: () => undefined,
      assertCurrentAuthority: async () => undefined,
    } as unknown as McpResourceCatalog;
    const subscriptions = new McpResourceSubscriptions(server, catalog, 10);
    vi.useFakeTimers();
    try {
      const subscribe = subscriptions.subscribe('folderforge://test');
      subscriptions.dispose();
      finish('late');
      await expect(subscribe).rejects.toThrow(/subscription.*closed/i);
      await vi.advanceTimersByTimeAsync(30);
      expect(fingerprint).toHaveBeenCalledTimes(1);
      expect(sendResourceUpdated).not.toHaveBeenCalled();
    } finally {
      subscriptions.dispose();
      vi.useRealTimers();
    }
  });

  it.each(['fingerprint', 'authority'] as const)(
    'does not restore an unsubscribed URI after pending initial %s',
    async (phase) => {
      const uri = 'folderforge://test';
      let resume!: () => void;
      const pending = new Promise<void>(resolve => { resume = resolve; });
      const fingerprint = vi.fn(async () => 'changed');
      const assertCurrentAuthority = vi.fn(async (): Promise<void> => {});
      fingerprint.mockImplementationOnce(async () => {
        if (phase === 'fingerprint') await pending;
        return 'before';
      });
      if (phase === 'authority') assertCurrentAuthority.mockReturnValueOnce(pending);
      const sendResourceUpdated = vi.fn();
      const subscriptions = new McpResourceSubscriptions(
        { sendResourceUpdated } as unknown as Server,
        { has: () => true, fingerprint, assertCurrentAuthority } as unknown as McpResourceCatalog, 10,
      );
      vi.useFakeTimers();
      try {
        const initial = subscriptions.subscribe(uri);
        await vi.advanceTimersByTimeAsync(0);
        expect(assertCurrentAuthority).toHaveBeenCalledTimes(phase === 'authority' ? 1 : 0);
        subscriptions.unsubscribe(uri);
        resume();
        await expect(initial).rejects.toThrow(/superseded/i);
        await vi.advanceTimersByTimeAsync(30);
        expect(fingerprint).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
        expect(sendResourceUpdated).not.toHaveBeenCalled();
      } finally {
        resume();
        subscriptions.dispose();
        vi.useRealTimers();
      }
    },
  );

  it.each(['first', 'last'])('retains the new baseline and other URIs when the stale call finishes %s', async order => {
    const uri = 'folderforge://test';
    const other = 'folderforge://other';
    let resume!: (value: string) => void;
    let current = 'new';
    const pending = new Promise<string>(resolve => { resume = resolve; });
    const fingerprint = vi.fn(async () => current).mockReturnValueOnce(pending);
    const assertCurrentAuthority = vi.fn(async (): Promise<void> => {});
    const sendResourceUpdated = vi.fn();
    const subscriptions = new McpResourceSubscriptions(
      { sendResourceUpdated } as unknown as Server,
      { has: () => true, fingerprint, assertCurrentAuthority } as unknown as McpResourceCatalog, 10,
    );
    vi.useFakeTimers();
    try {
      const stale = subscriptions.subscribe(uri);
      await subscriptions.subscribe(other);
      let accept!: (value: string) => void;
      fingerprint.mockReturnValueOnce(new Promise<string>(resolve => { accept = resolve; }));
      const fresh = subscriptions.subscribe(uri);
      if (order === 'last') {
        accept('new');
        await fresh;
      }
      resume('old');
      await expect(stale).rejects.toThrow(/superseded/i);
      if (order === 'first') {
        accept('new');
        await fresh;
      }
      await vi.advanceTimersByTimeAsync(20);
      expect(sendResourceUpdated).not.toHaveBeenCalled();
      assertCurrentAuthority.mockRejectedValueOnce(new Error('unavailable'));
      await expect(subscriptions.subscribe(uri)).rejects.toThrow('unavailable');
      current = 'next';
      await vi.advanceTimersByTimeAsync(20);
      expect(sendResourceUpdated).toHaveBeenCalledTimes(2);
      expect(sendResourceUpdated).toHaveBeenCalledWith({ uri });
      expect(sendResourceUpdated).toHaveBeenCalledWith({ uri: other });
    } finally {
      resume('old');
      subscriptions.dispose();
      vi.useRealTimers();
    }
  });

  it('rejects unknown resources before allocating a polling timer', async () => {
    const server = { sendResourceUpdated: vi.fn() } as unknown as Server;
    const catalog = {
      has: () => false,
      fingerprint: vi.fn(),
    } as unknown as McpResourceCatalog;
    const subscriptions = new McpResourceSubscriptions(server, catalog, 10);

    await expect(subscriptions.subscribe('folderforge://unknown')).rejects.toThrow(/unknown resource/i);
    subscriptions.dispose();
  });
});

function workspaceFixture() {
  const parent = mkdtempSync(join(tmpdir(), 'ff-resource-project-binding-'));
  const a = join(parent, 'project-a');
  const b = join(parent, 'project-b');
  mkdirSync(a);
  mkdirSync(b);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: a });
  const config = defaultConfig(a);
  config.workspace.allowedDirectories = [parent];
  const container = new Container(config);
  container.workspace.activate(b);
  container.workspace.setCurrent(a);
  const principal = withExecutionContext({ id: 'credential:resources', role: 'agent', authMode: 'token' }, a);
  const catalog = new McpResourceCatalog(container, container.mcpTasks, principal);
  return { parent, a, b, container, catalog };
}

const statusUri = 'folderforge://workspace/status';

describe('Workspace status registry metadata', () => {
  function fixture() {
    // No tool dispatch, transport, or workspace filesystem access.
    const container = {
      workspace: { getActive: () => null, list: () => [] },
      config: { workspace: { allowedDirectories: [] } },
      policy: { getMode: () => 'readonly', secret: { redactValue: (value: unknown) => value } },
    } as unknown as Container;
    const registry = new ToolRegistry(container);
    container.registry = registry;
    const catalog = new McpResourceCatalog(container, container.mcpTasks, {
      id: 'fixture', role: 'agent', authMode: 'stdio',
    });
    const register = (name: string, audience: 'agent' | 'admin') => registry.register(defineTool({
      name, audience, description: 'Fixture', group: 'fixture', inputSchema: { type: 'object' },
      mutates: false, handler: async () => { throw new Error('Metadata only'); },
    }));
    const counts = async () => {
      const item = (await catalog.read(statusUri)).contents[0];
      if (!item || !('text' in item)) throw new Error('Expected workspace JSON');
      return JSON.parse(item.text).tools;
    };
    return { registry, catalog, register, counts };
  }

  it('counts only agent definitions in both routed and full registry totals', async () => {
    const { registry, register, counts } = fixture();
    register('first', 'agent');
    register('second', 'agent');
    register('operator', 'admin');
    expect(await counts()).toEqual({ active: 2, total: 2 });
    registry.setActive(['first', 'operator']);
    expect(await counts()).toEqual({ active: 1, total: 2 });
    registry.setActive(['operator']);
    expect(await counts()).toEqual({ active: 0, total: 2 });
    expect(registry.listAll()).toHaveLength(3);
  });

  it('does not change the workspace fingerprint on admin-only catalog changes', async () => {
    const { registry, catalog, register, counts } = fixture();
    register('first', 'agent');
    const before = await catalog.fingerprint(statusUri);
    register('operator', 'admin');
    expect(await catalog.fingerprint(statusUri)).toBe(before);
    registry.setActive(['first']);
    register('second', 'agent');
    expect(await counts()).toEqual({ active: 1, total: 2 });
    const changed = await catalog.fingerprint(statusUri);
    expect(changed).not.toBe(before);
    registry.unregisterWhere(tool => tool.audience === 'admin');
    expect(await catalog.fingerprint(statusUri)).toBe(changed);
  });
});

async function activeName(catalog: McpResourceCatalog): Promise<string> {
  const { contents } = await catalog.read(statusUri);
  const content = contents[0];
  if (!content || !('text' in content)) throw new Error('Expected JSON resource text');
  return JSON.parse(content.text).current.name;
}

describe('Git status resource', () => {
  it('withholds path and Git diagnostics while preserving authority errors', async () => {
    const f = workspaceFixture();
    const uri = 'folderforge://git/status';
    const principal = { id: 'fixture', role: 'agent' as const, authMode: 'stdio' as const };
    const local = new McpResourceCatalog(f.container, f.container.mcpTasks, principal);
    const root = vi.spyOn(f.container, 'projectRoot');
    const open = vi.mocked(simpleGit);
    const unavailable = /^GIT_STATUS_UNAVAILABLE$/;
    try {
      root.mockReturnValueOnce(join(f.a, 'absent-fixture'));
      await expect.soft(local.read(uri)).rejects.toThrow(unavailable);
      open.mockImplementationOnce(() => { throw new Error('fixture setup details'); });
      await expect.soft(f.catalog.read(uri)).rejects.toThrow(unavailable);
      open.mockReturnValueOnce({
        raw: async () => realpathSync.native(f.a) + '\n',
        status: async () => { throw new Error('fixture command details'); },
      } as unknown as ReturnType<typeof simpleGit>);
      await expect.soft(f.catalog.fingerprint(uri)).rejects.toThrow(unavailable);
      const denied = new McpResourceCatalog(f.container, f.container.mcpTasks, principal, async () => {
        throw new Error('WORKSPACE_BINDING_STALE');
      });
      await expect(denied.read(uri)).rejects.toThrow(/^WORKSPACE_BINDING_STALE$/);
      expect(() => f.container.workspace.setCurrent(f.b)).not.toThrow();
    } finally {
      root.mockRestore();
      open.mockReset();
      rmSync(f.parent, { recursive: true, force: true });
    }
  });

  it('requires the exact workspace as Git root before collecting status metadata', async () => {
    const f = workspaceFixture();
    const uri = 'folderforge://git/status';
    const status = vi.fn(async (): Promise<unknown> => { throw new Error('Unexpected metadata read'); });
    const raw = vi.fn(async () => f.parent + '\n');
    // Only a synthetic root observation is supplied. No parent repository is consulted.
    const open = vi.mocked(simpleGit).mockReturnValue({
      raw, status,
    } as unknown as ReturnType<typeof simpleGit>);
    try {
      await expect(f.catalog.read(uri)).rejects.toThrow('GIT_STATUS_REQUIRES_WORKSPACE_ROOT');
      raw.mockResolvedValueOnce(f.a + ' \n');
      await expect(f.catalog.fingerprint(uri)).rejects.toThrow('GIT_STATUS_REQUIRES_WORKSPACE_ROOT');
      raw.mockRejectedValueOnce(new Error('No worktree'));
      await expect(f.catalog.read(uri)).rejects.toThrow('GIT_STATUS_REQUIRES_WORKSPACE_ROOT');
      expect(status).not.toHaveBeenCalled();
      expect(raw).toHaveBeenCalledWith(['rev-parse', '--show-toplevel']);
      // A stale second observation must also suppress delivery.
      raw.mockResolvedValueOnce(realpathSync.native(f.a) + '\n');
      status.mockResolvedValueOnce({});
      await expect(f.catalog.read(uri)).rejects.toThrow('GIT_STATUS_REQUIRES_WORKSPACE_ROOT');
      expect(status).toHaveBeenCalledExactlyOnceWith(['--', '.']);
      open.mockReset();
      // A real Git root still works after all refusals and has released its pin.
      const item = (await f.catalog.read(uri)).contents[0];
      if (!item || !('text' in item)) throw new Error('Expected Git status JSON');
      expect(JSON.parse(item.text).branch).toBe('main');
      expect(() => f.container.workspace.setCurrent(f.b)).not.toThrow();
    } finally {
      open.mockReset();
      rmSync(f.parent, { recursive: true, force: true });
    }
  });

  it.each([1, 201])('tracks rename destinations and bounds %i staged rename pairs', async (count) => {
    const f = workspaceFixture();
    const uri = 'folderforge://git/status';
    const git = (...args: string[]) => execFileSync('git', args, { cwd: f.a });
    const read = async () => {
      const item = (await f.catalog.read(uri)).contents[0];
      if (!item || !('text' in item)) throw new Error('Expected Git status JSON');
      return JSON.parse(item.text);
    };
    try {
      writeFileSync(join(f.a, '.git', 'info', 'exclude'), '/*\n!/draft/\n!/first/\n!/second/\n');
      git('config', 'status.renames', 'true');
      mkdirSync(join(f.a, 'draft'));
      const names = Array.from({ length: count }, (_, i) => String(i).padStart(3, '0') + '.svg');
      for (const name of names) writeFileSync(join(f.a, 'draft', name), '<svg id="' + name + '"/>');
      git('add', '--', 'draft');
      git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
        '-c', 'commit.gpgSign=false', 'commit', '-qm', 'staged rename fixture');
      const pairs = (dir: string) => names.slice(0, 200).map(name => ({
        from: 'draft/' + name, to: dir + '/' + name,
      }));

      git('mv', 'draft', 'first');
      const before = await f.catalog.fingerprint(uri);
      const first = await read();
      git('mv', 'first', 'second');
      expect(await f.catalog.fingerprint(uri)).not.toBe(before);
      expect(first).toMatchObject({ clean: false, renamed: pairs('first'), truncated: count > 200 });
      expect(await read()).toMatchObject({ clean: false, renamed: pairs('second'), truncated: count > 200 });
    } finally {
      rmSync(f.parent, { recursive: true, force: true });
    }
  });

  it('marks truncation when a changed-path category exceeds its display limit', async () => {
    const f = workspaceFixture();
    const read = async () => {
      const { contents } = await f.catalog.read('folderforge://git/status');
      const item = contents[0];
      if (!item || !('text' in item)) throw new Error('Expected Git status JSON');
      return JSON.parse(item.text);
    };
    try {
      // Only count the disposable source files, not runtime fixture state.
      writeFileSync(join(f.a, '.git', 'info', 'exclude'), '/*\n!/revision-*.svg\n');
      const names = Array.from({ length: 201 }, (_, i) => `revision-${String(i).padStart(3, '0')}.svg`);
      for (const name of names.slice(0, 200)) writeFileSync(join(f.a, name), '<svg/>');
      expect(await read()).toMatchObject({ notAdded: names.slice(0, 200), truncated: false });

      writeFileSync(join(f.a, names[200]!), '<svg/>');
      expect.soft(await read()).toMatchObject({ notAdded: names.slice(0, 200), truncated: true });

      // More than 200 files in total, but neither category omits any paths.
      execFileSync('git', ['add', '--', ...names.slice(0, 100)], { cwd: f.a });
      expect(await read()).toMatchObject({
        staged: names.slice(0, 100), notAdded: names.slice(100), truncated: false,
      });
    } finally {
      rmSync(f.parent, { recursive: true, force: true });
    }
  });
});

describe('Project-bound MCP resource authority', () => {
  it('refuses reading and fingerprinting mutable state after the authenticated project changes', async () => {
    const f = workspaceFixture();
    try {
      expect(await activeName(f.catalog)).toBe('project-a');
      f.container.workspace.setCurrent(f.b);
      await expect(f.catalog.read(statusUri)).rejects.toThrow(/WORKSPACE_PRINCIPAL_SCOPE_MISMATCH/);
      await expect(f.catalog.fingerprint(statusUri)).rejects.toThrow(/WORKSPACE_PRINCIPAL_SCOPE_MISMATCH/);
      // The local, unscoped catalog retains its multi-project behavior.
      const local = new McpResourceCatalog(f.container, f.container.mcpTasks, { id: 'local', role: 'agent', authMode: 'stdio' });
      expect(await activeName(local)).toBe('project-b');
      f.container.workspace.setCurrent(f.a);
      expect(await activeName(f.catalog)).toBe('project-a');
    } finally {
      rmSync(f.parent, { recursive: true, force: true });
    }
  });

  it('pins the selected project only for the lifetime of a finite asynchronous resource read', async () => {
    const f = workspaceFixture();
    try {
      const read = f.catalog.read('folderforge://git/status');
      // Workspace transition must be rejected while Git status is in flight.
      try {
        expect(() => f.container.workspace.setCurrent(f.b)).toThrow(/WORKSPACE_CONTEXT_BUSY/);
      } finally {
        expect(JSON.stringify(await read)).toContain('main');
      }
      expect(() => f.container.workspace.setCurrent(f.b)).not.toThrow();
    } finally {
      rmSync(f.parent, { recursive: true, force: true });
    }
  });

  it('suppresses stale project notifications without pinning an idle SSE subscription', async () => {
    const f = workspaceFixture();
    const sendResourceUpdated = vi.fn(async () => undefined);
    const server = { sendResourceUpdated } as unknown as Server;
    const subscriptions = new McpResourceSubscriptions(server, f.catalog, 10);
    vi.useFakeTimers();
    try {
      await subscriptions.subscribe(statusUri);
      // Idle subscriptions may not prevent legitimate owner selection changes.
      expect(() => f.container.workspace.setCurrent(f.b)).not.toThrow();
      await vi.advanceTimersByTimeAsync(30);
      expect(sendResourceUpdated).not.toHaveBeenCalled();
      f.container.workspace.setCurrent(f.a);
      f.container.workspace.deactivate(f.b);
      await vi.advanceTimersByTimeAsync(30);
      expect(sendResourceUpdated).toHaveBeenCalledWith({ uri: statusUri });
    } finally {
      subscriptions.dispose();
      vi.useRealTimers();
      rmSync(f.parent, { recursive: true, force: true });
    }
  });
});

describe('Managed process resource', () => {
  const uri = 'folderforge://processes';
  const session = (sessionId: string) => ({
    sessionId, status: 'killed' as const, exitCode: null, command: 'dev token=fixture-only',
    cwd: 'fixture', startedAt: 200, pid: 42,
  });

  it('notifies when the supervisor exit is observed even if killed status never changes', async () => {
    const f = workspaceFixture();
    const row = session('request-only');
    vi.spyOn(f.container.processes, 'list').mockReturnValue([row]);
    let observed = false;
    vi.spyOn(f.container.processes, 'hasObservedExit').mockImplementation(id => id === row.sessionId && observed);
    const sendResourceUpdated = vi.fn(async () => undefined);
    const subscriptions = new McpResourceSubscriptions({ sendResourceUpdated } as unknown as Server, f.catalog, 10);
    vi.useFakeTimers();
    try {
      await subscriptions.subscribe(uri);
      await vi.advanceTimersByTimeAsync(20);
      expect(sendResourceUpdated).not.toHaveBeenCalled();
      observed = true;
      await vi.advanceTimersByTimeAsync(30);
      expect(sendResourceUpdated).toHaveBeenCalledExactlyOnceWith({ uri });
      expect(row).not.toHaveProperty('terminalObserved');
    } finally {
      subscriptions.dispose();
      vi.useRealTimers();
      rmSync(f.parent, { recursive: true, force: true });
    }
  });

  it('rechecks a changed observation at poll cadence until notification succeeds', async () => {
    const f = workspaceFixture();
    vi.spyOn(f.container.processes, 'list').mockReturnValue([session('retry')]);
    const observed = vi.spyOn(f.container.processes, 'hasObservedExit').mockReturnValue(false);
    const sendResourceUpdated = vi.fn(async () => undefined)
      .mockRejectedValueOnce(new Error('first send failed'))
      .mockRejectedValueOnce(new Error('second send failed'));
    const subscriptions = new McpResourceSubscriptions({ sendResourceUpdated } as unknown as Server, f.catalog, 10);
    vi.useFakeTimers();
    try {
      await subscriptions.subscribe(uri);
      observed.mockReturnValue(true);
      await vi.advanceTimersByTimeAsync(19);
      expect(sendResourceUpdated).toHaveBeenCalledExactlyOnceWith({ uri });
      f.container.workspace.setCurrent(f.b);
      await vi.advanceTimersByTimeAsync(20);
      expect(sendResourceUpdated).toHaveBeenCalledTimes(1);
      f.container.workspace.setCurrent(f.a);
      await vi.advanceTimersByTimeAsync(10);
      expect(sendResourceUpdated).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(31);
      expect(sendResourceUpdated).toHaveBeenCalledTimes(3);
    } finally {
      subscriptions.dispose();
      vi.useRealTimers();
      rmSync(f.parent, { recursive: true, force: true });
    }
  });

  it.each(['authority', 'send'])('isolates a new subscription with the same fingerprint during pending %s', async phase => {
    const f = workspaceFixture();
    vi.spyOn(f.container.processes, 'list').mockReturnValue([session('replacement')]);
    const observed = vi.spyOn(f.container.processes, 'hasObservedExit').mockReturnValue(false);
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const sendResourceUpdated = vi.fn(async (): Promise<void> => {});
    const subscriptions = new McpResourceSubscriptions({ sendResourceUpdated } as unknown as Server, f.catalog, 10);
    vi.useFakeTimers();
    try {
      await subscriptions.subscribe(uri);
      const delayed = phase === 'authority' ? vi.spyOn(f.catalog, 'assertCurrentAuthority') : sendResourceUpdated;
      delayed.mockReturnValueOnce(pending);
      observed.mockReturnValue(true);
      await vi.advanceTimersByTimeAsync(30);
      expect(delayed).toHaveBeenCalledTimes(1);
      subscriptions.unsubscribe(uri);
      observed.mockReturnValue(false);
      await subscriptions.subscribe(uri);
      finish();
      await vi.advanceTimersByTimeAsync(20);
      const alreadySent = phase === 'send' ? 1 : 0;
      expect(sendResourceUpdated).toHaveBeenCalledTimes(alreadySent);
      observed.mockReturnValue(true);
      await vi.advanceTimersByTimeAsync(20);
      expect(sendResourceUpdated).toHaveBeenCalledTimes(alreadySent + 1);
    } finally {
      finish();
      subscriptions.dispose();
      vi.useRealTimers();
      rmSync(f.parent, { recursive: true, force: true });
    }
  });

  it('reports only listed supervisors within the page and retains redaction and project checks', async () => {
    const f = workspaceFixture();
    const rows = Array.from({ length: 201 }, (_, i) => session('proc_' + i));
    vi.spyOn(f.container.processes, 'list').mockReturnValue(rows);
    const terminal = vi.spyOn(f.container.processes, 'hasObservedExit').mockImplementation(id => id === 'proc_1');
    try {
      const item = (await f.catalog.read(uri)).contents[0];
      if (!item || !('text' in item)) throw new Error('Expected process JSON');
      const data = JSON.parse(item.text);
      expect(data).toHaveLength(200);
      expect(data[0]).toEqual({ ...rows[0], command: 'dev token= [REDACTED]', terminalObserved: false });
      expect(data[1]).toEqual({ ...rows[1], command: 'dev token= [REDACTED]', terminalObserved: true });
      expect(terminal.mock.calls).toEqual(rows.slice(0, 200).map(row => [row.sessionId]));
      f.container.workspace.setCurrent(f.b);
      await expect(f.catalog.read(uri)).rejects.toThrow(/WORKSPACE_PRINCIPAL_SCOPE_MISMATCH/);
      expect(terminal).toHaveBeenCalledTimes(200);
    } finally {
      rmSync(f.parent, { recursive: true, force: true });
    }
  });
});
