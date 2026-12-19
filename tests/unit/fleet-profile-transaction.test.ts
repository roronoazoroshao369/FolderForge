import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { lstatSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FleetManager } from '../../src/provisioner/fleet-manager.js';
import { FleetProfileTransaction, supportsDirectoryFsync } from '../../src/provisioner/fleet-profile-transaction.js';
import type { FleetProfileTuple } from '../../src/operator/trusted-host-scope.js';

const tuple: FleetProfileTuple = { toolsPreset: 'full', policyMode: 'danger', terminalExecution: 'trusted-host' };
const roots: string[] = [];
function fixture(phase?: 'prepared' | 'yaml-renamed' | 'state-renamed' | 'committed') {
  const root = mkdtempSync(join(tmpdir(), 'ff-profile-tx-'));
  roots.push(root);
  const project = join(root, 'project');
  mkdirSync(project);
  const fleet = new FleetManager(root);
  const { instance } = fleet.create({ projectPath: project, authMode: 'api-key' });
  const statePath = join(root, '.folderforge', 'fleet.json');
  const yamlPath = join(root, '.folderforge', 'fleet', `${instance.id}.yaml`);
  const before = { json: readFileSync(statePath, 'utf8'), yaml: readFileSync(yamlPath, 'utf8') };
  const tx = new FleetProfileTransaction({
    root, authorize: (id, _tuple, digest) => { if (id !== instance.id || digest !== 'allowed-digest') throw new Error('CONSENT_REQUIRED'); },
    onPhase: (name) => { if (name === phase) throw new Error(`FAULT_AT_${name}`); },
  });
  return { root, tx, before, statePath, yamlPath, instance };
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function anonymousFixture(phase?: 'prepared' | 'yaml-renamed' | 'state-renamed' | 'committed') {
  const root = mkdtempSync(join(tmpdir(), 'ff-profile-token-tx-'));
  roots.push(root);
  const project = join(root, 'project');
  mkdirSync(project);
  const fleet = new FleetManager(root);
  const { instance } = fleet.create({ projectPath: project, authMode: 'none' });
  const statePath = join(root, '.folderforge', 'fleet.json');
  const yamlPath = join(root, '.folderforge', 'fleet', `${instance.id}.yaml`);
  const before = { json: readFileSync(statePath, 'utf8'), yaml: readFileSync(yamlPath, 'utf8') };
  const token = 'q'.repeat(43);
  const tokenSha256 = createHash('sha256').update(token).digest('hex');
  const upgrade = {
    token, tokenSha256,
    renderYaml: (_record: unknown, secret: string) =>
      before.yaml
        .replace('      mode: "none"', '      mode: "token"\n    token: "' + secret + '"\n    requireAuth: true')
        .replace('  defaultMode: "dev"', '  defaultMode: "danger"')
        .replace('    requireInDanger: true', '    requireInDanger: false'),
  };
  const tx = new FleetProfileTransaction({
    root, authorize: (_id, _tuple, digest) => {
      if (digest !== 'allowed-digest') throw new Error('CONSENT_REQUIRED');
    },
    onPhase: name => {
      if (name === phase) throw new Error('FAULT_AT_' + name);
    },
  });
  return { root, instance, statePath, yamlPath, before, tx, token, tokenSha256, upgrade };
}


describe('atomic no-auth credential + trusted-host grant profile', () => {
  it('commits token auth, matching token hash, and full danger profile in a single journal', () => {
    const h = anonymousFixture();
    const state = h.tx.commit(h.instance.id, tuple, 'allowed-digest', h.upgrade);
    expect(state).toMatchObject({ authMode: 'token', tokenSha256: h.tokenSha256, ...tuple });
    expect(JSON.parse(readFileSync(h.statePath, 'utf8')).instances[0].authMode).toBe('token');
    expect(readFileSync(h.statePath, 'utf8')).not.toContain(h.token);
    const yaml = readFileSync(h.yamlPath, 'utf8');
    expect(yaml).toContain(h.token);
    expect(yaml).toContain('    requireAuth: true');
    expect(yaml).toContain('    requireInDanger: false');
  });
  it.each(['prepared', 'yaml-renamed', 'state-renamed'] as const)(
    'recovers BOTH auth and privilege state to anonymous sandbox after crash at %s', phase => {
      const h = anonymousFixture(phase);
      expect(() => h.tx.commit(h.instance.id, tuple, 'allowed-digest', h.upgrade))
        .toThrow('FAULT_AT_' + phase);
      const recovery = new FleetProfileTransaction({ root: h.root, authorize: () => {} });
      recovery.recoverBeforeReadOrStart();
      expect(readFileSync(h.yamlPath, 'utf8')).toBe(h.before.yaml);
      expect(readFileSync(h.statePath, 'utf8')).toBe(h.before.json);
      expect(readFileSync(h.yamlPath, 'utf8')).not.toContain(h.token);
    },
  );
  it('rolls committed auth+profile forward together after crash at committed', () => {
    const h = anonymousFixture('committed');
    expect(() => h.tx.commit(h.instance.id, tuple, 'allowed-digest', h.upgrade))
      .toThrow('FAULT_AT_committed');
    new FleetProfileTransaction({ root: h.root, authorize: () => {} }).recoverBeforeReadOrStart();
    expect(JSON.parse(readFileSync(h.statePath, 'utf8')).instances[0])
      .toMatchObject({ authMode: 'token', terminalExecution: 'trusted-host' });
    expect(readFileSync(h.yamlPath, 'utf8')).toContain(h.token);
  });
  it('refuses an invalid digest/token pair before any write', () => {
    const h = anonymousFixture();
    expect(() => h.tx.commit(h.instance.id, tuple, 'allowed-digest', {
      ...h.upgrade, tokenSha256: 'f'.repeat(64),
    })).toThrow('INVALID_FLEET_TOKEN_UPGRADE');
    expect(readFileSync(h.yamlPath, 'utf8')).toBe(h.before.yaml);
    expect(readFileSync(h.statePath, 'utf8')).toBe(h.before.json);
  });
});

describe('crash-consistent Fleet profile transaction', () => {
  it('documents and gates platform directory fsync without weakening macOS/APFS', () => {
    expect(supportsDirectoryFsync('win32')).toBe(false);
    expect(supportsDirectoryFsync('darwin')).toBe(true);
    expect(supportsDirectoryFsync('linux')).toBe(true);
  });

  it('rejects a stale legacy Fleet writer after a committed profile transaction', () => {
    const h = fixture();
    const stale = new FleetManager(h.root);
    h.tx.commit(h.instance.id, tuple, 'allowed-digest');
    const afterCommit = readFileSync(h.statePath, 'utf8');
    expect(() => stale.setPolicyMode(h.instance.id, 'safe')).toThrow('FLEET_PROFILE_STALE_WRITER');
    expect(readFileSync(h.statePath, 'utf8')).toBe(afterCommit);
    expect(() => stale.setToolsPreset(h.instance.id, 'vibe')).toThrow('FLEET_PROFILE_STALE_WRITER');
  });

  it('blocks legacy Fleet setters while profile lock is held before PREPARED journal', () => {
    const h = fixture();
    const spawned: string[] = [];
    const competing = new FleetManager(h.root, {
      mainJs: process.execPath,
      spawn: (command) => {
        spawned.push(command);
        return { sessionId: 'proc_test', pid: 100000 };
      },
    });
    const tx = new FleetProfileTransaction({
      root: h.root,
      authorize: () => {
        // The writer lock exists but PREPARED does not. Previously mutable()
        // only checked for a journal and accepted this competing mutation.
        expect(() => competing.setPolicyMode(h.instance.id, 'safe')).toThrow('FLEET_PROFILE_BUSY');
        expect(() => competing.setToolsPreset(h.instance.id, 'full')).toThrow('FLEET_PROFILE_BUSY');
        expect(() => competing.setAutoRestart(h.instance.id, true)).toThrow('FLEET_PROFILE_BUSY');
        expect(() => competing.start(h.instance.id)).toThrow('FLEET_PROFILE_BUSY');
        expect(spawned).toEqual([]);
        expect(readFileSync(h.statePath, 'utf8')).toBe(h.before.json);
      },
    });
    const result = tx.commit(h.instance.id, tuple, 'allowed-digest');
    expect(result.terminalExecution).toBe('trusted-host');
  });

  it('upgrades generated legacy Fleet YAML on a duly authorized profile commit without changing credentials', () => {
    const h = fixture();
    const legacy = h.before.yaml.slice(0, h.before.yaml.indexOf('# Fleet-managed terminal execution profile')).trimEnd() + '\n';
    expect(legacy).toContain('# Generated by the FolderForge fleet provisioner.');
    expect(legacy).not.toContain('terminal:');
    writeFileSync(h.yamlPath, legacy, { mode: 0o600 });
    const updated = h.tx.commit(h.instance.id, tuple, 'allowed-digest');
    expect(updated.terminalExecution).toBe('trusted-host');
    const actual = readFileSync(h.yamlPath, 'utf8');
    expect(actual).toContain('# Fleet-managed terminal execution profile');
    expect(actual).toContain('    mode: process');
    expect(actual).toContain('    requireInDanger: false');
    expect(actual).toContain('  defaultMode: "danger"');
    expect(actual).toContain(h.before.yaml.match(/ffk_[A-Za-z0-9_-]+/)?.[0] ?? 'NOT_FOUND');
    expect(actual.match(/^terminal:$/gm)).toHaveLength(1);
    expect(actual.match(/^ {4}requireInDanger: false$/gm)).toHaveLength(1);
  });

  it.each(['prepared', 'yaml-renamed', 'state-renamed'] as const)(
    'rolls back an approved legacy YAML migration after a crash at %s', phase => {
      const h = fixture(phase);
      const legacy = h.before.yaml.slice(0, h.before.yaml.indexOf('# Fleet-managed terminal execution profile')).trimEnd() + '\n';
      writeFileSync(h.yamlPath, legacy, { mode: 0o600 });
      expect(() => h.tx.commit(h.instance.id, tuple, 'allowed-digest')).toThrow('FAULT_AT_' + phase);
      new FleetProfileTransaction({ root: h.root, authorize: () => {} }).recoverBeforeReadOrStart();
      expect(readFileSync(h.yamlPath, 'utf8')).toBe(legacy);
      expect(readFileSync(h.statePath, 'utf8')).toBe(h.before.json);
    },
  );

  it.each([
    { description: 'a custom unmanaged terminal section', edit: (yaml: string) => yaml + '\nterminal:\n  sandbox:\n    mode: docker\n' },
    { description: 'a forged generator header', edit: (yaml: string) => yaml.replace('# Generated by the FolderForge fleet provisioner.', '# Custom YAML') },
    { description: 'duplicate policy defaults', edit: (yaml: string) => yaml + '\npolicy:\n  defaultMode: "danger"\n' },
  ])('refuses to migrate $description or change existing credentials', ({ edit }) => {
    const h = fixture();
    const legacy = h.before.yaml.slice(0, h.before.yaml.indexOf('# Fleet-managed terminal execution profile')).trimEnd() + '\n';
    const unsafe = edit(legacy);
    writeFileSync(h.yamlPath, unsafe, { mode: 0o600 });
    expect(() => h.tx.commit(h.instance.id, tuple, 'allowed-digest')).toThrow('UNMANAGED_FLEET_YAML');
    expect(readFileSync(h.yamlPath, 'utf8')).toBe(unsafe);
    expect(readFileSync(h.statePath, 'utf8')).toBe(h.before.json);
  });

  it('preserves YAML credentials while changing only requested tuple', () => {
    const h = fixture();
    const updated = h.tx.commit(h.instance.id, tuple, 'allowed-digest');
    expect(updated.toolsPreset).toBe('full');
    expect(updated.policyMode).toBe('danger');
    expect(updated.terminalExecution).toBe('trusted-host');
    const yaml = readFileSync(h.yamlPath, 'utf8');
    expect(yaml).toMatch(/requireInDanger: false/);
    expect(yaml).toMatch(/defaultMode: "danger"/);
    expect(yaml).toMatch(/apiKeys:/);
    expect(yaml).toContain(h.before.yaml.match(/ffk_[A-Za-z0-9_-]+/)?.[0] ?? 'NOT_FOUND');
    expect(readFileSync(h.statePath, 'utf8')).toContain('"toolsPreset": "full"');
  });

  it.each(['prepared', 'yaml-renamed', 'state-renamed'] as const)(
    'recovers the old coherent tuple after a crash at %s', (phase) => {
      const h = fixture(phase);
      expect(() => h.tx.commit(h.instance.id, tuple, 'allowed-digest')).toThrow(`FAULT_AT_${phase}`);
      const reloaded = new FleetProfileTransaction({ root: h.root, authorize: () => {} });
      reloaded.recoverBeforeReadOrStart();
      expect(readFileSync(h.yamlPath, 'utf8')).toBe(h.before.yaml);
      expect(readFileSync(h.statePath, 'utf8')).toBe(h.before.json);
    },
  );

  it('reclaims a demonstrably dead writer lock before recovering PREPARED journal', () => {
    const h = fixture('yaml-renamed');
    expect(() => h.tx.commit(h.instance.id, tuple, 'allowed-digest')).toThrow('FAULT_AT_yaml-renamed');
    const lock = join(h.root, '.folderforge', 'fleet-profile.lock');
    writeFileSync(lock, '2147483646', { mode: 0o600 });
    const restarted = new FleetProfileTransaction({ root: h.root, authorize: () => {} });
    restarted.recoverBeforeReadOrStart();
    expect(readFileSync(h.yamlPath, 'utf8')).toBe(h.before.yaml);
    expect(readFileSync(h.statePath, 'utf8')).toBe(h.before.json);
    expect(() => lstatSync(lock)).toThrow();
  });

  it('never reclaims a lock owned by an OS process that is still alive', () => {
    const h = fixture('prepared');
    expect(() => h.tx.commit(h.instance.id, tuple, 'allowed-digest')).toThrow('FAULT_AT_prepared');
    const lock = join(h.root, '.folderforge', 'fleet-profile.lock');
    writeFileSync(lock, String(process.pid), { mode: 0o600 });
    const competing = new FleetProfileTransaction({ root: h.root, authorize: () => {} });
    expect(() => competing.recoverBeforeReadOrStart()).toThrow('FLEET_PROFILE_BUSY');
    expect(readFileSync(lock, 'utf8')).toBe(String(process.pid));
  });

  it('recovers committed new values after crash before final cleanup', () => {
    const h = fixture('committed');
    expect(() => h.tx.commit(h.instance.id, tuple, 'allowed-digest')).toThrow('FAULT_AT_committed');
    const tx = new FleetProfileTransaction({ root: h.root, authorize: () => {} });
    tx.recoverBeforeReadOrStart();
    const fleetState = JSON.parse(readFileSync(h.statePath, 'utf8'));
    expect(fleetState.instances[0].toolsPreset).toBe('full');
    expect(readFileSync(h.yamlPath, 'utf8')).toMatch(/requireInDanger: false/);
  });

  it('fails closed on invalid approval without touching any persisted file', () => {
    const h = fixture();
    expect(() => h.tx.commit(h.instance.id, tuple, 'denied')).toThrow('CONSENT_REQUIRED');
    expect(readFileSync(h.yamlPath, 'utf8')).toBe(h.before.yaml);
    expect(readFileSync(h.statePath, 'utf8')).toBe(h.before.json);
  });

  it('rejects symlink replacement and never follows an unsafe YAML pointer', () => {
    const h = fixture();
    rmSync(h.yamlPath);
    symlinkSync(h.statePath, h.yamlPath);
    expect(() => h.tx.commit(h.instance.id, tuple, 'allowed-digest')).toThrow();
    expect(lstatSync(h.yamlPath).isSymbolicLink()).toBe(true);
    expect(readFileSync(h.statePath, 'utf8')).toBe(h.before.json);
  });

  it('halts on corrupt recovery journal instead of allowing a Fleet start', () => {
    const h = fixture();
    const journal = join(h.root, '.folderforge', 'fleet-profile.journal');
    writeFileSync(journal, '{bad-json', { mode: 0o600 });
    expect(() => h.tx.recoverBeforeReadOrStart()).toThrow('RECOVERY_REQUIRED');
    expect(readFileSync(h.yamlPath, 'utf8')).toBe(h.before.yaml);
  });
});

// This primitive deliberately accepts only a server-side preparation callback.
// Owner proof, the filesystem attachment, and fresh grant are checked by its caller.
describe('crash-consistent Fleet reattachment transaction', () => {
  function setup(phase?: 'prepared' | 'yaml-renamed' | 'state-renamed' | 'committed') {
    const h = fixture(phase);
    const siblingPath = join(h.root, 'sibling');
    mkdirSync(siblingPath);
    const sibling = new FleetManager(h.root).create({ projectPath: siblingPath }).instance;
    const siblingYamlPath = join(h.root, '.folderforge', 'fleet', sibling.id + '.yaml');
    const beforeState = readFileSync(h.statePath, 'utf8');
    const siblingYaml = readFileSync(siblingYamlPath, 'utf8');
    const expectedInventory = JSON.stringify(JSON.parse(beforeState).instances);
    const newRoot = join(h.root, 'renamed');
    const prepare = (record: typeof h.instance, beforeYaml: string) => ({
      updated: { ...record, projectPath: newRoot },
      afterYaml: beforeYaml.replaceAll(JSON.stringify(record.projectPath), JSON.stringify(newRoot)),
      approvedDigest: 'fresh-owner-grant',
    });
    return { ...h, sibling, siblingYamlPath, siblingYaml, beforeState, expectedInventory, newRoot, prepare };
  }

  it('journals a new attachment under the original Fleet ID, preserving every sibling row and config byte', () => {
    const h = setup();
    const updated = h.tx.commitReattachment(h.instance.id, h.expectedInventory, h.prepare);
    expect(updated.id).toBe(h.instance.id);
    expect(updated.projectPath).toBe(h.newRoot);
    const before = JSON.parse(h.beforeState).instances;
    expect(JSON.parse(readFileSync(h.statePath, 'utf8')).instances).toEqual([updated, before[1]]);
    expect(readFileSync(h.yamlPath, 'utf8')).toBe(h.prepare(h.instance, h.before.yaml).afterYaml);
    expect(readFileSync(h.siblingYamlPath, 'utf8')).toBe(h.siblingYaml);
  });

  it('rejects stale whole-inventory CAS before invoking preparation or writing', () => {
    const h = setup();
    let prepared = false;
    expect(() => h.tx.commitReattachment(h.instance.id, JSON.stringify(JSON.parse(h.before.json).instances), (record, yaml) => {
      prepared = true;
      return h.prepare(record, yaml);
    })).toThrow('FLEET_INVENTORY_STALE_WRITER');
    expect(prepared).toBe(false);
    expect(readFileSync(h.statePath, 'utf8')).toBe(h.beforeState);
    expect(readFileSync(h.yamlPath, 'utf8')).toBe(h.before.yaml);
  });

  it('refuses a competing writer during preparation, before journal publication', () => {
    const h = setup();
    const competing = new FleetProfileTransaction({ root: h.root, authorize: () => {} });
    h.tx.commitReattachment(h.instance.id, h.expectedInventory, (record, yaml, inventory) => {
      expect(inventory).toHaveLength(2);
      expect(() => competing.commitReattachment(h.sibling.id, h.expectedInventory, h.prepare)).toThrow('FLEET_PROFILE_BUSY');
      expect(readFileSync(h.statePath, 'utf8')).toBe(h.beforeState);
      return h.prepare(record, yaml);
    });
    expect(JSON.parse(readFileSync(h.statePath, 'utf8')).instances[1].id).toBe(h.sibling.id);
  });

  it('reports lock ownership only for this transaction during synchronous mutations', () => {
    const h = setup();
    const competing = new FleetProfileTransaction({ root: h.root, authorize: () => {} });
    expect(h.tx.mutationLockHeld).toBe(false);
    expect(competing.mutationLockHeld).toBe(false);
    expect(() => h.tx.commitReattachment(h.instance.id, h.expectedInventory, () => {
      expect(h.tx.mutationLockHeld).toBe(true);
      expect(competing.mutationLockHeld).toBe(false);
      expect(() => competing.runGuardedMutation(() => {})).toThrow('FLEET_PROFILE_BUSY');
      throw new Error('FAULT_DURING_PREPARE');
    })).toThrow('FAULT_DURING_PREPARE');
    expect(h.tx.mutationLockHeld).toBe(false);
    expect(competing.runGuardedMutation(() => competing.mutationLockHeld)).toBe(true);
    expect(competing.mutationLockHeld).toBe(false);
  });

  it('rejects a substituted Fleet ID without touching disk', () => {
    const h = setup();
    expect(() => h.tx.commitReattachment(h.instance.id, h.expectedInventory, (record, yaml) => {
      const candidate = h.prepare(record, yaml);
      return { ...candidate, updated: { ...candidate.updated, id: h.sibling.id } };
    })).toThrow('INVALID_FLEET_REATTACHMENT');
    expect(readFileSync(h.statePath, 'utf8')).toBe(h.beforeState);
    expect(readFileSync(h.yamlPath, 'utf8')).toBe(h.before.yaml);
  });

  it('rejects attempted mutation of an unrelated row by preparation', () => {
    const h = setup();
    expect(() => h.tx.commitReattachment(h.instance.id, h.expectedInventory, (record, yaml, inventory) => {
      inventory[1].name = 'Tampered sibling';
      return h.prepare(record, yaml);
    })).toThrow('INVALID_FLEET_REATTACHMENT');
    expect(readFileSync(h.statePath, 'utf8')).toBe(h.beforeState);
    expect(readFileSync(h.siblingYamlPath, 'utf8')).toBe(h.siblingYaml);
  });

  it('detects inventory changed during preparation before publishing a journal', () => {
    const h = setup();
    const unrelatedWrite = JSON.parse(h.beforeState);
    unrelatedWrite.instances[1].name = 'Noncooperating writer';
    const latest = JSON.stringify(unrelatedWrite, null, 2);
    expect(() => h.tx.commitReattachment(h.instance.id, h.expectedInventory, (record, yaml) => {
      writeFileSync(h.statePath, latest, { mode: 0o600 });
      return h.prepare(record, yaml);
    })).toThrow('FLEET_INVENTORY_STALE_WRITER');
    expect(readFileSync(h.statePath, 'utf8')).toBe(latest);
    expect(readFileSync(h.yamlPath, 'utf8')).toBe(h.before.yaml);
    expect(() => lstatSync(join(h.root, '.folderforge', 'fleet-profile.journal'))).toThrow();
  });

  it.skipIf(process.platform === 'win32')('refuses a dangling journal instead of replacing it', () => {
    const h = setup();
    const journal = join(h.root, '.folderforge', 'fleet-profile.journal');
    symlinkSync('missing', journal);
    expect(() => h.tx.commitReattachment(h.instance.id, h.expectedInventory, h.prepare)).toThrow('RECOVERY_REQUIRED');
    expect(lstatSync(journal).isSymbolicLink()).toBe(true);
    expect(readFileSync(h.statePath, 'utf8')).toBe(h.beforeState);
    expect(readFileSync(h.yamlPath, 'utf8')).toBe(h.before.yaml);
  });

  it('durably fences the old attachment before any grant side effect, retaining the fence even if approval throws', () => {
    const h = setup();
    let approved = false;
    expect(() => h.tx.commitReattachment(h.instance.id, h.expectedInventory, (record, yaml) => {
      const candidate = h.prepare(record, yaml);
      return {
        ...candidate, updated: { ...candidate.updated, workspaceReattached: true },
        fenceBefore: { ...record, workspaceReattached: true },
        approvedDigest: () => {
          approved = true;
          const persisted = JSON.parse(readFileSync(h.statePath, 'utf8'));
          expect(persisted.instances).toEqual([{ ...record, workspaceReattached: true }, h.sibling]);
          expect(readFileSync(h.yamlPath, 'utf8')).toBe(h.before.yaml);
          expect(h.tx.mutationLockHeld).toBe(true);
          throw new Error('FAULT_DURING_APPROVAL');
        },
      };
    })).toThrow('FAULT_DURING_APPROVAL');
    expect(approved).toBe(true);
    expect(new FleetManager(h.root).get(h.instance.id)).toMatchObject({ projectPath: h.instance.projectPath, workspaceReattached: true });
    expect(readFileSync(h.yamlPath, 'utf8')).toBe(h.before.yaml);
    expect(() => lstatSync(join(h.root, '.folderforge', 'fleet-profile.journal'))).toThrow();
  });

  it('rejects a deferred grant callback without a durable old-attachment fence', () => {
    const h = setup();
    let approved = false;
    expect(() => h.tx.commitReattachment(h.instance.id, h.expectedInventory, (record, yaml) => ({
      ...h.prepare(record, yaml),
      approvedDigest: () => { approved = true; return 'grant'; },
    }))).toThrow('INVALID_FLEET_REATTACHMENT');
    expect(approved).toBe(false);
    expect(readFileSync(h.statePath, 'utf8')).toBe(h.beforeState);
  });

  it('rejects a fence that changes anything except the permanent marker, before grant side effects', () => {
    const h = setup();
    let approved = false;
    expect(() => h.tx.commitReattachment(h.instance.id, h.expectedInventory, (record, yaml) => {
      const candidate = h.prepare(record, yaml);
      return {
        ...candidate, updated: { ...candidate.updated, workspaceReattached: true },
        fenceBefore: { ...record, workspaceReattached: true, projectPath: h.newRoot },
        approvedDigest: () => { approved = true; return 'grant'; },
      };
    })).toThrow('INVALID_FLEET_REATTACHMENT');
    expect(approved).toBe(false);
    expect(readFileSync(h.statePath, 'utf8')).toBe(h.beforeState);
    expect(readFileSync(h.yamlPath, 'utf8')).toBe(h.before.yaml);
  });

  it.each(['prepared', 'yaml-renamed', 'state-renamed', 'committed'] as const)(
    'retains the old-attachment fence after grant issuance and fault at %s', phase => {
      const h = setup(phase);
      const before = JSON.parse(h.beforeState).instances;
      expect(() => h.tx.commitReattachment(h.instance.id, h.expectedInventory, (record, yaml) => {
        const candidate = h.prepare(record, yaml);
        return {
          ...candidate, updated: { ...candidate.updated, workspaceReattached: true },
          fenceBefore: { ...record, workspaceReattached: true },
          approvedDigest: () => {
            expect(JSON.parse(readFileSync(h.statePath, 'utf8')).instances).toEqual([{ ...before[0], workspaceReattached: true }, before[1]]);
            return 'fresh-owner-grant';
          },
        };
      })).toThrow('FAULT_AT_' + phase);
      new FleetProfileTransaction({ root: h.root, authorize: () => {} }).recoverBeforeReadOrStart();
      const expected = phase === 'committed' ? h.prepare(h.instance, h.before.yaml).updated : before[0];
      expect(JSON.parse(readFileSync(h.statePath, 'utf8')).instances).toEqual([{ ...expected, workspaceReattached: true }, before[1]]);
      expect(readFileSync(h.yamlPath, 'utf8')).toBe(phase === 'committed' ? h.prepare(h.instance, h.before.yaml).afterYaml : h.before.yaml);
      expect(readFileSync(h.siblingYamlPath, 'utf8')).toBe(h.siblingYaml);
    },
  );

  it.each(['prepared', 'yaml-renamed', 'state-renamed', 'committed'] as const)(
    'recovers coherent attachment and identical sibling after fault at %s', phase => {
      const h = setup(phase);
      expect(() => h.tx.commitReattachment(h.instance.id, h.expectedInventory, h.prepare)).toThrow('FAULT_AT_' + phase);
      new FleetProfileTransaction({ root: h.root, authorize: () => {} }).recoverBeforeReadOrStart();
      const before = JSON.parse(h.beforeState).instances;
      const expected = phase === 'committed' ? [h.prepare(h.instance, h.before.yaml).updated, before[1]] : before;
      expect(JSON.parse(readFileSync(h.statePath, 'utf8')).instances).toEqual(expected);
      expect(readFileSync(h.yamlPath, 'utf8')).toBe(phase === 'committed' ? h.prepare(h.instance, h.before.yaml).afterYaml : h.before.yaml);
      expect(readFileSync(h.siblingYamlPath, 'utf8')).toBe(h.siblingYaml);
      expect(() => lstatSync(join(h.root, '.folderforge', 'fleet-profile.journal'))).toThrow();
    },
  );
});
