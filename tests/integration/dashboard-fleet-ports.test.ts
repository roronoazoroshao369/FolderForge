import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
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

  it('preserves private tunnel settings and API-key bytes; refuses an ambiguous generated config', async () => {
    const h = await dashboard();
    try {
      const [first, second] = await stoppedFleetPorts();
      const { instance, apiKey } = h.container.fleet.create({ projectPath: h.root, port: first, authMode: 'api-key' });
      const tunnel = { state: 'stopped', tunnelId: 'fixture-tunnel', apiKeyEnv: 'TEST_ENV', oauth: false,
        apiKey: 'synthetic-private', apiKeyFile: 'synthetic-private-file', updatedAt: instance.updatedAt };
      const state = JSON.parse(readFileSync(h.state, 'utf8'));
      state.instances[0].openAiTunnel = tunnel;
      writeFileSync(h.state, JSON.stringify(state));
      const reload = await h.post('/reload', {});
      expect(JSON.stringify(reload)).not.toContain('synthetic-private');
      const route = '/' + instance.id + '/port';
      const before = readFileSync(h.yaml(instance.id), 'utf8');
      const saved = await h.post(route, { port: second, expectedPort: first });
      expect(saved).toMatchObject({ status: 200, data: { openAiTunnel: { tunnelId: tunnel.tunnelId } } });
      expect(JSON.stringify(saved)).not.toContain('synthetic-private');
      expect(JSON.stringify(saved)).not.toContain(apiKey);
      expect(JSON.parse(readFileSync(h.state, 'utf8')).instances[0].openAiTunnel).toEqual(tunnel);
      const after = before.replace('    port: ' + first, '    port: ' + second);
      expect(readFileSync(h.yaml(instance.id), 'utf8')).toBe(after);
      writeFileSync(h.yaml(instance.id), after + '\n    port: ' + first);
      expect((await h.post(route, { port: first, expectedPort: second })).status).toBe(409);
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
