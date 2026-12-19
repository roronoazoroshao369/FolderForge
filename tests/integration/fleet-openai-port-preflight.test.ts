import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { startDashboard } from '../../src/dashboard/server.js';
import { FleetManager } from '../../src/provisioner/fleet-manager.js';
import { Container } from '../../src/runtime/container.js';
import { defaultConfig } from '../../src/runtime/config.js';
import { buildRegistry } from '../../src/tools/index.js';
import { stoppedFleetPorts, withLoopbackListener } from '../fixtures/fleet-ports.js';

const startInput = { tunnelId: 'tunnel_' + '1'.repeat(32), apiKey: 'test-local-only' };

async function harness(port: number) {
  const root = mkdtempSync(join(tmpdir(), 'ff-fleet-tunnel-preflight-'));
  const config = defaultConfig(root);
  config.policy.defaultMode = 'dev';
  const container = new Container(config);
  // No actual tunnel subprocess, credential exchange, or external connection:
  // use the real Fleet/Dashboard with only its spawn boundary replaced.
  const spawn = vi.fn(() => ({ sessionId: 'fixture-no-process', pid: 913221 }));
  const fleet = new FleetManager(root, {
    mainJs: fileURLToPath(import.meta.url), spawn, isAlive: () => false, stopSession: () => {},
  });
  Object.assign(container, { fleet });
  const { instance } = fleet.create({ projectPath: root, port });
  const bearer = 'sample-signed-dashboard-owner';
  const server = startDashboard(container, buildRegistry(container), {
    host: '127.0.0.1', port: 0, requireAuth: true, token: bearer,
  });
  if (!server.listening) await once(server, 'listening');
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const start = async () => {
    const response = await fetch(base + '/fleet/' + instance.id + '/openai-tunnel/start', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bearer, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify(startInput),
    });
    return { status: response.status, ...await response.json() as { error?: string } };
  };
  const current = () => fleet.get(instance.id);
  const state = () => readFileSync(join(root, '.folderforge', 'fleet.json'), 'utf8');
  const keyPath = join(root, '.folderforge', 'fleet', instance.id + '.openai-key');
  return { current, state, instance, fleet, container, spawn, start, keyPath, async close() {
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
    rmSync(root, { recursive: true, force: true });
  } };
}

describe('Fleet OpenAI tunnel launch port preflight', () => {
  it('refuses a previously bound normal listener with no spawn, changed inventory, key file, or tunnel record', async () => {
    await withLoopbackListener(async port => {
      const h = await harness(port);
      try {
        const before = h.state();
        expect(await h.start()).toMatchObject({ status: 409, error: expect.stringContaining('FLEET_PORT_BUSY') });
        expect(h.spawn).not.toHaveBeenCalled();
        expect(h.state()).toBe(before);
        expect(h.current()).toEqual(h.instance);
        expect(existsSync(h.keyPath)).toBe(false);
        // Check the unrelated fixture's listener still owns its port.
        expect(await h.fleet.checkPortAvailability(port, h.instance.id)).toBe(false);
      } finally { await h.close(); }
    });
  });

  it('preserves existing settled tunnel history and stored key on a refused retry', async () => {
    await withLoopbackListener(async port => {
      const h = await harness(port);
      try {
        h.fleet.startOpenAiTunnel(h.instance.id, { ...startInput, apiKey: 'different-old-fixture-key' });
        h.fleet.stopOpenAiTunnel(h.instance.id);
        expect(h.current().openAiTunnel?.state).toBe('stopped');
        h.spawn.mockClear();
        const before = h.state();
        const saved = readFileSync(h.keyPath, 'utf8');
        const refusal = await h.start();
        expect(refusal).toMatchObject({ status: 409, error: expect.stringContaining('FLEET_PORT_BUSY') });
        expect(JSON.stringify(refusal)).not.toContain(saved);
        expect(h.spawn).not.toHaveBeenCalled();
        expect(h.state()).toBe(before);
        expect(readFileSync(h.keyPath, 'utf8')).toBe(saved);
      } finally { await h.close(); }
    });
  });

  it('refuses when the selected Fleet changes during ordinary port observation', async () => {
    const [port] = await stoppedFleetPorts();
    const h = await harness(port);
    try {
      const availability = h.fleet.checkPortAvailability.bind(h.fleet);
      vi.spyOn(h.fleet, 'checkPortAvailability').mockImplementationOnce(async (port, id) => {
        const available = await availability(port, id);
        h.fleet.setAutoRestart(h.instance.id, true);
        return available;
      });
      expect(await h.start()).toMatchObject({ status: 409, error: expect.stringMatching(/STALE/) });
      expect(h.current()).toMatchObject({ autoRestart: true });
      expect(h.current().openAiTunnel).toBeUndefined();
      expect(h.spawn).not.toHaveBeenCalled();
    } finally { await h.close(); }
  });

  it('rechecks a write freeze after the asynchronous availability observation', async () => {
    const [port] = await stoppedFleetPorts();
    const h = await harness(port);
    try {
      const availability = h.fleet.checkPortAvailability.bind(h.fleet);
      vi.spyOn(h.fleet, 'checkPortAvailability').mockImplementationOnce(async (port, id) => {
        const available = await availability(port, id);
        h.container.missionControl.setWriteFreeze(true, 'test-owner');
        return available;
      });
      expect(await h.start()).toMatchObject({ status: 409, error: 'FLEET_WRITE_FROZEN' });
      expect(h.current().openAiTunnel).toBeUndefined();
      expect(h.spawn).not.toHaveBeenCalled();
    } finally { await h.close(); }
  });

  it('allows a fresh nonconflicting attempt through the same guarded path', async () => {
    const [port] = await stoppedFleetPorts();
    const h = await harness(port);
    try {
      expect(await h.start()).toMatchObject({ status: 200, ok: true });
      expect(h.spawn).toHaveBeenCalledOnce();
      expect(h.current().openAiTunnel?.state).toBe('running');
    } finally { await h.close(); }
  });
});
