import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { withLegacyFleetRuntime } from '../fixtures/fleet-legacy-runtime.js';
import { stoppedFleetPorts } from '../fixtures/fleet-ports.js';
import { FleetManager } from '../../src/provisioner/fleet-manager.js';

describe('persisted legacy Fleet recovery', () => {
  it('keeps the old endpoint and credentials if stopped tunnel is not proof of child teardown', async () => {
    await withLegacyFleetRuntime(async fixture => {
      const fleet = new FleetManager(fixture.root);
      expect(fleet.get(fixture.id)).toMatchObject({
        state: 'failed',
        port: fixture.port,
        openAiTunnel: { state: 'stopped', tunnelId: fixture.instance.openAiTunnel?.tunnelId },
      });
      const state = readFileSync(fixture.inventoryPath, 'utf8');
      const config = readFileSync(fixture.configPath, 'utf8');
      const key = readFileSync(fixture.tunnelKeyPath, 'utf8');
      const [nextPort] = await stoppedFleetPorts();
      await expect(fleet.updatePort(fixture.id, nextPort, fixture.port, () => true))
        .rejects.toThrow('FLEET_TUNNEL_TEARDOWN_UNVERIFIED');
      expect(readFileSync(fixture.inventoryPath, 'utf8')).toBe(state);
      expect(readFileSync(fixture.configPath, 'utf8')).toBe(config);
      expect(readFileSync(fixture.tunnelKeyPath, 'utf8')).toBe(key);
      await fixture.assertForeignAlive();
    });
  });
});
