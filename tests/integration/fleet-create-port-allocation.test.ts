import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startDashboard } from '../../src/dashboard/server.js';
import { MISSION_CONTROL_OPERATOR_ROLE } from '../../src/operator/mission-control.js';
import { FleetManager } from '../../src/provisioner/fleet-manager.js';
import { defaultConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import { buildRegistry } from '../../src/tools/index.js';

function portOf(server: Server): number {
  return (server.address() as AddressInfo).port;
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((done, fail) => server.close(error => error ? fail(error) : done()));
}

describe('Fleet real TCP admission', () => {
  const roots: string[] = [];
  const servers: Server[] = [];

  afterEach(async () => {
    for (const server of servers.splice(0).reverse()) await closeServer(server);
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  async function harness() {
    const foreign = createServer((_request, response) => response.end('independent-listener'));
    foreign.listen({ host: '127.0.0.1', port: 0 });
    await once(foreign, 'listening');
    servers.push(foreign);
    const occupied = portOf(foreign);
    const root = mkdtempSync(join(tmpdir(), 'ff-create-ports-'));
    roots.push(root);
    const config = defaultConfig(root);
    config.policy.defaultMode = 'dev';
    const container = new Container(config);
    // Use the real Fleet manager but restrict its test allocation to the
    // kernel-assigned starting port instead of writing fixed ports on a host.
    const fleet = new FleetManager(root, { portRange: { start: occupied, end: Math.min(65535, occupied + 32) } });
    Object.defineProperty(container, 'fleet', { value: fleet });
    const registry = buildRegistry(container);
    const dashboard = startDashboard(container, registry, { host: '127.0.0.1', port: 0 });
    if (!dashboard.listening) await once(dashboard, 'listening');
    servers.push(dashboard);
    const project = (name: string) => {
      const path = join(root, name);
      mkdirSync(path);
      return path;
    };
    const postCreate = async (projectPath: string) => {
      const response = await fetch(`http://127.0.0.1:${portOf(dashboard)}/fleet`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ projectPath }),
      });
      return { status: response.status, body: await response.json() as { data?: { port?: number } } };
    };
    return { fleet, occupied, registry, project, postCreate, root,
      async foreignResponse() { return (await fetch(`http://127.0.0.1:${occupied}/`)).text(); } };
  }

  it('skips the in-use loopback TCP port during Dashboard Create and does not disrupt its HTTP server', async () => {
    const h = await harness();
    const response = await h.postCreate(h.project('auto'));
    expect(response.status).toBe(201);
    const allocated = response.body.data?.port;
    expect(allocated).toBeGreaterThan(h.occupied);
    expect(h.fleet.list().map(instance => instance.port)).toEqual([allocated]);
    expect(await h.foreignResponse()).toBe('independent-listener');
  });

  it('rejects an explicit port occupied by an unrelated server without writing inventory or choosing a fallback', async () => {
    const h = await harness();
    const projectPath = h.project('explicit');
    const result = await h.registry.call('provision_create', { projectPath, port: h.occupied }, {
      principal: { id: 'fixture-owner', role: 'admin', roles: ['admin', MISSION_CONTROL_OPERATOR_ROLE] },
    });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining(`Port ${h.occupied} is already in use`) });
    expect(h.fleet.list()).toEqual([]);
    expect(new FleetManager(h.root).list()).toEqual([]);
    expect(await h.foreignResponse()).toBe('independent-listener');
  });

  it('checks real occupancy and durable Fleet claims without treating an instance as its own conflict', async () => {
    const h = await harness();
    expect(await h.fleet.checkPortAvailability(h.occupied)).toBe(false);
    await expect(h.fleet.checkPortAvailability(1023)).rejects.toThrow('Invalid port');
    const result = await h.postCreate(h.project('advisory'));
    expect(result.status).toBe(201);
    const [instance] = h.fleet.list();
    expect(instance).toBeDefined();
    expect(await h.fleet.checkPortAvailability(instance!.port)).toBe(false);
    expect(await h.fleet.checkPortAvailability(instance!.port, instance!.id)).toBe(true);
    expect(h.fleet.list()).toHaveLength(1);
  });

  it('commits unique ports for concurrent automatic Dashboard creates', async () => {
    const h = await harness();
    const results = await Promise.all(['one', 'two', 'three'].map(name => h.postCreate(h.project(name))));
    expect(results.map(result => result.status)).toEqual([201, 201, 201]);
    const ports = results.map(result => result.body.data?.port);
    expect(new Set(ports).size).toBe(3);
    expect(ports).not.toContain(h.occupied);
    expect(new FleetManager(h.root).list().map(instance => instance.port)).toEqual(expect.arrayContaining(ports));
    expect(await h.foreignResponse()).toBe('independent-listener');
  });
});
