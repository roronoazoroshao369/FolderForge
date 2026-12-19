import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FleetManager } from '../../src/provisioner/fleet-manager.js';
import { TrustedHostStore } from '../../src/operator/trusted-host-store.js';
import { TrustedHostConsentService } from '../../src/operator/trusted-host-consent.js';
import type { FleetProfileTuple } from '../../src/operator/trusted-host-scope.js';
import { WorkspaceContextResolver } from '../../src/workspace/workspace-context.js';
import { agentPrincipalFromCredential } from '../../src/core/principal.js';

const owner = { id: 'credential:owner', role: 'admin' };
const tuple = { toolsPreset: 'full', policyMode: 'danger', terminalExecution: 'trusted-host' } as const;
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture(authMode: 'token' | 'api-key' = 'token', failAudit = false, profile: FleetProfileTuple = tuple) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ff-reattach-')));
  roots.push(root);
  const project = join(root, 'project');
  const destination = join(root, 'renamed');
  mkdirSync(project);
  writeFileSync(join(project, 'sentinel'), 'same directory');
  const fleet = new FleetManager(root, {
    mainJs: fileURLToPath(import.meta.url), spawn: () => ({ sessionId: 'session', pid: 900000 }),
    isAlive: () => false, stopSession: () => {},
  });
  const created = fleet.create({ projectPath: project, authMode });
  const uid = process.getuid?.() ?? 0;
  let frozen = false;
  const store = new TrustedHostStore({ operatorRoot: join(root, 'operator'), currentUid: uid, now: Date.now });
  const service = new TrustedHostConsentService({ fleet, store, installationId: 'fixture', serviceUid: uid,
    now: Date.now, isWriteFrozen: () => frozen, recordAudit: (event, required) => {
      if (failAudit && required && event === 'trusted_host_reattachment_requested') throw new Error('AUDIT_UNAVAILABLE');
    } });
  fleet.bindTrustedHostConsent(service);
  const id = created.instance.id;
  const request = service.requestProfile(id, profile, owner);
  const pending = store.readPending(request.requestId)!;
  store.consumeLocalApproval(pending.requestId, pending.scopeHash);
  fleet.updateProfileAtomically(id, profile, service);
  const principal = agentPrincipalFromCredential(created.apiKey ?? created.token);
  const resolver = new WorkspaceContextResolver(fleet, service);
  return { root, project, destination, fleet, store, service, id, pending, principal, resolver,
    freeze: () => { frozen = true; },
    reattach: (path = destination) => service.reattachAuthenticatedDashboard(id, pending.requestId, path, owner) };
}

