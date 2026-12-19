import { afterEach, describe, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import { stoppedFleetPorts, withLoopbackListener } from '../fixtures/fleet-ports.js';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { defaultConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import { startDashboard } from '../../src/dashboard/server.js';
import { buildRegistry } from '../../src/tools/index.js';
import { FleetManager } from '../../src/provisioner/fleet-manager.js';

interface FleetHarness {
  root: string;
  container: Container;
  server: Server;
  baseUrl: string;
}

interface FleetInstanceView {
  id: string;
  state: string;
  authMode?: string;
  token?: string;
  apiKey?: string;
  credential?: string;
  kind?: 'token' | 'api-key';
  tokenSha256?: string;
}

interface FleetToolResult {
  ok?: boolean;
  data?: FleetInstanceView;
  error?: string;
}

async function startHarness(trustedHost = false, token?: string, prepare?: (root: string) => void): Promise<FleetHarness> {
  const root = mkdtempSync(join(tmpdir(), 'folderforge-dashboard-fleet-'));
  prepare?.(root);
  const config = defaultConfig(root);
  config.policy.defaultMode = 'dev';
  if (trustedHost) config.terminal.sandbox = { mode: 'process', requireInDanger: false };
  const container = new Container(config);
  const registry = buildRegistry(container);
  const server = startDashboard(container, registry, { host: '127.0.0.1', port: 0, ...(token ? { token, requireAuth: true } : {}) });
  if (!server.listening) await once(server, 'listening');
  const address = server.address() as AddressInfo;
  return { root, container, server, baseUrl: `http://127.0.0.1:${address.port}` };
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

async function postJson(url: string, body?: unknown): Promise<{ status: number; json: FleetToolResult }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, json: (await response.json()) as FleetToolResult };
}

describe('dashboard fleet endpoints', () => {
  const harnesses: FleetHarness[] = [];

  afterEach(async () => {
    for (const harness of harnesses.splice(0)) {
      for (const process of harness.container.processes.list()) {
        if (process.status === 'running') harness.container.processes.kill(process.sessionId);
      }
      await closeServer(harness.server);
      rmSync(harness.root, { recursive: true, force: true });
    }
  });

  it('lists, provisions, dedupes, and stops per-folder instances', async () => {
    const harness = await startHarness();
    harnesses.push(harness);

    const empty = await fetch(`${harness.baseUrl}/fleet`);
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual({ instances: [] });

    const created = await postJson(`${harness.baseUrl}/fleet`, { projectPath: harness.root });
    expect(created.status).toBe(201);
    expect(created.json.ok).toBe(true);
    const instance = created.json.data;
    expect(instance).toBeDefined();
    expect(instance?.id).toMatch(/^flt_/);
    expect(instance?.state).toBe('stopped');
    expect(typeof instance?.token).toBe('string');
    expect(String(instance?.token).length).toBeGreaterThan(20);
    expect(instance?.tokenSha256).toHaveLength(64);

    const listedResponse = await fetch(`${harness.baseUrl}/fleet`);
    const listed = (await listedResponse.json()) as { instances: FleetInstanceView[] };
    expect(listed.instances).toHaveLength(1);
    expect(listed.instances[0]?.id).toBe(instance?.id);
    // Raw tokens never appear in list responses; only the SHA-256 hash persists.
    expect(JSON.stringify(listed)).not.toContain(String(instance?.token));

    const duplicate = await postJson(`${harness.baseUrl}/fleet`, { projectPath: harness.root });
    expect(duplicate.status).toBe(409);
    expect(duplicate.json.ok).toBe(false);

    const invalid = await postJson(`${harness.baseUrl}/fleet`, {});
    expect(invalid.status).toBe(400);

    const stopped = await postJson(`${harness.baseUrl}/fleet/${instance?.id ?? ''}/stop`);
    expect(stopped.status).toBe(200);
    expect(stopped.json.ok).toBe(true);
    expect(stopped.json.data?.state).toBe('stopped');

    const missing = await postJson(`${harness.baseUrl}/fleet/flt_missing/stop`);
    expect(missing.status).toBe(409);
  });

  it('deletes a reloaded legacy Fleet through the signed Dashboard without a false stale writer', async () => {
    const token = 'dashboard-reloaded-delete-token';
    let id = '';
    let otherId = '';
    const [firstPort, secondPort] = await stoppedFleetPorts();
    const harness = await startHarness(false, token, root => {
      const project = join(root, 'reloaded-project');
      mkdirSync(project);
      writeFileSync(join(project, 'keep.txt'), 'source');
      const boot = new FleetManager(root);
      id = boot.create({ projectPath: project, port: firstPort }).instance.id;
      otherId = boot.create({ projectPath: root, port: secondPort }).instance.id;
      const path = join(root, '.folderforge', 'fleet.json');
      const raw = JSON.parse(readFileSync(path, 'utf8'));
      delete raw.instances[0].authMode;
      raw.instances[0].allowCriticalInDanger = true;
      writeFileSync(path, JSON.stringify(raw, null, 2));
    });
    harnesses.push(harness);
    const response = await fetch(`${harness.baseUrl}/fleet/${id}/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, origin: harness.baseUrl },
      body: JSON.stringify({ id, confirmation: 'DELETE FLEET' }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, deleted: [id], failed: [], remaining: [otherId] });
    expect(readFileSync(join(harness.root, 'reloaded-project', 'keep.txt'), 'utf8')).toBe('source');
    expect(new FleetManager(harness.root).list().map(instance => instance.id)).toEqual([otherId]);
  });

  it('deletes only the individually confirmed Fleet and preserves its project', async () => {
    const token = 'dashboard-single-delete-test-token';
    const harness = await startHarness(false, token);
    harnesses.push(harness);
    const project = join(harness.root, 'single-project');
    mkdirSync(project);
    const marker = join(project, 'keep.txt');
    writeFileSync(marker, 'keep project source');
    const [firstPort, secondPort] = await stoppedFleetPorts();
    const first = harness.container.fleet.create({ projectPath: project, port: firstPort }).instance;
    const second = harness.container.fleet.create({ projectPath: harness.root, port: secondPort }).instance;
    const request = (body: unknown, origin = harness.baseUrl, authorization = `Bearer ${token}`) =>
      fetch(`${harness.baseUrl}/fleet/${first.id}/delete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization, origin },
        body: JSON.stringify(body),
      });
    const confirmed = { id: first.id, confirmation: 'DELETE FLEET' };
    expect((await request({ ...confirmed, confirmation: 'delete' })).status).toBe(400);
    expect((await request({ ...confirmed, id: second.id })).status).toBe(400);
    expect((await request(confirmed, 'https://untrusted.example')).status).toBe(403);
    expect((await request(confirmed, harness.baseUrl, 'Bearer invalid')).status).toBe(401);
    harness.container.missionControl.setWriteFreeze(true, 'test-owner');
    expect((await request(confirmed)).status).toBe(409);
    harness.container.missionControl.setWriteFreeze(false, 'test-owner');
    expect(harness.container.fleet.list()).toHaveLength(2);
    const response = await request(confirmed);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, deleted: [first.id], failed: [], remaining: [second.id] });
    expect(harness.container.fleet.list().map(item => item.id)).toEqual([second.id]);
    expect(readFileSync(marker, 'utf8')).toBe('keep project source');
    expect(existsSync(join(harness.root, '.folderforge', 'fleet', `${first.id}.yaml`))).toBe(false);
    expect(existsSync(join(harness.root, '.folderforge', 'fleet', `${second.id}.yaml`))).toBe(true);
    expect((await request(confirmed)).status).toBe(409);
  });

  it('bulk deletes only a confirmed signed-owner inventory and preserves project files', async () => {
    const token = 'dashboard-bulk-delete-test-token';
    const harness = await startHarness(false, token);
    harnesses.push(harness);
    const project = join(harness.root, 'project');
    mkdirSync(project);
    const marker = join(project, 'keep.txt');
    writeFileSync(marker, 'keep project source');
    const [firstPort, secondPort] = await stoppedFleetPorts();
    const first = harness.container.fleet.create({ projectPath: project, port: firstPort }).instance;
    const second = harness.container.fleet.create({ projectPath: harness.root, port: secondPort }).instance;
    const ids = [first.id, second.id];
    const credentialFile = join(harness.root, '.folderforge', 'fleet', `${first.id}.openai-key`);
    writeFileSync(credentialFile, 'fixture-key', { mode: 0o600 });
    const request = (body: unknown, origin = harness.baseUrl, authorization = `Bearer ${token}`) =>
      fetch(`${harness.baseUrl}/fleet/delete-all`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization, origin },
        body: JSON.stringify(body),
      });
    expect((await request({ ids, confirmation: 'delete' })).status).toBe(400);
    expect((await request({ ids, confirmation: 'DELETE ALL FLEETS' }, 'https://untrusted.example')).status).toBe(403);
    expect((await request({ ids, confirmation: 'DELETE ALL FLEETS' }, harness.baseUrl, 'Bearer invalid')).status).toBe(401);
    expect((await request({ ids: [first.id], confirmation: 'DELETE ALL FLEETS' })).status).toBe(409);
    expect(harness.container.fleet.list()).toHaveLength(2);
    const deleted = await request({ ids, confirmation: 'DELETE ALL FLEETS' });
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toMatchObject({ ok: true, deleted: ids, failed: [], remaining: [] });
    expect(harness.container.fleet.list()).toEqual([]);
    expect(readFileSync(marker, 'utf8')).toBe('keep project source');
    expect(existsSync(credentialFile)).toBe(false);
    expect(existsSync(join(harness.root, '.folderforge', 'fleet', `${first.id}.yaml`))).toBe(false);
  });

  it('reports partial deletion and retains the unverified Fleet; write freeze refuses the batch', async () => {
    const token = 'dashboard-bulk-delete-test-token';
    const harness = await startHarness(false, token);
    harnesses.push(harness);
    const project = join(harness.root, 'project');
    mkdirSync(project);
    const [firstPort, secondPort] = await stoppedFleetPorts();
    const first = harness.container.fleet.create({ projectPath: project, port: firstPort }).instance;
    const second = harness.container.fleet.create({ projectPath: harness.root, port: secondPort }).instance;
    const request = () => fetch(`${harness.baseUrl}/fleet/delete-all`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, origin: harness.baseUrl },
      body: JSON.stringify({ ids: [first.id, second.id], confirmation: 'DELETE ALL FLEETS' }),
    });
    harness.container.missionControl.setWriteFreeze(true, 'test-owner');
    expect((await request()).status).toBe(409);
    expect(harness.container.fleet.list()).toHaveLength(2);
    harness.container.missionControl.setWriteFreeze(false, 'test-owner');
    const originalStop = harness.container.fleet.stopForTrustedHostTransition.bind(harness.container.fleet);
    vi.spyOn(harness.container.fleet, 'stopForTrustedHostTransition').mockImplementation(async id => {
      if (id === second.id) throw new Error('FLEET_PROFILE_STOP_UNVERIFIED');
      return originalStop(id);
    });
    const response = await request();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: false, deleted: [first.id], failed: [{ id: second.id, error: 'FLEET_PROFILE_STOP_UNVERIFIED' }],
      remaining: [second.id],
    });
    expect(harness.container.fleet.get(second.id).id).toBe(second.id);
    expect(existsSync(join(harness.root, '.folderforge', 'fleet', `${second.id}.yaml`))).toBe(true);
  });

  it('retains a stopped Fleet while another listener owns its loopback port', async () => {
    const token = 'dashboard-busy-port-fixture';
    const harness = await startHarness(false, token);
    harnesses.push(harness);
    await withLoopbackListener(async port => {
      const { instance } = harness.container.fleet.create({ projectPath: harness.root, port });
      const response = await fetch(`${harness.baseUrl}/fleet/delete-all`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, origin: harness.baseUrl },
        body: JSON.stringify({ ids: [instance.id], confirmation: 'DELETE ALL FLEETS' }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        ok: false, deleted: [], remaining: [instance.id],
        failed: [{ id: instance.id, error: 'Fleet listener or managed process may still be active; Fleet retained.' }],
      });
      expect(harness.container.fleet.get(instance.id).state).toBe('stopped');
      expect(existsSync(join(harness.root, '.folderforge', 'fleet', `${instance.id}.yaml`))).toBe(true);
    });
  });

  it('does not accept agent stop-first requests or delete a Fleet with unverified exposure', async () => {
    const token = 'dashboard-bulk-delete-test-token';
    const harness = await startHarness(false, token);
    harnesses.push(harness);
    const { instance } = harness.container.fleet.create({ projectPath: harness.root });
    harness.container.policy.setMode('danger');
    const toolResult = await buildRegistry(harness.container).call('provision_destroy', {
      id: instance.id, stopFirst: true,
    }, { principal: { id: 'agent:bulk-test', role: 'agent' } });
    expect(toolResult.ok).toBe(false);
    expect(toolResult.error).toBe('SIGNED_DASHBOARD_OPERATOR_REQUIRED');
    vi.spyOn(harness.container.tunnels, 'list').mockReturnValue([{
      id: 'tun_unverified', kind: 'quick', targetPort: instance.port,
      targetUrl: `http://127.0.0.1:${instance.port}`, state: 'stopped',
      createdBy: 'test', createdAt: instance.createdAt, updatedAt: instance.updatedAt,
    }]);
    const response = await fetch(`${harness.baseUrl}/fleet/delete-all`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, origin: harness.baseUrl },
      body: JSON.stringify({ ids: [instance.id], confirmation: 'DELETE ALL FLEETS' }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: false, deleted: [], failed: [{ id: instance.id, error: expect.stringContaining('teardown is not verified') }],
      remaining: [instance.id],
    });
  });

  it('denies single and bulk deletion in a tokenless dashboard even with explicit confirmation', async () => {
    const harness = await startHarness();
    harnesses.push(harness);
    const { instance } = harness.container.fleet.create({ projectPath: harness.root });
    const response = await postJson(`${harness.baseUrl}/fleet/delete-all`, {
      ids: [instance.id], confirmation: 'DELETE ALL FLEETS',
    });
    expect(response.status).toBe(403);
    const single = await postJson(`${harness.baseUrl}/fleet/${instance.id}/delete`, {
      id: instance.id, confirmation: 'DELETE FLEET',
    });
    expect(single.status).toBe(403);
    expect(harness.container.fleet.get(instance.id).id).toBe(instance.id);
  });

  it('toggles auto-restart through the governed route', async () => {
    const harness = await startHarness();
    harnesses.push(harness);
    const created = await postJson(`${harness.baseUrl}/fleet`, { projectPath: harness.root });
    const id = created.json.data?.id ?? '';

    const enabled = await postJson(`${harness.baseUrl}/fleet/${id}/auto-restart`, { enabled: true });
    expect(enabled.status).toBe(200);
    expect(enabled.json.ok).toBe(true);

    const listedResponse = await fetch(`${harness.baseUrl}/fleet`);
    const listed = (await listedResponse.json()) as {
      instances: Array<FleetInstanceView & { autoRestart?: boolean }>;
    };
    expect(listed.instances[0]?.autoRestart).toBe(true);

    const invalid = await postJson(`${harness.baseUrl}/fleet/${id}/auto-restart`, {});
    expect(invalid.status).toBe(400);
  });

  it('treats the legacy critical escape hatch as an ignored compatibility no-op', async () => {
    const harness = await startHarness();
    harnesses.push(harness);
    const created = await postJson(`${harness.baseUrl}/fleet`, { projectPath: harness.root });
    const id = created.json.data?.id ?? '';

    const legacyDev = await postJson(`${harness.baseUrl}/fleet/${id}/policy`, {
      policyMode: 'dev',
      allowCriticalInDanger: true,
    });
    expect(legacyDev.status).toBe(200);
    expect(legacyDev.json.ok).toBe(true);

    let listed = (await (await fetch(`${harness.baseUrl}/fleet`)).json()) as {
      instances: Array<FleetInstanceView & { allowCriticalInDanger?: boolean; policyMode?: string }>;
    };
    expect(listed.instances[0]?.policyMode).toBe('dev');
    expect(listed.instances[0]?.allowCriticalInDanger).toBeUndefined();

    const legacyDanger = await postJson(`${harness.baseUrl}/fleet/${id}/policy`, {
      policyMode: 'danger',
      allowCriticalInDanger: true,
    });
    expect(legacyDanger.status).toBe(200);
    expect(legacyDanger.json.ok).toBe(true);

    listed = (await (await fetch(`${harness.baseUrl}/fleet`)).json()) as {
      instances: Array<FleetInstanceView & { allowCriticalInDanger?: boolean; policyMode?: string }>;
    };
    expect(listed.instances[0]?.policyMode).toBe('danger');
    expect(listed.instances[0]?.allowCriticalInDanger).toBeUndefined();

    const demoted = await postJson(`${harness.baseUrl}/fleet/${id}/policy`, { policyMode: 'safe' });
    expect(demoted.status).toBe(200);
    listed = (await (await fetch(`${harness.baseUrl}/fleet`)).json()) as {
      instances: Array<FleetInstanceView & { allowCriticalInDanger?: boolean; policyMode?: string }>;
    };
    expect(listed.instances[0]?.policyMode).toBe('safe');
    expect(listed.instances[0]?.allowCriticalInDanger).toBeUndefined();
  });

  it('changes policy mode and rotates the token through governed routes', async () => {
    const harness = await startHarness();
    harnesses.push(harness);
    const created = await postJson(`${harness.baseUrl}/fleet`, { projectPath: harness.root });
    const id = created.json.data?.id ?? '';
    const firstToken = String(created.json.data?.token ?? '');

    const badPolicy = await postJson(`${harness.baseUrl}/fleet/${id}/policy`, { policyMode: 'nope' });
    expect(badPolicy.status).toBe(409);

    const policy = await postJson(`${harness.baseUrl}/fleet/${id}/policy`, { policyMode: 'safe' });
    expect(policy.status).toBe(200);
    expect(policy.json.ok).toBe(true);

    const listedResponse = await fetch(`${harness.baseUrl}/fleet`);
    const listed = (await listedResponse.json()) as {
      instances: Array<FleetInstanceView & { policyMode?: string }>;
    };
    expect(listed.instances[0]?.policyMode).toBe('safe');

    const rotated = await postJson(`${harness.baseUrl}/fleet/${id}/rotate-token`);
    expect(rotated.status).toBe(200);
    expect(rotated.json.ok).toBe(true);
    const newToken = String(rotated.json.data?.token ?? '');
    expect(newToken.length).toBeGreaterThan(20);
    expect(newToken).not.toBe(firstToken);

    const listedAfter = (await (await fetch(`${harness.baseUrl}/fleet`)).json()) as unknown;
    expect(JSON.stringify(listedAfter)).not.toContain(newToken);

    const missing = await postJson(`${harness.baseUrl}/fleet/flt_missing/rotate-token`);
    expect(missing.status).toBe(409);
  });

  it('provisions and reconfigures Fleet authentication modes through governed routes', async () => {
    const harness = await startHarness();
    harnesses.push(harness);
    const noAuthProject = join(harness.root, 'no-auth-project');
    const apiProject = join(harness.root, 'api-project');
    mkdirSync(noAuthProject);
    mkdirSync(apiProject);

    const noAuth = await postJson(`${harness.baseUrl}/fleet`, {
      projectPath: noAuthProject,
      authMode: 'none',
    });
    expect(noAuth.status).toBe(201);
    expect(noAuth.json.data?.authMode).toBe('none');
    expect(noAuth.json.data?.token).toBeUndefined();
    expect(noAuth.json.data?.tokenSha256).toBeUndefined();

    const apiCreated = await postJson(`${harness.baseUrl}/fleet`, {
      projectPath: apiProject,
      authMode: 'api-key',
    });
    expect(apiCreated.status).toBe(201);
    expect(apiCreated.json.data?.authMode).toBe('api-key');
    expect(apiCreated.json.data?.apiKey).toMatch(/^ffk_/);
    const apiId = apiCreated.json.data?.id ?? '';

    const changed = await postJson(`${harness.baseUrl}/fleet/${apiId}/auth`, { mode: 'token' });
    expect(changed.status).toBe(200);
    expect(changed.json.ok).toBe(true);
    expect(changed.json.data?.authMode).toBe('token');
    expect(changed.json.data?.token).toBeTruthy();

    const rotated = await postJson(`${harness.baseUrl}/fleet/${apiId}/rotate-credential`);
    expect(rotated.status).toBe(200);
    expect(rotated.json.data?.credential).toBeTruthy();
    expect(rotated.json.data?.kind).toBe('token');
  });

  it('fails closed on OpenAI tunnel start when the referenced control-plane key is not in Mission Control env', async () => {
    const harness = await startHarness();
    harnesses.push(harness);
    const created = await postJson(`${harness.baseUrl}/fleet`, { projectPath: harness.root });
    const id = created.json.data?.id ?? '';
    delete process.env.FOLDERFORGE_MISSING_DASHBOARD_TEST_KEY;

    const result = await postJson(`${harness.baseUrl}/fleet/${id}/openai-tunnel/start`, {
      tunnelId: 'tunnel_0123456789abcdef0123456789abcdef',
      apiKeyEnv: 'FOLDERFORGE_MISSING_DASHBOARD_TEST_KEY',
      oauth: false,
    });
    expect(result.status).toBe(409);
    expect(result.json.ok).toBe(false);
    expect(result.json.error).toMatch(/not set in the Mission Control process/);
  });

  it('browses and creates directories within the bounded browse point only', async () => {
    const harness = await startHarness();
    harnesses.push(harness);

    const browseRoot = await postJson(`${harness.baseUrl}/fs/browse`, {});
    expect(browseRoot.status).toBe(200);
    const rootBody = browseRoot.json as unknown as { path?: string };
    // defaultConfig scopes the workspace to the temp root, so browsing starts there.
    expect(rootBody.path).toBe(harness.root);

    const outside = await postJson(`${harness.baseUrl}/fs/browse`, { path: '/' });
    expect(outside.status).toBe(403);

    const made = await postJson(`${harness.baseUrl}/fs/mkdir`, { path: harness.root, name: 'fleet-pick-demo' });
    expect(made.status).toBe(200);
    expect(existsSync(join(harness.root, 'fleet-pick-demo'))).toBe(true);

    const badName = await postJson(`${harness.baseUrl}/fs/mkdir`, { path: harness.root, name: 'a/b' });
    expect(badName.status).toBe(400);
  });

  it('GET /fleet/:id/logs: 404 for unknown ids, 409 no_logs before the instance is started', async () => {
    const harness = await startHarness();
    harnesses.push(harness);

    const provisioned = await postJson(`${harness.baseUrl}/fleet`, {
      projectPath: harness.root,
      toolsPreset: 'vibe',
      policyMode: 'safe',
    });
    expect(provisioned.status).toBe(201);
    const id = (provisioned.json.data as { id: string }).id;

    const logs = await fetch(`${harness.baseUrl}/fleet/${encodeURIComponent(id)}/logs`);
    expect(logs.status).toBe(409);
    expect(((await logs.json()) as { error: string }).error).toBe('no_logs');

    const missing = await fetch(`${harness.baseUrl}/fleet/flt_missing/logs`);
    expect(missing.status).toBe(404);
  });
  it('requires host operator opt-in for Fleet trusted execution, and persists selection in the child config', async () => {
    const guarded = await startHarness();
    harnesses.push(guarded);
    const blocked = await postJson(`${guarded.baseUrl}/fleet`, {
      projectPath: guarded.root,
      policyMode: 'danger',
      authMode: 'token',
      terminalExecution: 'trusted-host',
    });
    expect(blocked.status).toBe(409);
    expect(blocked.json.error).toMatch(/host.*opt-in/i);

    const allowed = await startHarness(true);
    harnesses.push(allowed);
    const created = await postJson(`${allowed.baseUrl}/fleet`, {
      projectPath: allowed.root,
      policyMode: 'danger',
      authMode: 'token',
    });
    expect(created.status).toBe(201);
    const instance = created.json.data!;
    expect((instance as FleetInstanceView & { terminalExecution?: string }).terminalExecution).toBe('trusted-host');
    const configPath = join(allowed.root, '.folderforge', 'fleet', `${instance.id}.yaml`);
    expect(readFileSync(configPath, 'utf8')).toContain('requireInDanger: false');

    const sandbox = await postJson(`${allowed.baseUrl}/fleet/${instance.id}/terminal`, {
      terminalExecution: 'sandbox-required',
    });
    expect(sandbox.status).toBe(200);
    expect(readFileSync(configPath, 'utf8')).toContain('requireInDanger: true');

    const restore = await postJson(`${allowed.baseUrl}/fleet/${instance.id}/terminal`, {
      terminalExecution: 'trusted-host',
    });
    expect(restore.status).toBe(200);
    expect(readFileSync(configPath, 'utf8')).toContain('requireInDanger: false');

    const invalid = await postJson(`${allowed.baseUrl}/fleet/${instance.id}/terminal`, {
      terminalExecution: 'disable-everything',
    });
    expect(invalid.status).toBe(400);
    expect(readFileSync(configPath, 'utf8')).toContain('requireInDanger: false');

    mkdirSync(join(allowed.root, 'anon'));
    const noAuth = await postJson(`${allowed.baseUrl}/fleet`, {
      projectPath: join(allowed.root, 'anon'),
      policyMode: 'danger',
      authMode: 'none',
      terminalExecution: 'trusted-host',
    });
    expect(noAuth.status).toBe(409);
    expect(noAuth.json.error).toMatch(/requires authenticated/i);
  });

});
