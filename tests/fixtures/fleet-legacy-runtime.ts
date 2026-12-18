import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FleetManager, type FleetInstance, type FleetOpenAiTunnel } from '../../src/provisioner/fleet-manager.js';

export type LegacyRuntimeIdentity = Partial<Pick<FleetInstance, 'pid' | 'sessionId' | 'leaseId' | 'lastError'>>;
export type LegacyTunnelIdentity = Partial<Pick<FleetOpenAiTunnel, 'pid' | 'sessionId' | 'leaseId' | 'lastError'>>;

export async function withLegacyFleetRuntime<T>(
  use: (fixture: {
    root: string;
    project: string;
    port: number;
    id: string;
    instance: FleetInstance;
    inventoryPath: string;
    configPath: string;
    tunnelKeyPath: string;
    assertForeignAlive: () => Promise<void>;
  }) => Promise<T>,
  options: { runtime?: LegacyRuntimeIdentity; tunnel?: LegacyTunnelIdentity } = {},
): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), 'ff-legacy-runtime-'));
  const project = join(root, 'project');
  const server = createServer((_request, response) => response.end('independent listener'));
  try {
    mkdirSync(project);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as AddressInfo).port;
    // Creation is only used to produce the generated config and synthetic auth.
    // Readers start from the persisted v1 failed/stopped record below.
    const initial = new FleetManager(root).create({ projectPath: project, port }).instance;
    const id = initial.id;
    const stateDir = join(root, '.folderforge');
    const inventoryPath = join(stateDir, 'fleet.json');
    const configPath = join(stateDir, 'fleet', id + '.yaml');
    const tunnelKeyPath = join(stateDir, 'fleet', id + '.openai-key');
    const fixtureKey = 'fixture-tunnel-key';
    const instance: FleetInstance = {
      ...initial,
      state: 'failed',
      lastError: `Port ${port} is already in use by a process this control plane does not manage. Free the port (or assign another) and start again.`,
      ...options.runtime,
      openAiTunnel: {
        state: 'stopped',
        tunnelId: 'tunnel_0123456789abcdef0123456789abcdef',
        apiKeyEnv: 'FF_FIXTURE_TUNNEL_KEY',
        apiKey: fixtureKey,
        apiKeyFile: tunnelKeyPath,
        oauth: false,
        updatedAt: initial.updatedAt,
        ...options.tunnel,
      },
    };
    const previous = JSON.parse(readFileSync(inventoryPath, 'utf8')) as { schemaVersion: number };
    writeFileSync(inventoryPath, JSON.stringify({ ...previous, instances: [instance] }, null, 2), { mode: 0o600 });
    writeFileSync(tunnelKeyPath, fixtureKey, { mode: 0o600 });
    const assertForeignAlive = async () => {
      const response = await fetch('http://127.0.0.1:' + port, { signal: AbortSignal.timeout(2_000) });
      if (!response.ok || await response.text() !== 'independent listener') {
        throw new Error('Unrelated HTTP listener no longer serves its original response');
      }
    };
    return await use({ root, project, port, id, instance, inventoryPath, configPath, tunnelKeyPath, assertForeignAlive });
  } finally {
    if (server.listening) {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
    rmSync(root, { recursive: true, force: true });
  }
}
