import { afterEach, describe, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { defaultConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import {
  LOOPBACK_DASHBOARD_ADMIN_PRINCIPAL,
  LOOPBACK_HTTP_AGENT_PRINCIPAL,
} from '../../src/core/principal.js';
import { startDashboard } from '../../src/dashboard/server.js';
import { buildRegistry } from '../../src/tools/index.js';

interface DashboardHarness {
  root: string;
  container: Container;
  server: Server;
  baseUrl: string;
}

async function startHarness(): Promise<DashboardHarness> {
  const root = mkdtempSync(join(tmpdir(), 'folderforge-dashboard-admin-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'FolderForge Test'], { cwd: root });
  writeFileSync(join(root, 'tracked.txt'), 'before\n');
  execFileSync('git', ['add', 'tracked.txt'], { cwd: root });
  execFileSync('git', ['commit', '-m', 'initial'], { cwd: root });
  const config = defaultConfig(root);
  const container = new Container(config);
  const registry = buildRegistry(container);
  const server = startDashboard(container, registry, { host: '127.0.0.1', port: 0 });
  if (!server.listening) await once(server, 'listening');
  const address = server.address() as AddressInfo;
  return {
    root,
    container,
    server,
    baseUrl: `http://127.0.0.1:${address.port}`,
  };
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

describe('dashboard admin authorization plane', () => {
  const harnesses: DashboardHarness[] = [];

  afterEach(async () => {
    for (const harness of harnesses.splice(0)) {
      for (const process of harness.container.processes.list()) {
        if (process.status === 'running') harness.container.processes.kill(process.sessionId);
      }
      await closeServer(harness.server);
      rmSync(harness.root, { recursive: true, force: true });
    }
  });

  it.each(['/processes', '/mission-control'])('distinguishes requested and observed supervisor exit in %s', async (url) => {
    const root = mkdtempSync(join(tmpdir(), 'folderforge-dashboard-processes-'));
    // Exercise the real dashboard request listener without binding a port.
    const listen = vi.spyOn(Server.prototype, 'listen').mockReturnThis();
    try {
      const container = new Container(defaultConfig(root));
      const server = startDashboard(container, buildRegistry(container), { host: '127.0.0.1', port: 0 });
      const get = () => new Promise<unknown>((resolve, reject) => {
        server.emit('request', { method: 'GET', url, headers: {} }, {
          writeHead(status: number) {
            if (status !== 200) reject(new Error(`GET ${url}: ${status}`));
          },
          end(body: string) { resolve(JSON.parse(body)); },
        });
      });

      const base = { pid: 42, cwd: 'fixture', command: 'preview', startedAt: 100, exitCode: null };
      const rows = [
        { ...base, sessionId: 'pending', status: 'killed' as const },
        { ...base, sessionId: 'finished', status: 'exited' as const, exitCode: 0 },
        { ...base, sessionId: 'active', status: 'running' as const },
      ];
      vi.spyOn(container.processes, 'list').mockReturnValue(rows);
      const observed = new Set(['finished']);
      vi.spyOn(container.processes, 'hasObservedExit').mockImplementation(id => observed.has(id));
      for (const terminalObserved of [false, true]) {
        if (terminalObserved) observed.add('pending');
        const processes = [
          { ...rows[0], terminalObserved },
          { ...rows[1], terminalObserved: true },
          { ...rows[2], terminalObserved: false },
        ];
        const body = await get();
        if (url === '/processes') expect(body).toEqual({ processes });
        else expect(body).toMatchObject({
          // The mission snapshot still applies its existing redaction to keys ending in "code".
          processes: processes.map(row => ({ ...row, exitCode: '[REDACTED]' })),
          summary: { managedProcesses: 3, activeProcesses: 1 },
        });
      }
      for (const row of rows) expect(row).not.toHaveProperty('terminalObserved');
    } finally {
      listen.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reports missing isolation health in both snapshots and rejects unsafe discard', async () => {
    const harness = await startHarness();
    harnesses.push(harness);
    const isolation = harness.container.isolation.create('health-dashboard');
    execFileSync('git', ['worktree', 'remove', '--force', isolation.worktreeRoot], { cwd: harness.root });
    const statePath = join(harness.root, '.git', 'folderforge', 'isolations.json');
    const before = readFileSync(statePath);
    const branchHead = execFileSync('git', ['rev-parse', `refs/heads/${isolation.branch}`], { cwd: harness.root, encoding: 'utf8' }).trim();

    for (const endpoint of ['/isolations', '/mission-control']) {
      const response = await fetch(harness.baseUrl + endpoint);
      expect(response.status).toBe(200);
      const body = await response.json() as { isolations: Array<{ id: string; observedHealth?: string }> };
      expect(body.isolations[0]).toMatchObject({ id: isolation.id, observedHealth: 'missing_worktree' });
    }
    for (const prefix of ['/isolations', '/mission-control/isolations']) {
      const response = await fetch(`${harness.baseUrl}${prefix}/${encodeURIComponent(isolation.id)}/discard`, { method: 'POST' });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        ok: false,
        data: { code: 'ISOLATION_WORKTREE_MISSING' },
      });
    }
    expect(readFileSync(statePath)).toEqual(before);
    expect(execFileSync('git', ['rev-parse', `refs/heads/${isolation.branch}`], { cwd: harness.root, encoding: 'utf8' }).trim()).toBe(branchHead);
  });

  it('serves the local control plane and exposes workspace startup diagnostics', async () => {
    const harness = await startHarness();
    harnesses.push(harness);
    harness.container.workspaceStartupError = 'simulated activation failure';

    const page = await fetch(`${harness.baseUrl}/`, { redirect: 'manual' });
    expect(page.status).toBe(308);
    expect(page.headers.get('location')).toBe('/app/');

    const app = await fetch(`${harness.baseUrl}/app/`);
    expect(app.status).toBe(200);
    const html = await app.text();
    expect(html).toContain('Mission Control');

    const status = await fetch(`${harness.baseUrl}/status`);
    expect(status.status).toBe(200);
    const body = (await status.json()) as {
      workspace: { startupError: string | null };
    };
    expect(body.workspace.startupError).toBe('simulated activation failure');
  });

  it('resolves a distinct requester but rejects self-approval', async () => {
    const harness = await startHarness();
    harnesses.push(harness);

    const distinct = harness.container.policy.approvals.create(
      'file_delete',
      { path: 'a.txt' },
      'HIGH',
      'test',
      LOOPBACK_HTTP_AGENT_PRINCIPAL.id
    );
    const approvedResponse = await fetch(
      `${harness.baseUrl}/approvals/${distinct.id}/approve`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ scope: 'once' }),
      }
    );
    expect(approvedResponse.status).toBe(200);
    const approved = (await approvedResponse.json()) as {
      approval: { state: string; approverId: string };
    };
    expect(approved.approval.state).toBe('approved');
    expect(approved.approval.approverId).toBe(LOOPBACK_DASHBOARD_ADMIN_PRINCIPAL.id);

    const self = harness.container.policy.approvals.create(
      'file_delete',
      { path: 'b.txt' },
      'HIGH',
      'test',
      LOOPBACK_DASHBOARD_ADMIN_PRINCIPAL.id
    );
    const selfResponse = await fetch(
      `${harness.baseUrl}/approvals/${self.id}/approve`,
      { method: 'POST' }
    );
    expect(selfResponse.status).toBe(409);
    const selfBody = (await selfResponse.json()) as { error: string };
    expect(selfBody.error).toBe('self_approval');
    expect(harness.container.policy.approvals.get(self.id)?.state).toBe('pending');
  });

  it('changes runtime policy only through the dashboard admin endpoint', async () => {
    const harness = await startHarness();
    harnesses.push(harness);
    expect(harness.container.policy.getMode()).toBe('safe');

    const response = await fetch(`${harness.baseUrl}/policy/mode`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'dev' }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ mode: 'dev' });
    expect(harness.container.policy.getMode()).toBe('dev');

    const policyEvents = harness.container.audit
      .recent(20)
      .filter((event) => event.type === 'policy_change');
    expect(policyEvents).toHaveLength(1);
    expect(policyEvents[0]?.detail?.actorId).toBe(LOOPBACK_DASHBOARD_ADMIN_PRINCIPAL.id);
  });
  it('creates, lists, and revokes Workspace Capsules through the admin plane', async () => {
    const harness = await startHarness();
    harnesses.push(harness);

    const createdResponse = await fetch(`${harness.baseUrl}/capsules`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        principalId: 'credential:agent-a',
        sessionId: 'session:a',
        profile: 'develop',
        ttlMs: 60_000,
      }),
    });
    expect(createdResponse.status).toBe(201);
    const created = (await createdResponse.json()) as { capsule: { id: string; profile: string } };
    expect(created.capsule.profile).toBe('develop');

    const listResponse = await fetch(`${harness.baseUrl}/capsules`);
    expect(listResponse.status).toBe(200);
    const list = (await listResponse.json()) as { active: number; capsules: Array<{ id: string }> };
    expect(list.active).toBe(1);
    expect(list.capsules.map((item) => item.id)).toContain(created.capsule.id);

    const revokedResponse = await fetch(
      `${harness.baseUrl}/capsules/${created.capsule.id}/revoke`,
      { method: 'POST' },
    );
    expect(revokedResponse.status).toBe(200);
    const revoked = (await revokedResponse.json()) as { capsule: { revokedBy: string } };
    expect(revoked.capsule.revokedBy).toBe(LOOPBACK_DASHBOARD_ADMIN_PRINCIPAL.id);

    const policyEvents = harness.container.audit
      .recent(20)
      .filter((event) => event.type === 'policy_change');
    expect(policyEvents.map((event) => event.summary)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^capsule_created:/),
        expect.stringMatching(/^capsule_revoked:/),
      ]),
    );
  });

  it('freezes writes while preserving exact dashboard containment actions', async () => {
    const harness = await startHarness();
    harnesses.push(harness);

    const command = `${JSON.stringify(process.execPath)} -e ${JSON.stringify('setInterval(() => {}, 1000)')}`;
    const managed = harness.container.processes.start(
      command,
      harness.root,
      harness.container.config.terminal.shell,
    );
    let verification = harness.container.verifications.create({
      principal: { id: 'credential:verification-owner', role: 'agent', taskId: 'wf_dashboard' },
      packageManager: 'npm',
      requested: ['test'],
      commands: { test: 'npm test' },
      stopOnFailure: true,
    });
    verification.results[0]!.status = 'passed';
    verification.results[0]!.passed = true;
    verification.results[0]!.exitCode = 0;
    verification = harness.container.verifications.finish(verification, 'completed');

    const initial = await fetch(`${harness.baseUrl}/mission-control`);
    expect(initial.status).toBe(200);
    const initialBody = (await initial.json()) as {
      summary: { activeProcesses: number; verificationRuns: number; verificationIssues: number };
      control: { writeFreeze: boolean };
      verifications: Array<{ id: string; overall: string }>;
    };
    expect(initialBody.control.writeFreeze).toBe(false);
    expect(initialBody.summary.activeProcesses).toBe(1);
    expect(initialBody.summary.verificationRuns).toBe(1);
    expect(initialBody.summary.verificationIssues).toBe(0);
    expect(initialBody.verifications).toContainEqual(
      expect.objectContaining({ id: verification.id, overall: 'passed' }),
    );

    const freeze = await fetch(`${harness.baseUrl}/mission-control/write-freeze`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    expect(freeze.status).toBe(200);
    expect(await freeze.json()).toMatchObject({
      control: { writeFreeze: true, effectivePolicyMode: 'readonly' },
    });

    const blockedMutation = await fetch(`${harness.baseUrl}/isolations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ taskId: 'blocked-by-freeze' }),
    });
    expect(blockedMutation.status).toBe(409);
    expect(JSON.stringify(await blockedMutation.json())).toMatch(/readonly/i);

    const blockedMode = await fetch(`${harness.baseUrl}/policy/mode`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'dev' }),
    });
    expect(blockedMode.status).toBe(409);

    const stopped = await fetch(
      `${harness.baseUrl}/mission-control/processes/${managed.sessionId}/stop`,
      { method: 'POST' },
    );
    expect(stopped.status).toBe(200);
    expect(await stopped.json()).toMatchObject({
      ok: true,
      data: { sessionId: managed.sessionId, status: 'killed' },
    });

    const unfreeze = await fetch(`${harness.baseUrl}/mission-control/write-freeze`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    expect(unfreeze.status).toBe(200);
    expect(await unfreeze.json()).toMatchObject({
      control: { writeFreeze: false, effectivePolicyMode: 'safe' },
    });
  });

  it('creates, reviews, applies, rolls back, and discards a managed isolation through the dashboard', async () => {
    const harness = await startHarness();
    harnesses.push(harness);

    const createdResponse = await fetch(`${harness.baseUrl}/isolations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ taskId: 'dashboard-task' }),
    });
    expect(createdResponse.status).toBe(201);
    const created = (await createdResponse.json()) as {
      data: { isolation: { id: string; worktreeRoot: string } };
    };
    const isolation = created.data.isolation;
    writeFileSync(join(isolation.worktreeRoot, 'tracked.txt'), 'after\n');

    const diffResponse = await fetch(
      `${harness.baseUrl}/isolations/${isolation.id}/diff`,
    );
    expect(diffResponse.status).toBe(200);
    const diff = (await diffResponse.json()) as { diff: string };
    expect(diff.diff).toContain('after');

    const appliedResponse = await fetch(
      `${harness.baseUrl}/isolations/${isolation.id}/apply`,
      { method: 'POST' },
    );
    expect(appliedResponse.status).toBe(200);
    expect(readFileSync(join(harness.root, 'tracked.txt'), 'utf8')).toBe('after\n');

    const rollbackResponse = await fetch(
      `${harness.baseUrl}/isolations/${isolation.id}/rollback`,
      { method: 'POST' },
    );
    expect(rollbackResponse.status).toBe(200);
    expect(readFileSync(join(harness.root, 'tracked.txt'), 'utf8')).toBe('before\n');

    const blockedDiscard = await fetch(
      `${harness.baseUrl}/isolations/${isolation.id}/discard`,
      { method: 'POST' },
    );
    expect(blockedDiscard.status).toBe(409);
    expect(readFileSync(join(isolation.worktreeRoot, 'tracked.txt'), 'utf8')).toBe('after\n');
    // The rollback changed only source; clean disposable task edits explicitly.
    execFileSync('git', ['checkout', '--', 'tracked.txt'], { cwd: isolation.worktreeRoot });

    const discardedResponse = await fetch(
      `${harness.baseUrl}/isolations/${isolation.id}/discard`,
      { method: 'POST' },
    );
    expect(discardedResponse.status).toBe(200);
    const discarded = (await discardedResponse.json()) as {
      data: { isolation: { state: string } };
    };
    expect(discarded.data.isolation.state).toBe('discarded');

    const resolved = harness.container.audit
      .recent(50)
      .filter((event) => event.type === 'approval_resolved');
    expect(resolved.length).toBeGreaterThanOrEqual(3);
  });

});
