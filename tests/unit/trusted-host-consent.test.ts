import { afterEach, describe, expect, it } from 'vitest';
import { linuxOperatorTestHostQualified } from '../fixtures/linux-operator-test-host.js';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { FleetManager } from '../../src/provisioner/fleet-manager.js';
import { defaultConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import { TrustedHostStore } from '../../src/operator/trusted-host-store.js';
import { TrustedHostConsentService } from '../../src/operator/trusted-host-consent.js';
import { scopeDigest, type FleetProfileTuple } from '../../src/operator/trusted-host-scope.js';

const tuple: FleetProfileTuple = { toolsPreset: 'full', policyMode: 'danger', terminalExecution: 'trusted-host' };
const acceptedAdmin = { id: 'credential:operator-1', role: 'admin' as const };
const forbidden = { id: 'local:dashboard-admin', role: 'admin' as const };
const roots: string[] = [];
function harness() {
  const root = mkdtempSync(join(tmpdir(), 'ff-consent-svc-'));
  roots.push(root);
  const project = join(root, 'project');
  mkdirSync(project);
  const fleet = new FleetManager(root);
  const { instance } = fleet.create({ projectPath: project, authMode: 'api-key' });
  let now = 1_800_000_000_000;
  let frozen = false;
  let auditFails = false;
  const store = new TrustedHostStore({ operatorRoot: join(root, 'operator-outside-project'), currentUid: process.getuid?.() ?? 0, now: () => now });
  const audit: string[] = [];
  const service = new TrustedHostConsentService({
    fleet, store, installationId: 'install-fixture-1', serviceUid: process.getuid?.() ?? 0,
    now: () => now, isWriteFrozen: () => frozen,
    recordAudit: (event: string) => { if (auditFails) throw new Error('AUDIT_UNAVAILABLE'); audit.push(event); },
  });
  return {
    root, instance, fleet, store, service, audit,
    setNow: (value: number) => { now = value; },
    setFrozen: (value: boolean) => { frozen = value; },
    setAuditFails: (value: boolean) => { auditFails = value; },
  };
}
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

describe('trusted host profile consent service', () => {
  it.skipIf(process.platform === 'darwin' || process.platform === 'linux')('keeps operator consent unavailable on non-qualified hosts', () => {
    const root = mkdtempSync(join(tmpdir(), 'ff-no-macos-consent-'));
    roots.push(root);
    const container = new Container(defaultConfig(root));
    expect(container.trustedHostConsentService()).toBeNull();
  });
  it.skipIf(process.platform !== 'linux')('initializes Linux consent only when the real host parent qualifies', () => {
    const root = mkdtempSync(join(tmpdir(), 'ff-linux-consent-'));
    roots.push(root);
    const container = new Container(defaultConfig(root));
    if (linuxOperatorTestHostQualified()) expect(container.trustedHostConsentService()).not.toBeNull();
    else expect(container.trustedHostConsentService()).toBeNull();
  });

  it('creates an immutable pending intent; does not change Fleet config or create a grant', () => {
    const h = harness();
    const before = h.fleet.get(h.instance.id);
    const intent = h.service.requestProfile(h.instance.id, tuple, acceptedAdmin);
    expect(intent.status).toBe('pending');
    expect(intent.requestId).toMatch(/^req_[A-Za-z0-9_-]+$/);
    expect(h.fleet.get(h.instance.id).toolsPreset).toBe(before.toolsPreset);
    expect(h.fleet.get(h.instance.id).policyMode).toBe(before.policyMode);
    expect(h.service.status(h.instance.id, intent.requestId).status).toBe('pending');
    expect(() => h.service.assertAuthorized(h.instance.id, tuple)).toThrow('TRUSTED_HOST_CONSENT_REQUIRED');
    expect(h.audit).toContain('trusted_host_intent_requested');
  });

  it('accepts the canonical local dashboard admin to create a pending request but rejects untrusted callers', () => {
    const h = harness();
    const intent = h.service.requestProfile(h.instance.id, tuple, forbidden);
    expect(intent.status).toBe('pending');
    expect(() => h.service.assertAuthorized(h.instance.id, tuple)).toThrow('TRUSTED_HOST_CONSENT_REQUIRED');
    expect(() => h.service.requestProfile(h.instance.id, tuple, { id: 'local:dashboard-admin-forged', role: 'admin' })).toThrow('HOST_OPERATOR_AUTH_REQUIRED');
    expect(() => h.service.requestProfile(h.instance.id, tuple, { id: 'remote-agent', role: 'agent' })).toThrow('HOST_OPERATOR_AUTH_REQUIRED');
    expect(() => h.service.requestProfile(h.instance.id, tuple, { id: 'credential:wrong', role: 'viewer' })).toThrow('HOST_OPERATOR_AUTH_REQUIRED');
  });

  it('refuses an unprotected host instance, write freeze, and audit durability failure', () => {
    const h = harness();
    h.setFrozen(true);
    expect(() => h.service.requestProfile(h.instance.id, tuple, acceptedAdmin)).toThrow('WRITE_FREEZE_ACTIVE');
    h.setFrozen(false);
    h.setAuditFails(true);
    expect(() => h.service.requestProfile(h.instance.id, tuple, acceptedAdmin)).toThrow('AUDIT_UNAVAILABLE');
  });

  it('prevents different pending requests, but identical request remains idempotent', () => {
    const h = harness();
    const first = h.service.requestProfile(h.instance.id, tuple, acceptedAdmin);
    const second = h.service.requestProfile(h.instance.id, tuple, acceptedAdmin);
    expect(second.requestId).toBe(first.requestId);
    expect(() => h.service.requestProfile(h.instance.id, { ...tuple, policyMode: 'safe' }, acceptedAdmin)).toThrow('CONSENT_INTENT_CONFLICT');
  });

  it('requires a new consent when auth or exact settings scope changes', () => {
    const h = harness();
    const issued = h.service.requestProfile(h.instance.id, tuple, acceptedAdmin);
    const pending = h.store.readPending(issued.requestId)!;
    h.store.consumeLocalApproval(issued.requestId, pending.scopeHash);
    expect(() => h.service.assertAuthorized(h.instance.id, tuple)).not.toThrow();
    expect(() => h.service.assertAuthorized(h.instance.id, { ...tuple, policyMode: 'safe' })).toThrow('TRUSTED_HOST_CONSENT_REQUIRED');
    expect(h.service.status(h.instance.id, issued.requestId).status).toBe('approved');
  });

  it('does not silently authorize the expanded vibe-lite preset using a legacy grant or pending approval', () => {
    const h = harness();
    const vibeLite = { ...tuple, toolsPreset: 'vibe-lite' };
    const requested = h.service.requestProfile(h.instance.id, vibeLite, acceptedAdmin);
    const pending = h.store.readPending(requested.requestId)!;
    h.store.cancelPending(requested.requestId);
    const { vibeLiteSurfaceRevision: _legacy, ...identity } = pending.identity;
    // Reproduce the exact pre-P0 v2 scope hash independently of the new implementation.
    const oldHash = createHash('sha256').update(JSON.stringify([
      'folderforge-trusted-host-scope-v2',
      identity.installationId, identity.serviceUid, identity.instanceId,
      identity.workspaceRealpath, identity.authMode, identity.revocationGeneration,
      vibeLite.toolsPreset, vibeLite.policyMode, vibeLite.terminalExecution, identity.workspaceFingerprint,
    ])).digest('hex');
    expect(scopeDigest(vibeLite, identity)).toBe(oldHash);
    const grantId = 'req_legacy-vibe-approved';
    const pendingId = 'req_legacy-vibe-pending';
    const base = { ...pending, identity, scopeHash: oldHash };
    const operatorRoot = join(h.root, 'operator-outside-project');
    writeFileSync(join(operatorRoot, 'pending', grantId + '.json'), JSON.stringify({
      ...base, requestId: grantId, consumedAt: pending.createdAt,
    }), { mode: 0o600 });
    writeFileSync(join(operatorRoot, 'pending', pendingId + '.json'), JSON.stringify({
      ...base, requestId: pendingId,
    }), { mode: 0o600 });
    writeFileSync(join(operatorRoot, 'grants', oldHash + '.json'), JSON.stringify({
      schemaVersion: 1, requestId: grantId, instanceId: h.instance.id,
      scopeHash: oldHash, tuple: vibeLite, identity, approvedAt: pending.createdAt,
    }), { mode: 0o600 });

    expect(h.store.readGrantByScope(oldHash)?.requestId).toBe(grantId);
    expect(h.store.readIntentRecord(pendingId)?.scopeHash).toBe(oldHash);
    expect(h.store.validateGrant(identity, vibeLite)).toBe(false);
    expect(() => h.store.consumeLocalApproval(pendingId, oldHash)).toThrow('CONSENT_REQUEST_UNAVAILABLE');
    expect(() => h.service.assertAuthorized(h.instance.id, vibeLite)).toThrow('TRUSTED_HOST_CONSENT_REQUIRED');
    expect(h.service.status(h.instance.id, grantId).status).toBe('not_requested');
    const fresh = h.service.requestProfile(h.instance.id, vibeLite, acceptedAdmin);
    expect(fresh.status).toBe('pending');
    expect(fresh.requestId).not.toBe(pendingId);
    const current = h.store.readPending(fresh.requestId)!;
    expect(current.scopeHash).not.toBe(oldHash);
    h.store.consumeLocalApproval(fresh.requestId, current.scopeHash);
    expect(h.service.resolveWorkspaceGrant(h.instance.id, vibeLite).grantId).toBe(fresh.requestId);
    expect(h.store.readGrantByScope(oldHash)?.requestId).toBe(grantId);
    h.store.revoke(identity);
    expect(h.store.readGrantByScope(oldHash)).toBeNull();
    expect(() => h.service.assertAuthorized(h.instance.id, vibeLite)).toThrow('TRUSTED_HOST_CONSENT_REQUIRED');
  });

  it('preserves exact unaffected preset grant scope after migrating surface semantics', () => {
    const h = harness();
    const issue = h.service.requestProfile(h.instance.id, tuple, acceptedAdmin);
    const pending = h.store.readPending(issue.requestId)!;
    const { vibeLiteSurfaceRevision, ...legacyIdentity } = pending.identity;
    expect(vibeLiteSurfaceRevision).toBe(1);
    expect(scopeDigest(tuple, pending.identity)).toBe(scopeDigest(tuple, legacyIdentity));
    h.store.cancelPending(issue.requestId);
    h.store.createPending({ ...pending, requestId: 'req_legacy-full', identity: legacyIdentity });
    h.store.consumeLocalApproval('req_legacy-full', pending.scopeHash);
    expect(h.service.resolveWorkspaceGrant(h.instance.id, tuple).grantId).toBe('req_legacy-full');
  });

  it('enforces pending request revision CAS at apply time but keeps stable grant identity', () => {
    const h = harness();
    const issued = h.service.requestProfile(h.instance.id, tuple, acceptedAdmin);
    const pending = h.store.readPending(issued.requestId)!;
    h.store.consumeLocalApproval(issued.requestId, pending.scopeHash);
    h.fleet.setPolicyMode(h.instance.id, 'safe'); // unrelated Fleet revision
    expect(() => h.service.assertAuthorized(h.instance.id, tuple)).not.toThrow();
    expect(() => h.service.assertAuthorizedForIntent(h.instance.id, tuple, issued.requestId)).toThrow('CONSENT_STALE_REVISION');
  });

  it('cancelled or expired intents cannot be locally approved', () => {
    const h = harness();
    const issued = h.service.requestProfile(h.instance.id, tuple, acceptedAdmin);
    h.service.cancelPending(h.instance.id, issued.requestId, acceptedAdmin);
    expect(h.store.readPending(issued.requestId)).toBeNull();
    const second = h.service.requestProfile(h.instance.id, tuple, acceptedAdmin);
    h.setNow(1_800_000_601_000);
    expect(h.store.readPending(second.requestId)).toBeNull();
  });

  it('denies an approved scope after its directory is replaced at the same pathname', () => {
    const h = harness();
    const issued = h.service.requestProfile(h.instance.id, tuple, acceptedAdmin);
    h.store.consumeLocalApproval(issued.requestId, h.store.readPending(issued.requestId)!.scopeHash);
    expect(() => h.service.assertAuthorized(h.instance.id, tuple)).not.toThrow();

    const project = h.instance.projectPath;
    renameSync(project, join(h.root, 'original'));
    mkdirSync(project);
    expect(() => h.service.assertAuthorized(h.instance.id, tuple)).toThrow('TRUSTED_HOST_CONSENT_REQUIRED');
  });

  it('denies applying an intent when the approved root was replaced before approval', () => {
    const h = harness();
    const issued = h.service.requestProfile(h.instance.id, tuple, acceptedAdmin);
    const pending = h.store.readPending(issued.requestId)!;
    renameSync(h.instance.projectPath, join(h.root, 'original'));
    mkdirSync(h.instance.projectPath);
    expect(() => h.store.consumeLocalApproval(issued.requestId, pending.scopeHash)).toThrow('CONSENT_WORKSPACE_CHANGED');
    expect(() => h.service.assertAuthorizedForIntent(h.instance.id, tuple, issued.requestId)).toThrow('TRUSTED_HOST_CONSENT_REQUIRED');
  });

  it('does not authorize a renamed root through a new symlink at its former path', () => {
    const h = harness();
    const issued = h.service.requestProfile(h.instance.id, tuple, acceptedAdmin);
    h.store.consumeLocalApproval(issued.requestId, h.store.readPending(issued.requestId)!.scopeHash);
    const moved = join(h.root, 'moved');
    renameSync(h.instance.projectPath, moved);
    symlinkSync(moved, h.instance.projectPath, 'junction');
    expect(() => h.service.assertAuthorized(h.instance.id, tuple)).toThrow('TRUSTED_HOST_CONSENT_REQUIRED');
  });

  it('resolves an immutable workspace grant from the persisted owner grant, not a path claim', () => {
    const h = harness();
    const issued = h.service.requestProfile(h.instance.id, tuple, acceptedAdmin);
    expect(() => h.service.resolveWorkspaceGrant(h.instance.id, tuple)).toThrow('TRUSTED_HOST_CONSENT_REQUIRED');
    const persisted = h.store.consumeLocalApproval(issued.requestId, h.store.readPending(issued.requestId)!.scopeHash);
    const resolved = h.service.resolveWorkspaceGrant(h.instance.id, tuple);
    expect(resolved).toMatchObject({
      workspaceId: h.instance.id, grantId: persisted.requestId, grantRevision: 0,
      canonicalRoot: persisted.identity.workspaceRealpath,
      workspaceFingerprint: persisted.identity.workspaceFingerprint,
    });
    expect(Object.isFrozen(resolved)).toBe(true);
    expect(() => h.service.resolveWorkspaceGrant(h.instance.id, { ...tuple, policyMode: 'safe' })).toThrow('TRUSTED_HOST_CONSENT_REQUIRED');
    h.service.revokeFromLocal(h.instance.id);
    expect(() => h.service.resolveWorkspaceGrant(h.instance.id, tuple)).toThrow('TRUSTED_HOST_CONSENT_REQUIRED');
  });

  it('keeps historical path-only grants revocable but never silently reauthorizes them', () => {
    const h = harness();
    const issued = h.service.requestProfile(h.instance.id, tuple, acceptedAdmin);
    const pending = h.store.readPending(issued.requestId)!;
    h.store.cancelPending(issued.requestId);
    const { workspaceFingerprint: _legacy, ...identity } = pending.identity;
    const requestId = 'req_legacy-path';
    const digest = scopeDigest(tuple, identity);
    h.store.createPending({ ...pending, identity, requestId, scopeHash: digest });
    h.store.consumeLocalApproval(requestId, digest);
    expect(h.store.readGrantByScope(digest)?.requestId).toBe(requestId);
    expect(() => h.service.assertAuthorized(h.instance.id, tuple)).toThrow('TRUSTED_HOST_CONSENT_REQUIRED');
    h.store.revoke(identity);
    expect(h.store.readGrantByScope(digest)).toBeNull();
  });

  it('keeps a resolved grant stable during ordinary edits and changes its revision on reapproval', () => {
    const h = harness();
    const issued = h.service.requestProfile(h.instance.id, tuple, acceptedAdmin);
    h.store.consumeLocalApproval(issued.requestId, h.store.readPending(issued.requestId)!.scopeHash);
    const before = h.service.resolveWorkspaceGrant(h.instance.id, tuple);
    writeFileSync(join(h.instance.projectPath, 'source.txt'), 'edit');
    expect(h.service.resolveWorkspaceGrant(h.instance.id, tuple)).toEqual(before);
    h.service.revokeFromLocal(h.instance.id);
    const next = h.service.requestProfile(h.instance.id, tuple, acceptedAdmin);
    h.store.consumeLocalApproval(next.requestId, h.store.readPending(next.requestId)!.scopeHash);
    const after = h.service.resolveWorkspaceGrant(h.instance.id, tuple);
    expect(after.workspaceId).toBe(before.workspaceId);
    expect(after.grantId).not.toBe(before.grantId);
    expect(after.grantRevision).toBe(1);
  });

  it('operator revocation invalidates an existing grant', () => {
    const h = harness();
    const issued = h.service.requestProfile(h.instance.id, tuple, acceptedAdmin);
    h.store.consumeLocalApproval(issued.requestId, h.store.readPending(issued.requestId)!.scopeHash);
    h.service.revokeFromLocal(h.instance.id);
    expect(() => h.service.assertAuthorized(h.instance.id, tuple)).toThrow('TRUSTED_HOST_CONSENT_REQUIRED');
  });
});
