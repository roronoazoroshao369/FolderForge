import { afterEach, describe, expect, it } from 'vitest';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Container } from '../../src/runtime/container.js';
import { defaultConfig } from '../../src/runtime/config.js';
import { buildRegistry } from '../../src/tools/index.js';
import { startDashboard } from '../../src/dashboard/server.js';
import { FleetManager } from '../../src/provisioner/fleet-manager.js';

const roots: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('Fleet OpenAI stop API receipt', () => {
  it('distinguishes a pending stop from observed supervisor termination without leaking keys', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ff-openai-stop-receipt-'));
    roots.push(root);
    const config = defaultConfig(root);
    config.policy.defaultMode = 'dev';
    const container = new Container(config);
    let alive = true;
    const stops: string[] = [];
    // Only replace the process boundary. Fleet persistence, policy, audit,
    // operator tool, and HTTP response all run through their real paths.
    const fleet = new FleetManager(root, {
      mainJs: fileURLToPath(import.meta.url),
      spawn: () => ({ sessionId: 'fixture-session', pid: 912345 }),
      isAlive: () => alive,
      stopSession: session => { stops.push(session); },
    });
    Object.assign(container, { fleet });
    const registry = buildRegistry(container);
    const { instance } = fleet.create({ projectPath: root });
    fleet.startOpenAiTunnel(instance.id, {
      tunnelId: 'tunnel_' + '1'.repeat(32), apiKey: 'fixture-private-key',
    });
    const server = startDashboard(container, registry, { host: '127.0.0.1', port: 0 });
    servers.push(server);
    if (!server.listening) await once(server, 'listening');
    const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/fleet/${instance.id}/openai-tunnel/stop`;
    const stop = () => fetch(endpoint, { method: 'POST' });

    const pending = await stop();
    expect(pending.status).toBe(200);
    const pendingData = await pending.json();
    expect(pendingData).toMatchObject({
      ok: true, data: { id: instance.id, openAiTunnel: { state: 'stopping', lastError: 'OPENAI_TUNNEL_STOP_UNVERIFIED' } },
    });
    expect(JSON.stringify(pendingData)).not.toContain('fixture-private-key');
    expect(pendingData.data.openAiTunnel.apiKeyFile).toBeUndefined();
    expect(container.audit.recent(10)).toEqual(expect.arrayContaining([expect.objectContaining({
      type: 'provision_event', summary: expect.stringMatching(/openai tunnel stop requested.*termination unverified/i),
    })]));

    alive = false;
    const settled = await stop();
    expect(settled.status).toBe(200);
    expect(await settled.json()).toMatchObject({ ok: true, data: { id: instance.id, openAiTunnel: { state: 'stopped' } } });
    expect(container.audit.recent(10)).toEqual(expect.arrayContaining([expect.objectContaining({
      type: 'provision_event', summary: expect.stringMatching(/openai tunnel stopped/i),
    })]));
    expect(stops).toEqual(['fixture-session', 'fixture-session']);
  });
});
