import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FleetManager } from '../../src/provisioner/fleet-manager.js';
import { reconcilePassiveFleetInventory } from '../../src/provisioner/fleet-passive-reconcile.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'ff-fleet-passive-'));
  roots.push(root);
  const projectPath = join(root, 'one');
  mkdirSync(projectPath);
  const first = new FleetManager(root);
  const { instance } = first.create({ projectPath, authMode: 'api-key' });
  return {
    root, instance, first, second: new FleetManager(root),
    statePath: join(root, '.folderforge', 'fleet.json'),
    yamlPath: join(root, '.folderforge', 'fleet', instance.id + '.yaml'),
  };
}

describe('passive Fleet inventory reconcile', () => {
  it('lets two managers observe a peer profile edit before an explicit retry without a lost update', () => {
    const h = fixture();
    h.first.setPolicyMode(h.instance.id, 'safe');
    const json = readFileSync(h.statePath, 'utf8');
    const yaml = readFileSync(h.yamlPath, 'utf8');
    expect(() => h.second.setAutoRestart(h.instance.id, true)).toThrow('FLEET_PROFILE_STALE_WRITER');
    expect(h.second.reloadPassiveInventory().instances).toMatchObject([
      { id: h.instance.id, authMode: 'api-key', policyMode: 'safe', tokenSha256: h.instance.tokenSha256 },
    ]);
    expect(readFileSync(h.statePath, 'utf8')).toBe(json);
    expect(readFileSync(h.yamlPath, 'utf8')).toBe(yaml);
    h.second.setAutoRestart(h.instance.id, true);
    expect(new FleetManager(h.root).get(h.instance.id)).toMatchObject({
      policyMode: 'safe', autoRestart: true, authMode: 'api-key', tokenSha256: h.instance.tokenSha256,
    });
    expect(readFileSync(h.yamlPath, 'utf8')).toBe(yaml);
  });

  it('does not discard an unrelated Fleet added by the peer', () => {
    const h = fixture();
    const projectPath = join(h.root, 'two');
    mkdirSync(projectPath);
    const { instance: other } = h.first.create({ projectPath });
    expect(() => h.second.setAutoRestart(h.instance.id, true)).toThrow('FLEET_INVENTORY_STALE_WRITER');
    expect(h.second.reloadPassiveInventory().instances.map(x => x.id)).toEqual([h.instance.id, other.id]);
    h.second.setAutoRestart(h.instance.id, true);
    expect(new FleetManager(h.root).list().map(x => x.id)).toEqual([h.instance.id, other.id]);
  });

  it('does not discard unpersisted local changes or adopt uncertain runtime identities', () => {
    const { instance } = fixture();
    const json = JSON.stringify([instance]);
    const latest = (value: unknown) => JSON.stringify({ schemaVersion: 1, instances: [value] });
    expect(() => reconcilePassiveFleetInventory([{ ...instance, autoRestart: true }], json, latest(instance)))
      .toThrow('FLEET_RELOAD_LOCAL_STATE_CHANGED');
    expect(() => reconcilePassiveFleetInventory([instance], json, latest({ ...instance, state: 'starting' })))
      .toThrow('FLEET_RELOAD_ACTIVE_OR_UNCERTAIN');
    expect(() => reconcilePassiveFleetInventory([instance], json, latest({
      ...instance, state: 'failed', lastError: 'FLEET_PROFILE_STOP_UNVERIFIED_AFTER_RESTART',
    }))).toThrow('FLEET_RELOAD_ACTIVE_OR_UNCERTAIN');
    expect(() => reconcilePassiveFleetInventory([instance], json, latest({
      ...instance, openAiTunnel: {
        tunnelId: 'tunnel_' + '0'.repeat(32), apiKeyEnv: 'FF_QA_KEY', oauth: false,
        state: 'stopped', updatedAt: instance.updatedAt, leaseId: 'lease_from_prior_fixture',
      },
    }))).toThrow('FLEET_RELOAD_ACTIVE_OR_UNCERTAIN');
    expect(() => reconcilePassiveFleetInventory([instance], json, undefined))
      .toThrow('FLEET_INVENTORY_STALE_WRITER');
  });

  it('refuses a pending profile journal without repairing or rewriting it', () => {
    const h = fixture();
    const path = join(h.root, '.folderforge', 'fleet-profile.journal');
    writeFileSync(path, 'unfinished fixture', { mode: 0o600 });
    const before = readFileSync(h.statePath, 'utf8');
    expect(() => h.second.reloadPassiveInventory()).toThrow('RECOVERY_REQUIRED');
    expect(readFileSync(path, 'utf8')).toBe('unfinished fixture');
    expect(readFileSync(h.statePath, 'utf8')).toBe(before);
  });

  it('refuses to reclaim a writer lock during passive reload', () => {
    const h = fixture();
    const path = join(h.root, '.folderforge', 'fleet-profile.lock');
    writeFileSync(path, String(process.pid), { mode: 0o600 });
    expect(() => h.second.reloadPassiveInventory()).toThrow('FLEET_PROFILE_BUSY');
    expect(readFileSync(path, 'utf8')).toBe(String(process.pid));
  });
});
