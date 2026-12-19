import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { defaultConfig, loadConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import { buildRegistry } from '../../src/tools/index.js';
import { spawnSync } from 'node:child_process';
import { quoteShellArg } from '../../src/core/shell.js';

describe('terminal tool diagnostics', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'folderforge-terminal-'));
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it.each(['token', 'oauth'] as const)('runs authorized %s trusted-host danger Fleet terminal and other tool calls while preserving hard denies', async (authMode) => {
    const parentConfig = defaultConfig(root);
    parentConfig.terminal.sandbox = { mode: 'process', requireInDanger: false };
    const parent = new Container(parentConfig);
    const { instance } = parent.fleet.create({
      projectPath: root, policyMode: 'danger', terminalExecution: 'trusted-host', authMode,
      ...(authMode === 'oauth' ? { oauth: {
        resource: 'https://mcp.example.com',
        issuer: 'https://tenant.example.com',
        scopes: ['folderforge:read', 'folderforge:write'],
        readScope: 'folderforge:read',
        writeScope: 'folderforge:write',
        clientRegistration: 'dcr' as const,
      } } : {}),
    });
    const config = loadConfig({ projectRoot: root, configPath: join(root, '.folderforge', 'fleet', `${instance.id}.yaml`) });
    const child = new Container(config);
    const registry = buildRegistry(child);
    const principal = {
      id: 'agent:fleet-test', role: 'agent' as const, authMode,
      ...(authMode === 'oauth' ? {
        scopes: ['folderforge:read', 'folderforge:write'],
        readScope: 'folderforge:read', writeScope: 'folderforge:write',
      } : {}),
    };
    for (let i = 0; i < 3; i++) {
      const result = await registry.call('shell_exec', { command: 'echo fleet-quota-ok' }, { principal });
      expect(result.ok, result.error).toBe(true);
    }
    try {
      for (let i = 0; i < 3; i++) {
        const result = await registry.call('process_start', { command: 'echo fleet-process-ok' }, { principal });
        expect(result.ok, result.error).toBe(true);
      }
    } finally {
      for (const session of child.processes.list()) {
        if (session.status === 'running') child.processes.kill(session.sessionId);
      }
    }
    for (let i = 0; i < 65; i++) {
      expect((await registry.call('workspace_status', {}, { principal })).ok).toBe(true);
    }
    const denied = await registry.call('shell_exec', { command: 'git push --force origin main' }, { principal });
    expect(denied.error).toMatch(/Blocked destructive command/i);
  });

  it('runs standalone trusted-host danger commands beyond the former call window', async () => {
    const config = defaultConfig(root);
    config.policy.defaultMode = 'danger';
    config.terminal.sandbox = { mode: 'process', requireInDanger: false };
    config.server.transport = 'http';
    config.server.http.auth = { mode: 'token' };
    config.server.http.token = 'standalone-runtime-test-token';
    config.server.http.requireAuth = true;
    const registry = buildRegistry(new Container(config));
    const principal = { id: 'agent:standalone', role: 'agent' as const, authMode: 'token' as const };
    for (let i = 0; i < 21; i++) {
      const result = await registry.call('shell_exec', { command: 'echo allowed' }, { principal });
      expect(result.ok, result.error).toBe(true);
    }
  });

  it('preserves a useful primary error and structured output on non-zero exit', async () => {
    const config = defaultConfig(root);
    config.policy.defaultMode = 'danger';
    config.terminal.sandbox = { mode: 'process', requireInDanger: false };
    const registry = buildRegistry(new Container(config));

    const script = join(root, 'exit-seven.cjs');
    writeFileSync(script, "console.error('diagnostic failure'); process.exit(7);\n");
    const command = [process.execPath, script]
      .map((value) => quoteShellArg(config.terminal.shell, value))
      .join(' ');
    const result = await registry.call('shell_exec', { command });

    expect(result.ok).toBe(false);
    expect(result.execution).toBe('failed');
    expect(result.error).toBe('Command exited with code 7.');
    expect(result.data).toMatchObject({
      exitCode: 7,
      stdout: '',
      stderr: expect.stringContaining('diagnostic failure'),
      risk: 'HIGH',
    });
  });

  it('reports a missing execution runtime as not_started instead of an unknown exit', async () => {
    const config = defaultConfig(root);
    config.policy.defaultMode = 'danger';
    config.terminal.sandbox = { mode: 'process', requireInDanger: false };
    config.terminal.shell = join(root, 'missing-shell') as typeof config.terminal.shell;
    const registry = buildRegistry(new Container(config));

    const result = await registry.call('shell_exec', { command: 'echo unreachable' });

    expect(result.ok).toBe(false);
    expect(result.execution).toBe('not_started');
    expect(result.error).toContain('Command was not started:');
    expect(result.error).not.toContain('code unknown');
    expect(result.data).toMatchObject({ exitCode: null });
  });

  it('reaps an orphaned grandchild when shell_exec hits its natural timeout', async () => {
    if (process.platform === 'win32') return; // POSIX group-kill proof
    const config = defaultConfig(root);
    config.policy.defaultMode = 'danger';
    config.terminal.sandbox = { mode: 'process', requireInDanger: false };
    const registry = buildRegistry(new Container(config));

    // Unique argv0 marker: the backgrounded sleep is the orphaned grandchild
    // that used to survive execa's direct-child-only timeout kill.
    const marker = `ff35x${Math.random().toString(36).slice(2, 10)}`;
    const started = Date.now();
    const result = await registry.call('shell_exec', {
      command: `exec -a ${marker} sleep 300 & wait`,
      timeoutMs: 500,
    });
    const elapsedMs = Date.now() - started;
    expect(result.ok).toBe(false);
    expect(result.execution).toBe('failed');
    expect(result.error).toBe('Command timed out after 500ms.');
    expect(elapsedMs).toBeLessThan(10_000); // pre-fix the orphan held the pipes ~300s
    const orphans = spawnSync('pgrep', ['-f', marker], { stdio: 'pipe' });
    expect(orphans.status).not.toBe(0); // the grandchild died with the group
  }, 20_000);
});