describe.skipIf(process.platform === 'win32')('owner-approved workspace reattachment', () => {
  it.each(['token', 'api-key'] as const)('preserves Fleet ID and directory, replaces grant and %s credential', authMode => {
    const h = fixture(authMode);
    h.fleet.start(h.id);
    const binding = h.resolver.bind(h.id, h.principal);
    h.fleet.stop(h.id);
    renameSync(h.project, h.destination);
    const result = h.reattach();
    expect(result.instance).toMatchObject({ id: h.id, projectPath: h.destination, state: 'stopped', authMode });
    expect(readFileSync(join(h.destination, 'sentinel'), 'utf8')).toBe('same directory');
    expect(h.store.readGrantByScope(h.pending.scopeHash)).toBeNull();
    expect(new FleetManager(h.root).get(h.id).projectPath).toBe(h.destination);
    const grant = h.service.resolveWorkspaceGrant(h.id, tuple, true);
    expect(grant.grantId).not.toBe(h.pending.requestId);
    expect(h.service.status(h.id, h.pending.requestId).status).not.toBe('approved');
    expect(h.service.status(h.id)).toMatchObject({status: 'approved', requestId: result.grantId});
    expect(grant.grantRevision).toBeGreaterThan(h.pending.identity.revocationGeneration);
    const yaml = readFileSync(join(h.root, '.folderforge', 'fleet', h.id + '.yaml'), 'utf8');
    expect(yaml).toContain(JSON.stringify(h.destination));
    expect(yaml).toContain(JSON.stringify(result.credential));
    expect(yaml).not.toContain(JSON.stringify(h.project));
    h.fleet.start(h.id);
    expect(() => h.resolver.resolve(binding, h.principal)).toThrow();
    expect(() => h.resolver.bind(h.id, h.principal)).toThrow('WORKSPACE_CREDENTIAL_REQUIRED');
    const principal = agentPrincipalFromCredential(result.credential);
    expect(h.resolver.resolve(h.resolver.bind(h.id, principal), principal).canonicalRoot).toBe(h.destination);
  });

  it('rejects a legacy vibe-lite grant before any reattachment fencing, then accepts fresh owner authority', () => {
    const profile = { ...tuple, toolsPreset: 'vibe-lite' };
    const h = fixture('token', false, profile);
    const { vibeLiteSurfaceRevision: _legacy, ...identity } = h.pending.identity;
    const oldHash = createHash('sha256').update(JSON.stringify([
      'folderforge-trusted-host-scope-v2',
      identity.installationId, identity.serviceUid, identity.instanceId,
      identity.workspaceRealpath, identity.authMode, identity.revocationGeneration,
      profile.toolsPreset, profile.policyMode, profile.terminalExecution, identity.workspaceFingerprint,
    ])).digest('hex');
    const legacyId = 'req_legacy-vibe-reattach';
    const operatorRoot = join(h.root, 'operator');
    writeFileSync(join(operatorRoot, 'pending', legacyId + '.json'), JSON.stringify({
      ...h.pending, identity, requestId: legacyId, scopeHash: oldHash, consumedAt: h.pending.createdAt,
    }), { mode: 0o600 });
    writeFileSync(join(operatorRoot, 'grants', oldHash + '.json'), JSON.stringify({
      schemaVersion: 1, requestId: legacyId, instanceId: h.id, scopeHash: oldHash,
      tuple: profile, identity, approvedAt: h.pending.createdAt,
    }), { mode: 0o600 });
    expect(h.store.readGrantByScope(oldHash)?.requestId).toBe(legacyId);
    const fleetState = join(h.root, '.folderforge', 'fleet.json');
    const fleetConfig = join(h.root, '.folderforge', 'fleet', h.id + '.yaml');
    const stateBefore = readFileSync(fleetState, 'utf8');
    const configBefore = readFileSync(fleetConfig, 'utf8');
    renameSync(h.project, h.destination);

    expect(() => h.service.reattachAuthenticatedDashboard(h.id, legacyId, h.destination, owner))
      .toThrow('CONSENT_GRANT_UNAVAILABLE');
    expect(h.store.readGrantByScope(oldHash)?.requestId).toBe(legacyId);
    expect(h.store.currentRevocationGeneration(identity)).toBe(identity.revocationGeneration);
    expect(readFileSync(fleetState, 'utf8')).toBe(stateBefore);
    expect(readFileSync(fleetConfig, 'utf8')).toBe(configBefore);
    expect(new FleetManager(h.root).get(h.id)).toMatchObject({ projectPath: h.project });
    expect(new FleetManager(h.root).get(h.id).workspaceReattached).toBeUndefined();

    const attached = h.reattach();
    expect(attached.instance).toMatchObject({ id: h.id, projectPath: h.destination, workspaceReattached: true });
    expect(h.service.resolveWorkspaceGrant(h.id, profile, true)).toMatchObject({
      grantId: attached.grantId, grantRevision: identity.revocationGeneration + 1,
    });
    expect(h.store.readGrantByScope(oldHash)).toBeNull();
    expect(readFileSync(join(h.destination, 'sentinel'), 'utf8')).toBe('same directory');
  });

  it('does not adopt a newer independent revoke while creating fresh authority', () => {
    const h = fixture();
    renameSync(h.project, h.destination);
    const revoke = h.store.revokeForReattachment.bind(h.store);
    vi.spyOn(h.store, 'revokeForReattachment').mockImplementation(identity => {
      const generation = revoke(identity);
      h.store.revoke({ ...identity, revocationGeneration: generation });
      return generation;
    });
    expect(() => h.reattach()).toThrow('CONSENT_REVOKED');
    expect(h.store.readGrantByScope(h.pending.scopeHash)).toBeNull();
    const recovered = new FleetManager(h.root, {
      allowTrustedHostExecution: true, mainJs: fileURLToPath(import.meta.url), spawn: () => {
        throw new Error('MUST_NOT_SPAWN');
      },
    });
    // Failure occurred before the main journal, but the irreversible fence
    // must already have been persisted. Even rename-back cannot revive authority.
    renameSync(h.destination, h.project);
    expect(recovered.get(h.id)).toMatchObject({ projectPath: h.project, workspaceReattached: true });
    expect(() => recovered.start(h.id)).toThrow('TRUSTED_HOST_CONSENT_REQUIRED');
  });

  it('refuses reattachment when durable owner audit fails before grant fencing', () => {
    const h = fixture('token', true);
    renameSync(h.project, h.destination);
    expect(() => h.reattach()).toThrow('AUDIT_UNAVAILABLE');
    expect(h.store.readGrantByScope(h.pending.scopeHash)).not.toBeNull();
    const reloaded = new FleetManager(h.root).get(h.id);
    expect(reloaded.projectPath).toBe(h.project);
    expect(reloaded.workspaceReattached).toBeUndefined();
  });

  it('rejects a stale manager attempting to restore old config or inventory', () => {
    const h = fixture();
    const stale = new FleetManager(h.root);
    renameSync(h.project, h.destination);
    h.reattach();
    const originalYaml = readFileSync(join(h.root, '.folderforge', 'fleet', h.id + '.yaml'), 'utf8');
    expect(() => stale.rotateCredential(h.id)).toThrow('FLEET_PROFILE_STALE_WRITER');
    mkdirSync(join(h.root, 'sibling'));
    expect(() => stale.create({ projectPath: join(h.root, 'sibling') })).toThrow('FLEET_INVENTORY_STALE_WRITER');
    expect(readFileSync(join(h.root, '.folderforge', 'fleet', h.id + '.yaml'), 'utf8')).toBe(originalYaml);
    expect(new FleetManager(h.root).list()).toHaveLength(1);
  });

  it.each(['replacement', 'symlink', 'old-path-exists', 'wrong-owner', 'frozen', 'active', 'stale-inventory', 'duplicate'] as const)('refuses %s without changing original grant or attachment', change => {
      const h = fixture();
      if (change === 'active') h.fleet.start(h.id);
      renameSync(h.project, h.destination);
      let target = h.destination;
      if (change === 'replacement') {
        renameSync(h.destination, join(h.root, 'original'));
        mkdirSync(h.destination);
      } else if (change === 'symlink') {
        target = join(h.root, 'alias');
        symlinkSync(h.destination, target);
      } else if (change === 'old-path-exists') mkdirSync(h.project);
      else if (change === 'frozen') h.freeze();
      else if (change === 'stale-inventory' || change === 'duplicate') {
        const other = change === 'duplicate' ? h.fleet : new FleetManager(h.root);
        const path = change === 'duplicate' ? h.destination : join(h.root, 'other');
        if (change !== 'duplicate') mkdirSync(path);
        other.create({ projectPath: path });
      }
      const action = change === 'wrong-owner'
        ? () => h.service.reattachAuthenticatedDashboard(h.id, h.pending.requestId, target, { id: 'local:dashboard-admin', role: 'admin' })
        : () => h.reattach(target);
      const expected = {
        replacement: 'CONSENT_WORKSPACE_CHANGED', symlink: 'CONSENT_WORKSPACE_CHANGED',
        'old-path-exists': 'FLEET_OLD_WORKSPACE_EXISTS', 'wrong-owner': 'HOST_OPERATOR_AUTH_REQUIRED',
        frozen: 'WRITE_FREEZE_ACTIVE', active: 'FLEET_REATTACHMENT_NOT_QUIESCENT',
        'stale-inventory': 'FLEET_INVENTORY_STALE_WRITER', duplicate: 'FLEET_WORKSPACE_ALREADY_ATTACHED',
      }[change];
      expect(action).toThrow(expected);
      expect(new FleetManager(h.root).get(h.id).projectPath).toBe(h.project);
      expect(h.store.readGrantByScope(h.pending.scopeHash)).not.toBeNull();
    });
});
