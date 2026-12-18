import { chmodSync, existsSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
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

  it('records a migration witness, retains during the same boot, then keeps owner data intact after a proven boot change', async () => {
    await withLegacyFleetRuntime(async fixture => {
      const host = 'a'.repeat(64);
      let boot = 'b'.repeat(64);
      const options = { runtimeProofProtected: () => true, runtimeEpoch: () => ({ host, boot }), isAlive: () => false };
      const legacy = new FleetManager(fixture.root, options) as FleetManager & {
        recoverRuntime(id: string, expectedPort: number): ReturnType<FleetManager['get']>;
        hasVerifiedRuntimeRecovery(id: string): boolean;
      };
      const config = readFileSync(fixture.configPath, 'utf8');
      const key = readFileSync(fixture.tunnelKeyPath, 'utf8');
      expect(legacy.hasVerifiedRuntimeRecovery?.(fixture.id) ?? false).toBe(false);
      expect(() => legacy.recoverRuntime(fixture.id, fixture.port)).toThrow('FLEET_RUNTIME_BOOT_WITNESS_RECORDED');
      expect(legacy.get(fixture.id)).toMatchObject({ state: 'failed', port: fixture.port, leaseId: 'lse_123456789abc' });

      const pending = readFileSync(fixture.inventoryPath, 'utf8');
      legacy.shutdownAll();
      expect(readFileSync(fixture.inventoryPath, 'utf8')).toBe(pending);

      const sameBoot = new FleetManager(fixture.root, options) as typeof legacy;
      expect(() => sameBoot.recoverRuntime(fixture.id, fixture.port)).toThrow('FLEET_RUNTIME_BOOT_WITNESS_RECORDED');
      expect(sameBoot.hasVerifiedRuntimeRecovery(fixture.id)).toBe(false);
      expect(sameBoot.get(fixture.id)).toMatchObject({ state: 'failed', port: fixture.port, leaseId: 'lse_123456789abc' });

      boot = 'c'.repeat(64);
      const booted = new FleetManager(fixture.root, options) as typeof legacy;
      const recovered = booted.recoverRuntime(fixture.id, fixture.port);
      expect(booted.hasVerifiedRuntimeRecovery(fixture.id)).toBe(true);
      expect(recovered).toMatchObject({
        id: fixture.id, state: 'stopped', projectPath: fixture.project, port: fixture.port,
        authMode: fixture.instance.authMode, tokenSha256: fixture.instance.tokenSha256,
        openAiTunnel: {
          state: 'stopped',
          tunnelId: fixture.instance.openAiTunnel?.tunnelId,
          apiKeyEnv: fixture.instance.openAiTunnel?.apiKeyEnv,
          apiKey: key, apiKeyFile: fixture.tunnelKeyPath,
        },
      });
      for (const identity of [recovered, recovered.openAiTunnel]) {
        expect(identity).not.toHaveProperty('pid');
        expect(identity).not.toHaveProperty('sessionId');
        expect(identity).not.toHaveProperty('leaseId');
      }
      expect(readFileSync(fixture.configPath, 'utf8')).toBe(config);
      expect(readFileSync(fixture.tunnelKeyPath, 'utf8')).toBe(key);

      const next = new FleetManager(fixture.root, options) as typeof legacy;
      expect(next.hasVerifiedRuntimeRecovery(fixture.id)).toBe(true);
      const [nextPort] = await stoppedFleetPorts();
      const moved = await next.updatePort(fixture.id, nextPort, fixture.port, () => true);
      expect(moved).toMatchObject({ id: fixture.id, port: nextPort, openAiTunnel: { tunnelId: recovered.openAiTunnel?.tunnelId } });
      expect(readFileSync(fixture.configPath, 'utf8')).toBe(config.replace('    port: ' + fixture.port, '    port: ' + nextPort));
      expect(readFileSync(fixture.tunnelKeyPath, 'utf8')).toBe(key);
      await fixture.assertForeignAlive();
    }, { runtime: { leaseId: 'lse_123456789abc' }, tunnel: { leaseId: 'lse_abcdef012345' } });
  });

  it('does not adopt a witness from a different host identity', async () => {
    await withLegacyFleetRuntime(async fixture => {
      let host = 'a'.repeat(64);
      let boot = 'b'.repeat(64);
      const options = { runtimeProofProtected: () => true, runtimeEpoch: () => ({ host, boot }), isAlive: () => false };
      const old = new FleetManager(fixture.root, options) as FleetManager & {
        recoverRuntime(id: string, expectedPort: number): ReturnType<FleetManager['get']>;
        hasVerifiedRuntimeRecovery(id: string): boolean;
      };
      expect(() => old.recoverRuntime(fixture.id, fixture.port)).toThrow('FLEET_RUNTIME_BOOT_WITNESS_RECORDED');
      host = 'c'.repeat(64);
      boot = 'd'.repeat(64);
      const otherHost = new FleetManager(fixture.root, options) as typeof old;
      expect(() => otherHost.recoverRuntime(fixture.id, fixture.port)).toThrow();
      expect(otherHost.hasVerifiedRuntimeRecovery(fixture.id)).toBe(false);
      expect(otherHost.get(fixture.id).state).toBe('failed');
      expect(readFileSync(fixture.tunnelKeyPath, 'utf8')).toBe(fixture.instance.openAiTunnel?.apiKey);
      await fixture.assertForeignAlive();
    });
  });

  it('does not accept a stale update or clear an unidentified recorded PID even if the port owner is unrelated', async () => {
    await withLegacyFleetRuntime(async fixture => {
      let boot = 'b'.repeat(64);
      const options = {
        runtimeProofProtected: () => true,
        runtimeEpoch: () => ({ host: 'a'.repeat(64), boot }),
        isAlive: (pid: number) => pid === 100_003,
        cmdlineOf: () => undefined,
      };
      const old = new FleetManager(fixture.root, options) as FleetManager & {
        recoverRuntime(id: string, expectedPort: number): ReturnType<FleetManager['get']>;
        hasVerifiedRuntimeRecovery(id: string): boolean;
      };
      const [otherPort] = await stoppedFleetPorts();
      const previous = readFileSync(fixture.inventoryPath, 'utf8');
      expect(() => old.recoverRuntime(fixture.id, otherPort)).toThrow();
      expect(readFileSync(fixture.inventoryPath, 'utf8')).toBe(previous);
      expect(() => old.recoverRuntime(fixture.id, fixture.port)).toThrow();
      expect(old.hasVerifiedRuntimeRecovery(fixture.id)).toBe(false);
      boot = 'c'.repeat(64);
      const booted = new FleetManager(fixture.root, options) as typeof old;
      expect(() => booted.recoverRuntime(fixture.id, fixture.port)).toThrow();
      expect(booted.hasVerifiedRuntimeRecovery(fixture.id)).toBe(false);
      expect(booted.get(fixture.id)).toMatchObject({ state: 'failed', pid: 100_003 });
      expect(readFileSync(fixture.inventoryPath, 'utf8')).toBe(previous);
      await fixture.assertForeignAlive();
    }, { runtime: { pid: 100_003, leaseId: 'lse_123456789abc' } });
  });

  it.each(['normal', 'tunnel'] as const)('invalidates verified recovery before a new %s launch', async kind => {
    await withLegacyFleetRuntime(async fixture => {
      let boot = 'b'.repeat(64);
      let observedBeforeSpawn: boolean | undefined;
      const options = {
        runtimeProofProtected: () => true,
        runtimeEpoch: () => ({ host: 'a'.repeat(64), boot }), isAlive: () => false,
        mainJs: fileURLToPath(import.meta.url),
        spawn: () => {
          observedBeforeSpawn = existsSync(proof);
          return { sessionId: 'session-fixture', pid: undefined };
        },
      };
      const old = new FleetManager(fixture.root, options) as FleetManager & {
        recoverRuntime(id: string, expectedPort: number): ReturnType<FleetManager['get']>;
        hasVerifiedRuntimeRecovery(id: string): boolean;
      };
      const proof = join(dirname(fixture.configPath), fixture.id + '.runtime-proof.json');
      expect(() => old.recoverRuntime(fixture.id, fixture.port)).toThrow('FLEET_RUNTIME_BOOT_WITNESS_RECORDED');
      boot = 'c'.repeat(64);
      const next = new FleetManager(fixture.root, options) as typeof old;
      next.recoverRuntime(fixture.id, fixture.port);
      expect(next.hasVerifiedRuntimeRecovery(fixture.id)).toBe(true);

      const [port] = await stoppedFleetPorts();
      await next.updatePort(fixture.id, port, fixture.port, () => true);
      const tunnel = fixture.instance.openAiTunnel!;
      if (kind === 'normal') next.start(fixture.id);
      else next.startOpenAiTunnel(fixture.id, { tunnelId: tunnel.tunnelId, apiKeyEnv: tunnel.apiKeyEnv });
      expect(observedBeforeSpawn).toBe(false);
      expect(next.hasVerifiedRuntimeRecovery(fixture.id)).toBe(false);
      expect(() => next.recoverRuntime(fixture.id, port)).toThrow('FLEET_RUNTIME_TEARDOWN_UNVERIFIED');
      const reread = new FleetManager(fixture.root, options) as typeof old;
      expect(reread.hasVerifiedRuntimeRecovery(fixture.id)).toBe(false);
      await fixture.assertForeignAlive();
    });
  });

  it.skipIf(process.platform === 'win32').each(['permissive', 'symlink'])('rejects an unsafe witness file: %s', async kind => {
    await withLegacyFleetRuntime(async fixture => {
      let boot = 'b'.repeat(64);
      const options = { runtimeProofProtected: () => true, runtimeEpoch: () => ({ host: 'a'.repeat(64), boot }), isAlive: () => false };
      const old = new FleetManager(fixture.root, options) as FleetManager & {
        recoverRuntime(id: string, expectedPort: number): ReturnType<FleetManager['get']>;
        hasVerifiedRuntimeRecovery(id: string): boolean;
      };
      const proof = join(dirname(fixture.configPath), fixture.id + '.runtime-proof.json');
      const previous = readFileSync(fixture.inventoryPath, 'utf8');
      expect(() => old.recoverRuntime(fixture.id, fixture.port)).toThrow('FLEET_RUNTIME_BOOT_WITNESS_RECORDED');
      const witness = readFileSync(proof, 'utf8');
      if (kind === 'permissive') chmodSync(proof, 0o644);
      else {
        const localTarget = join(fixture.root, 'moved-proof-fixture');
        renameSync(proof, localTarget);
        symlinkSync(localTarget, proof);
      }
      boot = 'c'.repeat(64);
      const next = new FleetManager(fixture.root, options) as typeof old;
      expect(() => next.recoverRuntime(fixture.id, fixture.port)).toThrow('FLEET_RUNTIME_TEARDOWN_UNVERIFIED');
      expect(next.hasVerifiedRuntimeRecovery(fixture.id)).toBe(false);
      expect(readFileSync(fixture.inventoryPath, 'utf8')).toBe(previous);
      expect(readFileSync(proof, 'utf8')).toBe(witness);
      await fixture.assertForeignAlive();
    });
  });

  it('does not silently fold a concurrent manager edit into a witnessed recovery', async () => {
    await withLegacyFleetRuntime(async fixture => {
      let boot = 'b'.repeat(64);
      const options = { runtimeProofProtected: () => true, runtimeEpoch: () => ({ host: 'a'.repeat(64), boot }), isAlive: () => false };
      const old = new FleetManager(fixture.root, options) as FleetManager & {
        recoverRuntime(id: string, expectedPort: number): ReturnType<FleetManager['get']>;
        hasVerifiedRuntimeRecovery(id: string): boolean;
      };
      const proof = join(dirname(fixture.configPath), fixture.id + '.runtime-proof.json');
      expect(() => old.recoverRuntime(fixture.id, fixture.port)).toThrow('FLEET_RUNTIME_BOOT_WITNESS_RECORDED');
      const witness = readFileSync(proof, 'utf8');
      const peer = new FleetManager(fixture.root, options) as typeof old;
      const booted = new FleetManager(fixture.root, options) as typeof old;
      peer.setAutoRestart(fixture.id, true);
      const current = readFileSync(fixture.inventoryPath, 'utf8');
      boot = 'c'.repeat(64);
      expect(() => booted.recoverRuntime(fixture.id, fixture.port)).toThrow(/STALE_WRITER|FLEET_AUTHORITY_STALE/);
      expect(booted.hasVerifiedRuntimeRecovery(fixture.id)).toBe(false);
      expect(readFileSync(fixture.inventoryPath, 'utf8')).toBe(current);
      expect(readFileSync(proof, 'utf8')).toBe(witness);
      await fixture.assertForeignAlive();
    });
  });

  it('does not accept a public-looking persisted flag as teardown proof', async () => {
    await withLegacyFleetRuntime(async fixture => {
      const state = JSON.parse(readFileSync(fixture.inventoryPath, 'utf8')) as {
        instances: Array<Record<string, unknown>>;
      };
      state.instances[0]!.runtimeRecovered = true;
      writeFileSync(fixture.inventoryPath, JSON.stringify(state, null, 2), { mode: 0o600 });
      const fleet = new FleetManager(fixture.root, {
        runtimeProofProtected: () => true,
        runtimeEpoch: () => ({ host: 'a'.repeat(64), boot: 'c'.repeat(64) }),
        isAlive: () => false,
      } as ConstructorParameters<typeof FleetManager>[1]) as FleetManager & {
        recoverRuntime(id: string, expectedPort: number): ReturnType<FleetManager['get']>;
        hasVerifiedRuntimeRecovery(id: string): boolean;
      };
      expect(fleet.hasVerifiedRuntimeRecovery(fixture.id)).toBe(false);
      const [nextPort] = await stoppedFleetPorts();
      await expect(fleet.updatePort(fixture.id, nextPort, fixture.port, () => true)).rejects.toThrow();
      expect(fleet.get(fixture.id)).toMatchObject({ state: 'failed', port: fixture.port, openAiTunnel: { state: 'stopped' } });
      await fixture.assertForeignAlive();
    });
  });

  it('does not create a boot witness without the protected-runtime decision', async () => {
    await withLegacyFleetRuntime(async fixture => {
      const options = {
        runtimeEpoch: () => ({ host: 'a'.repeat(64), boot: 'b'.repeat(64) }),
        isAlive: () => false,
      };
      const fleet = new FleetManager(fixture.root, options);
      const state = readFileSync(fixture.inventoryPath, 'utf8');
      const proof = join(dirname(fixture.configPath), fixture.id + '.runtime-proof.json');
      expect(() => fleet.recoverRuntime(fixture.id, fixture.port)).toThrow('FLEET_RUNTIME_TEARDOWN_UNVERIFIED');
      expect(existsSync(proof)).toBe(false);
      expect(readFileSync(fixture.inventoryPath, 'utf8')).toBe(state);
      expect(fleet.get(fixture.id).runtimeRecovered).toBeUndefined();
      await fixture.assertForeignAlive();
    });
  });

  it('withholds existing proof when protection is no longer established without rewriting it', async () => {
    await withLegacyFleetRuntime(async fixture => {
      let boot = 'b'.repeat(64);
      let protectedHost = true;
      const options = {
        runtimeEpoch: () => ({ host: 'a'.repeat(64), boot }),
        runtimeProofProtected: () => protectedHost,
        isAlive: () => false,
      };
      const old = new FleetManager(fixture.root, options);
      const proof = join(dirname(fixture.configPath), fixture.id + '.runtime-proof.json');
      expect(() => old.recoverRuntime(fixture.id, fixture.port)).toThrow('FLEET_RUNTIME_BOOT_WITNESS_RECORDED');
      boot = 'c'.repeat(64);
      const next = new FleetManager(fixture.root, options);
      next.recoverRuntime(fixture.id, fixture.port);
      expect(next.hasVerifiedRuntimeRecovery(fixture.id)).toBe(true);
      const state = readFileSync(fixture.inventoryPath, 'utf8');
      const previousProof = readFileSync(proof, 'utf8');

      protectedHost = false;
      expect(next.hasVerifiedRuntimeRecovery(fixture.id)).toBe(false);
      expect(next.get(fixture.id).runtimeRecovered).toBeUndefined();
      expect(() => next.recoverRuntime(fixture.id, fixture.port)).toThrow('FLEET_RUNTIME_TEARDOWN_UNVERIFIED');
      const [other] = await stoppedFleetPorts();
      await expect(next.updatePort(fixture.id, other, fixture.port, () => true)).rejects.toThrow();
      expect(readFileSync(fixture.inventoryPath, 'utf8')).toBe(state);
      expect(readFileSync(proof, 'utf8')).toBe(previousProof);
      await fixture.assertForeignAlive();
    });
  });
});
