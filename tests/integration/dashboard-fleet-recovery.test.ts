import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { startDashboard } from '../../src/dashboard/server.js';
import type { FleetInstance } from '../../src/provisioner/fleet-manager.js';
import { defaultConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import { buildRegistry } from '../../src/tools/index.js';

async function dashboard(signed = true) {
  const root = mkdtempSync(join(tmpdir(), 'ff-dashboard-recover-'));
  const config = defaultConfig(root);
  config.policy.defaultMode = 'dev';
  const container = new Container(config);
  const bearer = 'test-dashboard-recover-owner';
  const server = startDashboard(container, buildRegistry(container), {
    host: '127.0.0.1', port: 0, ...(signed ? { requireAuth: true, token: bearer } : {}),
  });
  if (!server.listening) await once(server, 'listening');
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const { instance } = container.fleet.create({ projectPath: root });
  const recover = vi.fn<(id: string, expectedPort: number) => FleetInstance>();
  // Stub only the new transaction boundary to test the real HTTP route.
  // Legacy persisted evidence/ownership must be proven separately end-to-end.
  Object.defineProperty(container.fleet, 'recoverRuntime', { value: recover });
  const post = async (body: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(base + '/fleet/' + instance.id + '/recover', {
      method: 'POST', body: JSON.stringify(body),
      headers: { origin: base, 'content-type': 'application/json',
        ...(signed ? { authorization: 'Bearer ' + bearer } : {}), ...headers },
    });
    return { status: response.status, headers: response.headers, body: await response.json() };
  };
  return { container, instance, recover, post, inventory: () =>
    readFileSync(join(root, '.folderforge', 'fleet.json'), 'utf8'),
  async close() {
    await new Promise<void>((done, fail) => server.close(error => error ? fail(error) : done()));
    rmSync(root, { recursive: true, force: true });
  } };
}

it('dispatches a signed recovery only for the requested Fleet and strips OpenAI credentials from the response', async () => {
  const h = await dashboard();
  try {
    const privateKey = 'fixture-private-key';
    const privateKeyFile = '/private/fixture-key-file';
    const tunnelId = 'tunnel_0123456789abcdef0123456789abcdef';
    h.recover.mockReturnValue({
      ...h.instance,
      openAiTunnel: { tunnelId, apiKey: privateKey, apiKeyFile: privateKeyFile,
        apiKeyEnv: 'FF_FIXTURE', oauth: false, state: 'stopped', updatedAt: h.instance.updatedAt },
    });
    const res = await h.post({ expectedPort: h.instance.port });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.body).toMatchObject({ ok: true, data: { id: h.instance.id, port: h.instance.port,
      openAiTunnel: { tunnelId, state: 'stopped' } } });
    expect(JSON.stringify(res.body)).not.toContain(privateKey);
    expect(JSON.stringify(res.body)).not.toContain(privateKeyFile);
    expect(h.recover).toHaveBeenCalledExactlyOnceWith(h.instance.id, h.instance.port);
  } finally { await h.close(); }
});

it('requires a signed local owner, same origin, strict expectedPort and no active write freeze', async () => {
  const unsigned = await dashboard(false);
  try {
    expect((await unsigned.post({ expectedPort: unsigned.instance.port })).status).toBe(403);
    expect(unsigned.recover).not.toHaveBeenCalled();
  } finally { await unsigned.close(); }
  const h = await dashboard();
  try {
    const request = { expectedPort: h.instance.port };
    const before = h.inventory();
    expect((await h.post(request, { origin: 'https://other.example' })).status).toBe(403);
    expect((await h.post(request, { 'content-type': 'text/plain' })).status).toBe(415);
    for (const body of [{}, { ...request, force: true }, { expectedPort: 1023 }, { expectedPort: '7410' }]) {
      expect((await h.post(body)).status).toBe(400);
    }
    h.container.missionControl.setWriteFreeze(true, 'fixture');
    expect(await h.post(request)).toMatchObject({ status: 409, body: { error: 'FLEET_WRITE_FROZEN' } });
    expect(h.recover).not.toHaveBeenCalled();
    expect(h.inventory()).toBe(before);
  } finally { await h.close(); }
});

it('reports refusal or stale state as a redacted conflict without a second mutation attempt', async () => {
  const h = await dashboard();
  try {
    const before = h.inventory();
    const request = { expectedPort: h.instance.port };
    expect(await h.post({ expectedPort: h.instance.port + 1 }))
      .toMatchObject({ status: 409, body: { error: 'FLEET_PORT_CHANGED' } });
    expect(h.recover).not.toHaveBeenCalled();
    h.recover.mockImplementationOnce(() => { throw new Error('FLEET_RUNTIME_TEARDOWN_UNVERIFIED'); });
    expect(await h.post(request)).toMatchObject({ status: 409, body: { error: 'FLEET_RUNTIME_TEARDOWN_UNVERIFIED' } });
    h.recover.mockImplementationOnce(() => { throw new Error('FLEET_PORT_CHANGED'); });
    expect(await h.post(request)).toMatchObject({ status: 409, body: { error: 'FLEET_PORT_CHANGED' } });
    h.recover.mockImplementationOnce(() => { throw new Error('unexpected-fixture-private-key'); });
    const result = await h.post(request);
    expect(result).toMatchObject({ status: 409, body: { error: 'FLEET_RUNTIME_RECOVERY_UNAVAILABLE' } });
    expect(JSON.stringify(result.body)).not.toContain('unexpected-fixture-private-key');
    h.recover.mockImplementationOnce(() => { throw new Error('FLEET_RUNTIME_BOOT_WITNESS_RECORDED'); });
    expect(await h.post(request)).toMatchObject({ status: 409, body: {
      error: 'FLEET_RUNTIME_BOOT_WITNESS_RECORDED', message: expect.stringMatching(/next normal reboot/),
    } });
    expect(h.recover).toHaveBeenCalledTimes(4);
    expect(h.inventory()).toBe(before);
  } finally { await h.close(); }
});

it('does not dispatch recovery while a managed session or a Cloudflare mapping still references the target', async () => {
  const h = await dashboard();
  try {
    const request = { expectedPort: h.instance.port };
    const before = h.inventory();
    vi.spyOn(h.container.tunnels, 'list').mockReturnValueOnce([{
      id: 'q_fixture', kind: 'quick', state: 'stopped', targetPort: h.instance.port,
      targetUrl: 'http://127.0.0.1:' + h.instance.port, createdBy: 'fixture',
      createdAt: h.instance.createdAt, updatedAt: h.instance.updatedAt,
    }]);
    expect(await h.post(request)).toMatchObject({ status: 409, body: { error: 'FLEET_CLOUDFLARE_EXPOSURE_UNVERIFIED' } });
    vi.spyOn(h.container.processes, 'list').mockReturnValueOnce([{
      sessionId: 'fixture-session', command: '/fixture/' + h.instance.id + '.yaml',
      cwd: h.instance.projectPath, status: 'running', exitCode: null, startedAt: 0,
    }]);
    expect(await h.post(request)).toMatchObject({ status: 409, body: { error: 'FLEET_RUNTIME_TEARDOWN_UNVERIFIED' } });
    expect(h.recover).not.toHaveBeenCalled();
    expect(h.inventory()).toBe(before);
  } finally { await h.close(); }
});
