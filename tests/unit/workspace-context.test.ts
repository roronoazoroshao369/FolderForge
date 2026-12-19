import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentPrincipalFromCredential } from '../../src/core/principal.js';
import { TrustedHostConsentService } from '../../src/operator/trusted-host-consent.js';
import { TrustedHostStore } from '../../src/operator/trusted-host-store.js';
import { FleetManager } from '../../src/provisioner/fleet-manager.js';
import { FleetProfileTransaction } from '../../src/provisioner/fleet-profile-transaction.js';
import { WorkspaceContextResolver, type ManagedWorkspaceLaunch } from '../../src/workspace/workspace-context.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture(authMode: 'token' | 'api-key' = 'token') {
  const root = mkdtempSync(join(tmpdir(), 'ff-context-'));
  roots.push(root);
  const project = join(root, 'repo');
  mkdirSync(project);
  let session = 0;
  let now = Date.now();
  const clock = () => now;
  const fleet = new FleetManager(root, {
    mainJs: fileURLToPath(import.meta.url), allowTrustedHostExecution: true,
    spawn: () => ({ sessionId: 'executor-' + ++session, pid: 900001 }), isAlive: () => false, stopSession: () => {},
  });
  const tuple = { toolsPreset: 'full', policyMode: 'dev', terminalExecution: 'trusted-host' } as const;
  const created = fleet.create({ projectPath: project, ...tuple, authMode });
  const id = created.instance.id;
  const credential = (created.apiKey ?? created.token)!;
  const principal = agentPrincipalFromCredential(credential);
  const uid = process.getuid?.() ?? 0;
  const store = new TrustedHostStore({ operatorRoot: join(root, 'operator'), currentUid: uid, now: clock });
  const consent = new TrustedHostConsentService({ fleet, store, installationId: 'fixture',
    serviceUid: uid, now: clock, isWriteFrozen: () => false, recordAudit: () => {} });
  function approve(policyMode: string = tuple.policyMode) {
    const req = consent.requestProfile(id, { ...tuple, policyMode }, { id: 'credential:owner', role: 'admin' });
    const pending = store.readPending(req.requestId)!;
    store.consumeLocalApproval(req.requestId, pending.scopeHash);
    return pending;
  }
  const pending = approve();
  fleet.start(id);
  const resolver = new WorkspaceContextResolver(fleet, consent, clock);
  const launch = (): ManagedWorkspaceLaunch => {
    const record = fleet.get(id);
    const grant = consent.resolveWorkspaceGrant(id, {
      toolsPreset: record.toolsPreset, policyMode: record.policyMode, terminalExecution: 'trusted-host',
    }, true);
    return Object.freeze({
      ...grant,
      instanceId: id, leaseId: record.leaseId!, executorSessionId: record.sessionId!, pid: record.pid!,
      authMode, toolsPreset: record.toolsPreset, policyMode: record.policyMode, terminalExecution: 'trusted-host',
      tokenSha256: record.tokenSha256!,
    });
  };
  return { root, project, fleet, consent, id, principal, pending, store, approve, resolver,
    verifiedCredentialSha256: createHash('sha256').update(credential).digest('hex'), launch,
    expire: () => { now += 86_400_000; } };
}

