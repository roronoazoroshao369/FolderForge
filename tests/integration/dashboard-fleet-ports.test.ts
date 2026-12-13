import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { MISSION_CONTROL_OPERATOR_ROLE } from '../../src/operator/mission-control.js';
import { startDashboard } from '../../src/dashboard/server.js';
import { FleetManager, type FleetInstance } from '../../src/provisioner/fleet-manager.js';
import { defaultConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import { buildRegistry } from '../../src/tools/index.js';
import { stoppedFleetPorts, withLoopbackListener } from '../fixtures/fleet-ports.js';

async function dashboard(signed = true) {
  const root = mkdtempSync(join(tmpdir(), 'ff-dashboard-ports-'));
  const config = defaultConfig(root);
  config.policy.defaultMode = 'dev';
  const container = new Container(config);
  const bearer = 'test-dashboard-port-owner';
  const server = startDashboard(container, buildRegistry(container), {
    host: '127.0.0.1', port: 0, ...(signed ? { requireAuth: true, token: bearer } : {}),
  });
  if (!server.listening) await once(server, 'listening');
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const post = async (route: string, body: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(base + '/fleet' + route, {
      method: 'POST', body: JSON.stringify(body),
      headers: { origin: base, 'content-type': 'application/json',
        ...(signed ? { authorization: 'Bearer ' + bearer } : {}), ...headers },
    });
    return { status: response.status, ...await response.json() as {
      error?: string; message?: string; available?: boolean; ok?: boolean;
      port?: number; data?: FleetInstance & { token?: string }; instances?: FleetInstance[];
    } };
  };
  const state = join(root, '.folderforge', 'fleet.json');
  const yaml = (id: string) => join(root, '.folderforge', 'fleet', id + '.yaml');
  return { container, root, state, yaml, post, async close() {
    await new Promise<void>((done, fail) => server.close(error => error ? fail(error) : done()));
    rmSync(root, { recursive: true, force: true });
  } };
}

describe('Dashboard signed Fleet port settings', () => {
  it('creates on an explicit port, checks and suggests, updates both files and survives a fresh manager', async () => {
    const h = await dashboard();
    try {
      const [first, second] = await stoppedFleetPorts();
      const create = await h.post('', { projectPath: h.root, port: first });
      expect(create).toMatchObject({ status: 201, data: { port: first } });
      const { id, token } = create.data!;
      const original = h.container.fleet.get(id);
      const before = readFileSync(h.yaml(id), 'utf8');
      expect(await h.post('/port/check', { port: first })).toMatchObject({ status: 200, available: false });
      expect(await h.post('/port/check', { port: first, id })).toMatchObject({ available: true });
      const suggestion = await h.post('/port/check', { id });
      expect(suggestion).toMatchObject({ status: 200, available: true, port: expect.any(Number) });
      expect(suggestion.port).not.toBe(first);
      const changed = await h.post('/' + id + '/port', { port: second, expectedPort: first });
      expect(changed).toMatchObject({ status: 200, ok: true, data: { id, port: second } });
      expect(JSON.stringify(changed)).not.toContain(token);
      expect(readFileSync(h.yaml(id), 'utf8')).toBe(before.replace('    port: ' + first, '    port: ' + second));
      expect(new FleetManager(h.root).get(id)).toEqual({ ...original, port: second, updatedAt: expect.any(String) });
      const stale = await h.post('/' + id + '/port', { port: first, expectedPort: first });
      expect(stale).toMatchObject({ status: 409, message: expect.stringMatching(/reload/i) });
      expect(h.container.fleet.get(id).port).toBe(second);
    } finally { await h.close(); }
  });

  it('refuses occupied ports for custom Create and Save without fallback; checks both TCP and stopped inventory', async () => {
    const h = await dashboard();
    try {
      await withLoopbackListener(async port => {
        expect(await h.post('', { projectPath: h.root, port })).toMatchObject({ status: 409, message: expect.stringMatching(/port/i) });
        expect(h.container.fleet.list()).toEqual([]);
        const [first, second] = await stoppedFleetPorts();
        const { instance } = h.container.fleet.create({ projectPath: h.root, port: first });
        expect(await h.post('/port/check', { port })).toMatchObject({ available: false });
        expect(await h.post('/' + instance.id + '/port', { port, expectedPort: first })).toMatchObject({ status: 409 });
        expect(h.container.fleet.get(instance.id).port).toBe(first);
        expect(await h.post('/port/check', { port: second })).toMatchObject({ available: true });
      });
    } finally { await h.close(); }
  });

  it('skips a retained Cloudflare target for suggestions and explains why it cannot be saved', async () => {
    const h = await dashboard();
    try {
      const [first] = await stoppedFleetPorts();
      const { instance } = h.container.fleet.create({ projectPath: h.root, port: first });
      const port = await h.container.fleet.availablePort();
      // Only the local tunnel inventory is simulated. Never call a provider.
      vi.spyOn(h.container.tunnels, 'list').mockReturnValue([{
        id: 'q_fixture', kind: 'quick', state: 'stopped', targetPort: port,
        targetUrl: 'http://127.0.0.1:' + port, createdBy: 'fixture',
        createdAt: instance.createdAt, updatedAt: instance.updatedAt,
      }]);
      const suggested = await h.post('/port/check', {});
      expect(suggested).toMatchObject({ status: 200, available: true });
      expect(suggested.port).not.toBe(port);
      expect(await h.post('/port/check', { port })).toMatchObject({ status: 200, available: false });
      expect(await h.post('/' + instance.id + '/port', { port, expectedPort: first }))
        .toMatchObject({ status: 409, message: expect.stringMatching(/cloudflare/i) });
      expect(h.container.fleet.get(instance.id).port).toBe(first);
      const projectPath = join(h.root, 'new-project');
      mkdirSync(projectPath);
      expect(await h.post('', { projectPath, port })).toMatchObject({ status: 409, error: 'FLEET_PORT_BUSY' });
      expect(h.container.fleet.list()).toHaveLength(1);
      const auto = await h.post('', { projectPath });
      expect(auto).toMatchObject({ status: 201, data: { port: expect.any(Number) } });
      expect(auto.data!.port).not.toBe(port);
    } finally { await h.close(); }
  });

  it.each(['freeze', 'cancel'])('rechecks %s during the asynchronous Create port reservation', async action => {
    const h = await dashboard();
    try {
      const [port] = await stoppedFleetPorts();
      const controller = new AbortController();
      // Pause only the first local inventory observation, not the real bind.
      vi.spyOn(h.container.tunnels, 'list').mockImplementationOnce(() => {
        queueMicrotask(() => {
          if (action === 'freeze') h.container.missionControl.setWriteFreeze(true, 'fixture');
          else controller.abort();
        });
        return [];
      });
      const reply = await buildRegistry(h.container).call('provision_create', { projectPath: h.root, port }, {
        principal: { id: 'fixture-owner', role: 'admin', roles: ['admin', MISSION_CONTROL_OPERATOR_ROLE] },
        signal: controller.signal,
      });
      expect(reply).toMatchObject({ ok: false,
        error: action === 'freeze' ? 'FLEET_WRITE_FROZEN' : 'FLEET_REQUEST_CANCELLED' });
      expect(h.container.fleet.list()).toEqual([]);
      expect(new FleetManager(h.root).list()).toEqual([]);
      expect(await h.container.fleet.checkPortAvailability(port)).toBe(true);
    } finally { await h.close(); }
  });

  it('rejects invalid input, missing preconditions, foreign origins, tokenless dashboards and write freezes', async () => {
    for (const signed of [true, false]) {
      const h = await dashboard(signed);
      try {
        const [first, second] = await stoppedFleetPorts();
        const { instance } = h.container.fleet.create({ projectPath: h.root, port: first });
        const route = '/' + instance.id + '/port';
        const change = { port: second, expectedPort: first };
        for (const [path, body] of [[route, change], ['/port/check', { port: second }], ['/reload', {}]] as const) {
          if (!signed) expect((await h.post(path, body)).status).toBe(403);
          expect((await h.post(path, body, { origin: 'https://other.example' })).status).toBe(403);
          if (signed) expect((await h.post(path, body, { 'content-type': 'text/plain' })).status).toBe(415);
        }
        if (signed) {
          for (const port of [0, 1023, 65536, 1024.5, '2345', false, null]) {
            expect((await h.post('', { projectPath: h.root, port })).status).toBe(400);
            expect((await h.post('/port/check', { port })).status).toBe(400);
            expect((await h.post(route, { ...change, port })).status).toBe(400);
          }
          expect((await h.post(route, { port: second })).status).toBe(400);
          expect((await h.post(route, { ...change, authMode: 'none' })).status).toBe(400);
          expect((await h.post('/reload', { force: true })).status).toBe(400);
          h.container.missionControl.setWriteFreeze(true, 'fixture');
          expect((await h.post(route, change)).status).toBe(409);
          expect((await h.post('/reload', {})).status).toBe(409);
        }
        expect(h.container.fleet.get(instance.id)).toEqual(instance);
      } finally { await h.close(); }
    }
  });

  it('reports stale inventory and reloads passively without replaying the refused edit', async () => {
    const h = await dashboard();
    try {
      const [first, second] = await stoppedFleetPorts();
      const { instance } = h.container.fleet.create({ projectPath: h.root, port: first });
      const peer = new FleetManager(h.root);
      peer.setAutoRestart(instance.id, true);
      const before = readFileSync(h.state, 'utf8');
      const route = '/' + instance.id + '/port';
      const body = { port: second, expectedPort: first };
      expect(await h.post(route, body)).toMatchObject({ status: 409, message: expect.stringMatching(/reload/i) });
      expect(await h.post('/reload', {})).toMatchObject({ status: 200, instances: [{ port: first, autoRestart: true }] });
      expect(readFileSync(h.state, 'utf8')).toBe(before);
      expect(await h.post(route, body)).toMatchObject({ status: 200, data: { port: second, autoRestart: true } });
    } finally { await h.close(); }
  });

  it('preserves API-key bytes through a port edit and refuses an ambiguous generated config', async () => {
    const h = await dashboard();
    try {
      const [first, second] = await stoppedFleetPorts();
      const { instance, apiKey } = h.container.fleet.create({ projectPath: h.root, port: first, authMode: 'api-key' });
      const route = '/' + instance.id + '/port';
      const before = readFileSync(h.yaml(instance.id), 'utf8');
      const saved = await h.post(route, { port: second, expectedPort: first });
      expect(saved).toMatchObject({ status: 200, data: { port: second } });
      expect(JSON.stringify(saved)).not.toContain(apiKey);
      const after = before.replace('    port: ' + first, '    port: ' + second);
      expect(readFileSync(h.yaml(instance.id), 'utf8')).toBe(after);
      writeFileSync(h.yaml(instance.id), after + '\n    port: ' + first);
      expect((await h.post(route, { port: first, expectedPort: second })).status).toBe(409);
      expect(new FleetManager(h.root).get(instance.id).port).toBe(second);
    } finally { await h.close(); }
  });

  it('retains prior OpenAI tunnel settings without treating stopped/failed as proof children exited', async () => {
    const h = await dashboard();
    try {
      const [first, second] = await stoppedFleetPorts();
      const { instance } = h.container.fleet.create({ projectPath: h.root, port: first });
      const keyFile = join(h.root, 'synthetic-private-file');
      writeFileSync(keyFile, 'synthetic-private', { mode: 0o600 });
      const beforeYaml = readFileSync(h.yaml(instance.id), 'utf8');
      for (const state of ['stopped', 'failed']) {
        const tunnel = { state, tunnelId: 'tunnel_' + 'a'.repeat(32), apiKeyEnv: 'TEST_ENV', oauth: false,
          apiKey: 'synthetic-private', apiKeyFile: keyFile, updatedAt: instance.updatedAt };
        const before = JSON.stringify({ schemaVersion: 1, instances: [{ ...instance, openAiTunnel: tunnel }] });
        writeFileSync(h.state, before);
        const reload = await h.post('/reload', {});
        expect(reload).toMatchObject({ status: 200, instances: [{ openAiTunnel: { tunnelId: tunnel.tunnelId } }] });
        expect(JSON.stringify(reload)).not.toContain('synthetic-private');
        const edit = await h.post('/' + instance.id + '/port', { port: second, expectedPort: first });
        expect(edit).toMatchObject({ status: 409, error: 'FLEET_TUNNEL_TEARDOWN_UNVERIFIED' });
        expect(JSON.stringify(edit)).not.toContain('synthetic-private');
        expect(readFileSync(h.state, 'utf8')).toBe(before);
        expect(readFileSync(h.yaml(instance.id), 'utf8')).toBe(beforeYaml);
        expect(readFileSync(keyFile, 'utf8')).toBe('synthetic-private');
      }
    } finally { await h.close(); }
  });

  it('does not move stopped records with lingering sessions, active or uncertain leases, or an unverified tunnel', async () => {
    const h = await dashboard();
    try {
      const [first, second] = await stoppedFleetPorts();
      const { instance } = h.container.fleet.create({ projectPath: h.root, port: first });
      const before = readFileSync(h.yaml(instance.id), 'utf8');
      const tunnel = { state: 'stopped', tunnelId: 'tunnel_' + 'b'.repeat(32), apiKeyEnv: 'FF_TEST',
        updatedAt: instance.updatedAt, oauth: false };
      for (const runtime of [
        { state: 'running' }, { state: 'stopping' }, { state: 'failed' },
        { sessionId: 'fixture' }, { leaseId: 'fixture' }, { lastError: 'FLEET_PROFILE_STOP_UNVERIFIED' },
        { openAiTunnel: { ...tunnel, state: 'running' } },
        { openAiTunnel: { ...tunnel, leaseId: 'fixture' } },
        { openAiTunnel: { ...tunnel, sessionId: 'fixture' } },
        { openAiTunnel: { ...tunnel, lastError: 'OPENAI_TUNNEL_STOP_UNVERIFIED' } },
      ]) {
        const durable = JSON.stringify({ schemaVersion: 1, instances: [{ ...instance, ...runtime }] });
        writeFileSync(h.state, durable);
        const reloaded = new FleetManager(h.root);
        await expect(reloaded.updatePort(instance.id, second, first, () => true))
          .rejects.toThrow(/FLEET_(AUTHORITY_STALE|PORT_NOT_QUIESCENT|TUNNEL_TEARDOWN_UNVERIFIED)/);
        expect(readFileSync(h.state, 'utf8')).toBe(durable);
        expect(readFileSync(h.yaml(instance.id), 'utf8')).toBe(before);
      }
    } finally { await h.close(); }
  });

  it('moves a stopped instance off a conflicting old port without taking over the unrelated listener', async () => {
    const h = await dashboard();
    try {
      await withLoopbackListener(async occupied => {
        // Reconstruct a saved record from before the other app took its port.
        const { instance } = h.container.fleet.create({ projectPath: h.root, port: occupied });
        const [port] = await stoppedFleetPorts();
        expect(await h.post('/' + instance.id + '/port', { port, expectedPort: occupied }))
          .toMatchObject({ status: 200, data: { port } });
        expect(await h.container.fleet.checkPortAvailability(occupied)).toBe(false);
      });
    } finally { await h.close(); }
  });

  it('holds one destination reservation and accepts at most one conflicting save', async () => {
    const h = await dashboard();
    try {
      const [first, second] = await stoppedFleetPorts();
      const { instance } = h.container.fleet.create({ projectPath: h.root, port: first });
      const save = () => h.post('/' + instance.id + '/port', { port: second, expectedPort: first });
      const replies = await Promise.all([save(), save()]);
      expect(replies.map(reply => reply.status).sort()).toEqual([200, 409]);
      expect(new FleetManager(h.root).get(instance.id).port).toBe(second);
    } finally { await h.close(); }
  });

  it('rolls back both files under the writer lock after a failed second write', async () => {
    const h = await dashboard();
    try {
      const [first, second] = await stoppedFleetPorts();
      const { instance } = h.container.fleet.create({ projectPath: h.root, port: first });
      const paths = [h.state, h.yaml(instance.id)];
      const bytes = () => paths.map(path => readFileSync(path, 'utf8'));
      const before = bytes();
      let injected = false;
      const transaction = (h.container.fleet as unknown as { profileTransaction: object }).profileTransaction;
      Object.defineProperty(transaction, 'onPhase', { value: (phase: string) => {
        if (phase === 'yaml-renamed') { injected = true; throw new Error('synthetic io failure'); }
      } });
      const result = await h.post('/' + instance.id + '/port', { port: second, expectedPort: first });
      expect(injected).toBe(true);
      expect(result.status).toBe(409);
      expect(JSON.stringify(result)).not.toContain('synthetic io failure');
      expect(bytes()).toEqual(before);
      expect(existsSync(join(h.root, '.folderforge', 'fleet-profile.journal'))).toBe(false);
      expect(h.container.fleet.get(instance.id)).toEqual(instance);
    } finally { await h.close(); }
  });
});