describe('server-issued trusted-host workspace context', () => {
  it('refuses a consent service backed by a different registry', () => {
    const h = fixture();
    const other = fixture();
    expect(() => new WorkspaceContextResolver(h.fleet, other.consent)).toThrow('WORKSPACE_REGISTRY_MISMATCH');
  });

  it.skipIf(process.platform === 'win32')('denies a dangling journal link without recovering it', () => {
    const h = fixture();
    const binding = h.resolver.bind(h.id, h.principal);
    symlinkSync('missing', join(h.root, '.folderforge/fleet-profile.journal'));
    expect(() => h.resolver.resolve(binding, h.principal)).toThrow('FLEET_PROFILE_BUSY');
  });

  it('denies new and existing bindings while a cooperating Fleet writer holds its lock before PREPARED', () => {
    const h = fixture();
    const binding = h.resolver.bind(h.id, h.principal);
    const lock = join(h.root, '.folderforge', 'fleet-profile.lock');
    const transaction = new FleetProfileTransaction({ root: h.root, authorize: () => {} });
    transaction.runGuardedMutation(() => {
      const lockBefore = readFileSync(lock, 'utf8');
      expect(existsSync(join(h.root, '.folderforge', 'fleet-profile.journal'))).toBe(false);
      expect(() => h.resolver.bind(h.id, h.principal)).toThrow('FLEET_PROFILE_BUSY');
      expect(() => h.resolver.resolve(binding, h.principal)).toThrow('FLEET_PROFILE_BUSY');
      expect(readFileSync(lock, 'utf8')).toBe(lockBefore);
    });
    expect(existsSync(lock)).toBe(false);
    expect(h.resolver.resolve(binding, h.principal).grantId).toBe(h.pending.requestId);
  });

  it('denies a lock recovery guard without attempting recovery or adopting another writer', () => {
    const h = fixture();
    const binding = h.resolver.bind(h.id, h.principal);
    const recoveryGuard = join(h.root, '.folderforge', 'fleet-profile.lock.reclaim');
    writeFileSync(recoveryGuard, 'recovery in progress', { mode: 0o600 });
    expect(() => h.resolver.bind(h.id, h.principal)).toThrow('FLEET_PROFILE_BUSY');
    expect(() => h.resolver.resolve(binding, h.principal)).toThrow('FLEET_PROFILE_BUSY');
    expect(readFileSync(recoveryGuard, 'utf8')).toBe('recovery in progress');
    unlinkSync(recoveryGuard);
    expect(h.resolver.resolve(binding, h.principal).grantId).toBe(h.pending.requestId);
  });

  it('rechecks the mutation fence after reading the authoritative inventory', () => {
    const h = fixture();
    const binding = h.resolver.bind(h.id, h.principal);
    const lock = join(h.root, '.folderforge', 'fleet-profile.lock');
    const assertInventoryCurrent = h.fleet.assertDeletionInventoryCurrent.bind(h.fleet);
    const writer = vi.spyOn(h.fleet, 'assertDeletionInventoryCurrent').mockImplementationOnce(() => {
      assertInventoryCurrent();
      writeFileSync(lock, String(process.pid), { mode: 0o600 });
    });
    expect(() => h.resolver.resolve(binding, h.principal)).toThrow('FLEET_PROFILE_BUSY');
    expect(readFileSync(lock, 'utf8')).toBe(String(process.pid));
    writer.mockRestore();
    unlinkSync(lock);
    expect(h.resolver.resolve(binding, h.principal).grantId).toBe(h.pending.requestId);
  });

  it('requires a current owner grant despite legacy startup opt-in and rejects another issuer', () => {
    const h = fixture();
    const other = fixture();
    const binding = h.resolver.bind(h.id, h.principal);
    expect(() => other.resolver.resolve(binding, h.principal)).toThrow('WORKSPACE_BINDING_INVALID');
    h.store.revoke(h.pending.identity);
    expect(h.fleet.get(h.id).state).toBe('running');
    expect(() => h.resolver.bind(h.id, h.principal)).toThrow('TRUSTED_HOST_CONSENT_REQUIRED');
  });

  it.each(['token', 'api-key'] as const)('resolves owner consent and a logical executor for %s', mode => {
    const h = fixture(mode);
    const binding = h.resolver.bind(h.id, h.principal);
    const snapshot = h.resolver.resolve(binding, { ...h.principal });
    expect(snapshot).toMatchObject({ workspaceId: h.id, canonicalRoot: realpathSync(h.project),
      grantId: h.pending.requestId, grantRevision: h.pending.identity.revocationGeneration,
      principalId: h.principal.id, sessionId: null, executionMode: 'trusted-host', effectiveLimits: {} });
    expect(snapshot.capsuleId).toContain(h.fleet.get(h.id).leaseId);
    expect(Object.isFrozen(snapshot) && Object.isFrozen(snapshot.effectiveLimits) && Object.isFrozen(binding)).toBe(true);
    expect(JSON.stringify(binding)).toBe('{}');
    expect(h.resolver.resolve(binding, h.principal).operationId).not.toBe(snapshot.operationId);
    expect(snapshot.authority).toBe('legacy-logical');
    expect(() => h.resolver.resolve({ ...binding, canonicalRoot: '/' } as typeof binding, h.principal)).toThrow();
  });

  it.each(['token', 'api-key'] as const)('verifies full request credential and private launch authority for %s', mode => {
    const h = fixture(mode);
    const launch = h.launch();
    const principal = { ...h.principal, sessionId: 'mcp-A' };
    const result = h.resolver.authorizeManaged(launch, h.verifiedCredentialSha256, principal);
    expect(result).toMatchObject({ authority: 'managed-launch', workspaceId: h.id,
      canonicalRoot: realpathSync(h.project), grantId: h.pending.requestId,
      grantRevision: h.pending.identity.revocationGeneration, principalId: principal.id,
      sessionId: 'mcp-A', leaseId: launch.leaseId, executorSessionId: launch.executorSessionId,
      executorPid: launch.pid, authMode: mode, toolsPreset: 'full', policyMode: 'dev',
      effectiveLimits: {}, executionMode: 'trusted-host' });
    expect(Object.isFrozen(result) && Object.isFrozen(result.effectiveLimits)).toBe(true);
    expect(JSON.stringify(result)).not.toContain(h.verifiedCredentialSha256);
    const digest = h.verifiedCredentialSha256;
    // Same digest prefix as the authentic principal ID is insufficient.
    const collision = digest.slice(0, -1) + (digest.at(-1) === '0' ? '1' : '0');
    expect(() => h.resolver.authorizeManaged(launch, collision, principal)).toThrow('WORKSPACE_CREDENTIAL_REQUIRED');
    expect(() => h.resolver.authorizeManaged(launch, digest.slice(0, 24), principal)).toThrow('WORKSPACE_CREDENTIAL_REQUIRED');
    expect(() => h.resolver.authorizeManaged(launch, digest, { ...principal, role: 'admin' })).toThrow('WORKSPACE_CREDENTIAL_REQUIRED');
    expect(() => h.resolver.authorizeManaged(launch, digest, { ...principal, projectId: 'project:other' })).toThrow('WORKSPACE_PRINCIPAL_SCOPE_MISMATCH');
  });

  it.each(['leaseId', 'executorSessionId', 'pid', 'grantId', 'grantRevision', 'canonicalRoot', 'workspaceFingerprint', 'toolsPreset', 'policyMode', 'authMode', 'terminalExecution', 'tokenSha256'] as const)(
    'rejects a private READY tuple that differs in %s', field => {
      const h = fixture();
      const launch = h.launch();
      const wrong = { ...launch, [field]: typeof launch[field] === 'number' ? Number(launch[field]) + 1 : 'different' } as ManagedWorkspaceLaunch;
      expect(() => h.resolver.authorizeManaged(launch, h.verifiedCredentialSha256, h.principal)).not.toThrow();
      expect(() => h.resolver.authorizeManaged(wrong, h.verifiedCredentialSha256, h.principal)).toThrow('WORKSPACE_LAUNCH_STALE');
    },
  );

  it('denies an old managed launch after a same-credential restart and reauthorizes the fresh launch', () => {
    const h = fixture();
    const oldLaunch = h.launch();
    expect(h.resolver.authorizeManaged(oldLaunch, h.verifiedCredentialSha256, h.principal).authority).toBe('managed-launch');
    h.fleet.restart(h.id);
    expect(() => h.resolver.authorizeManaged(oldLaunch, h.verifiedCredentialSha256, h.principal)).toThrow('WORKSPACE_LAUNCH_STALE');
    const current = h.launch();
    expect(current.leaseId).not.toBe(oldLaunch.leaseId);
    expect(h.resolver.authorizeManaged(current, h.verifiedCredentialSha256, h.principal).leaseId).toBe(current.leaseId);
  });

  it('does not mix live launch snapshot with a changed post-grant Fleet record', () => {
    const h = fixture();
    const launch = h.launch();
    const read = h.fleet.getCurrentForAuthorization.bind(h.fleet);
    let reads = 0;
    const racingRead = vi.spyOn(h.fleet, 'getCurrentForAuthorization').mockImplementation(id => {
      const record = read(id);
      // The third read is the authority confirmation after owner's grant
      // lookup; model a cooperating writer presenting a newer snapshot.
      if (++reads === 3) return { ...record, sessionId: 'other-executor' };
      return record;
    });
    try {
      expect(() => h.resolver.authorizeManaged(launch, h.verifiedCredentialSha256, h.principal)).toThrow('WORKSPACE_BINDING_STALE');
    } finally {
      racingRead.mockRestore();
    }
    expect(h.resolver.authorizeManaged(launch, h.verifiedCredentialSha256, h.principal).leaseId).toBe(launch.leaseId);
  });

  it('refuses the old managed launch and credential after rotation and verified restart', () => {
    const h = fixture();
    const oldLaunch = h.launch();
    h.fleet.stop(h.id);
    const rotated = h.fleet.rotateCredential(h.id);
    const principal = agentPrincipalFromCredential(rotated.credential);
    const digest = createHash('sha256').update(rotated.credential).digest('hex');
    h.fleet.start(h.id);
    const current = h.launch();
    expect(() => h.resolver.authorizeManaged(oldLaunch, h.verifiedCredentialSha256, h.principal)).toThrow('WORKSPACE_CREDENTIAL_REQUIRED');
    expect(() => h.resolver.authorizeManaged(oldLaunch, digest, principal)).toThrow('WORKSPACE_LAUNCH_STALE');
    expect(() => h.resolver.authorizeManaged(current, h.verifiedCredentialSha256, principal)).toThrow('WORKSPACE_CREDENTIAL_REQUIRED');
    expect(h.resolver.authorizeManaged(current, digest, principal).principalId).toBe(principal.id);
  });

  it('revalidates live grant and directory identity on every managed request', () => {
    const h = fixture();
    const launch = h.launch();
    const digest = h.verifiedCredentialSha256;
    expect(h.resolver.authorizeManaged(launch, digest, h.principal).grantId).toBe(launch.grantId);
    h.store.revoke(h.pending.identity);
    expect(() => h.resolver.authorizeManaged(launch, digest, h.principal)).toThrow('TRUSTED_HOST_CONSENT_REQUIRED');
    const replacement = h.approve();
    expect(replacement.requestId).not.toBe(launch.grantId);
    expect(() => h.resolver.authorizeManaged(launch, digest, h.principal)).toThrow('WORKSPACE_LAUNCH_STALE');
    h.fleet.restart(h.id);
    const current = h.launch();
    expect(h.resolver.authorizeManaged(current, digest, h.principal).grantId).toBe(current.grantId);
    renameSync(h.project, join(h.root, 'old')); mkdirSync(h.project);
    expect(() => h.resolver.authorizeManaged(current, digest, h.principal)).toThrow('TRUSTED_HOST_CONSENT_REQUIRED');
  });

  it('requires the same authenticated static agent and exact protocol session', () => {
    const h = fixture();
    const principal = { ...h.principal, sessionId: 'mcp-A' };
    const binding = h.resolver.bind(h.id, principal);
    for (const changed of [h.principal, { ...principal, sessionId: 'mcp-B' }, { ...principal, role: 'admin' as const },
      { ...principal, id: 'credential:other' }, { ...principal, authMode: 'oauth' as const }, { ...principal, authMode: 'none' as const }]) {
      expect(() => h.resolver.resolve(binding, changed)).toThrow();
    }
    expect(h.resolver.resolve(binding, { ...principal }).sessionId).toBe('mcp-A');
    h.expire();
    expect(() => h.resolver.resolve(binding, principal)).toThrow();
  });

  it.each(['persisted session', 'digest suffix', 'pending journal', 'project scope', 'capsule scope'])('refuses changed %s', change => {
    const h = fixture();
    const binding = h.resolver.bind(h.id, h.principal);
    const principal = { ...h.principal };
    if (change === 'project scope') principal.projectId = 'project:other';
    else if (change === 'capsule scope') principal.capsuleId = 'capsule:other';
    else if (change === 'pending journal') writeFileSync(join(h.root, '.folderforge/fleet-profile.journal'), 'in progress');
    else {
      const path = join(h.root, '.folderforge/fleet.json');
      const inventory = JSON.parse(readFileSync(path, 'utf8'));
      const row = inventory.instances[0];
      if (change === 'persisted session') row.sessionId = 'other-executor';
      else row.tokenSha256 = row.tokenSha256.slice(0, 24) + '0'.repeat(40);
      writeFileSync(path, JSON.stringify(inventory));
    }
    expect(() => h.resolver.resolve(binding, principal)).toThrow();
  });

  it.each(['directory', 'revoke', 'profile', 'rotate', 'stop', 'restart', 'new grant'] as const)('rejects changed %s', change => {
    const h = fixture();
    const binding = h.resolver.bind(h.id, h.principal);
    switch (change) {
      case 'directory': renameSync(h.project, join(h.root, 'old')); mkdirSync(h.project); break;
      case 'revoke': h.store.revoke(h.pending.identity); break;
      case 'profile': h.fleet.stop(h.id); h.fleet.setPolicyMode(h.id, 'safe'); h.fleet.start(h.id); break;
      case 'rotate': {
        h.fleet.stop(h.id);
        const rotated = h.fleet.rotateCredential(h.id);
        h.fleet.start(h.id);
        const replacement = agentPrincipalFromCredential(rotated.credential);
        expect(h.resolver.bind(h.id, replacement)).toBeDefined();
        expect(() => h.resolver.bind(h.id, h.principal)).toThrow();
        break;
      }
      case 'stop': h.fleet.stop(h.id); break;
      case 'restart': h.fleet.restart(h.id); break;
      case 'new grant': {
        h.fleet.stop(h.id);
        h.fleet.setPolicyMode(h.id, 'safe');
        const replacement = h.approve('safe');
        expect(replacement.requestId).not.toBe(h.pending.requestId);
        expect(replacement.identity.revocationGeneration).toBe(h.pending.identity.revocationGeneration);
        h.fleet.start(h.id);
        expect(h.resolver.resolve(h.resolver.bind(h.id, h.principal), h.principal).grantId).toBe(replacement.requestId);
        break;
      }
    }
    expect(() => h.resolver.resolve(binding, h.principal)).toThrow();
  });
});
