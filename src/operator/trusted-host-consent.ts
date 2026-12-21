import { randomBytes, createHash } from 'node:crypto';
import { canonicalExistingPath } from '../core/path-identity.js';
import type { FleetInstance, FleetManager } from '../provisioner/fleet-manager.js';
import { FLEET_POLICY_MODES, FLEET_TOOLS_PRESETS } from '../provisioner/fleet-manager.js';
import { TrustedHostStore } from './trusted-host-store.js';
import type { SshSessionBroker, SshOperatorAuthority } from './ssh-session-broker.js';
import { hasCurrentToolSurface, scopeDigest, VIBE_LITE_SURFACE_REVISION, workspaceFingerprint, type ConsentIdentity, type FleetProfileTuple } from './trusted-host-scope.js';

export interface OperatorPrincipal {
  id: string;
  role: string;
}

/** Fleet registry ID is stable independently of its filesystem attachment. */
export type WorkspaceGrantContext = Readonly<{
  workspaceId: string;
  canonicalRoot: string;
  workspaceFingerprint: string;
  grantId: string;
  grantRevision: number;
}>;

export interface PendingView {
  status: 'pending' | 'approved';
  requestId: string;
  expiresAt: number;
  instanceId: string;
}

export interface RedactedConsentView {
  status: 'pending' | 'approved' | 'expired' | 'not_requested';
  instanceId: string;
  requestId?: string;
  expiresAt?: number;
}

export interface TrustedHostConsentOptions {
  fleet: Pick<FleetManager, 'get'> & Partial<Pick<FleetManager, 'getCurrentForAuthorization' | 'reattachWorkspace'>>;
  store: TrustedHostStore;
  installationId: string;
  serviceUid: number;
  now: () => number;
  isWriteFrozen: () => boolean;
  recordAudit: (event: string, required?: boolean) => void;
}

function fleetRevision(record: FleetInstance): string {
  // CAS identity is intentionally distinct from the durable capability digest.
  return createHash('sha256').update(JSON.stringify([
    record.id, record.toolsPreset, record.policyMode, record.terminalExecution,
    record.authMode, record.updatedAt,
  ])).digest('hex');
}

/**
 * Only a host-local CLI, verified SSH/OS owner, or explicitly authenticated
 * loopback Control Dashboard may approve a grant. This class never modifies
 * the process-global sandbox configuration.
 */
export class TrustedHostConsentService {
  constructor(private readonly deps: TrustedHostConsentOptions) {}

  usesFleet(fleet: FleetManager): boolean {
    return this.deps.fleet === fleet;
  }

  private identityFor(instanceId: string, tokenUpgrade = false, fresh = false): ConsentIdentity {
    const record = fresh ? this.deps.fleet.getCurrentForAuthorization?.(instanceId) : this.deps.fleet.get(instanceId);
    if (!record) throw new Error('FLEET_AUTHORITY_UNAVAILABLE');
    const explicitPublicNoAuth = record.authMode === 'none' && !tokenUpgrade && record.allowPublicNoAuth === true;
    if (record.authMode === 'none' && !tokenUpgrade && !explicitPublicNoAuth) throw new Error('TRUSTED_HOST_AUTH_REQUIRED');
    if (tokenUpgrade && record.authMode !== 'none') throw new Error('INVALID_TOKEN_UPGRADE');
    const workspaceRealpath = canonicalExistingPath(record.projectPath);
    const identity: ConsentIdentity = {
      installationId: this.deps.installationId,
      serviceUid: this.deps.serviceUid,
      instanceId: record.id,
      workspaceRealpath,
      workspaceFingerprint: workspaceFingerprint(workspaceRealpath),
      authMode: tokenUpgrade ? 'token' : record.authMode,
      ...(explicitPublicNoAuth ? { allowPublicNoAuth: true } : {}),
      revocationGeneration: 0,
      vibeLiteSurfaceRevision: VIBE_LITE_SURFACE_REVISION,
    };
    identity.revocationGeneration = this.deps.store.currentRevocationGeneration(identity);
    return identity;
  }

  private checkOperator(principal: OperatorPrincipal): void {
    // The tokenless loopback Control Panel uses this exact local identity;
    // only the Dashboard HTTP boundary can assign it to an incoming request.
    // An intent is not a host-execution grant: local CLI approval remains required.
    if (principal.role !== 'admin' ||
        (principal.id !== 'local:dashboard-admin' && !principal.id.startsWith('credential:'))) {
      throw new Error('HOST_OPERATOR_AUTH_REQUIRED');
    }
  }

  private assertWritable(): void {
    if (this.deps.isWriteFrozen()) throw new Error('WRITE_FREEZE_ACTIVE');
  }

  requestProfile(instanceId: string, tuple: FleetProfileTuple, principal: OperatorPrincipal, tokenUpgrade = false): PendingView {
    this.checkOperator(principal);
    this.assertWritable();
    if (!(FLEET_TOOLS_PRESETS as readonly string[]).includes(tuple.toolsPreset) ||
        !(FLEET_POLICY_MODES as readonly string[]).includes(tuple.policyMode) ||
        tuple.terminalExecution !== 'trusted-host') {
      throw new Error('INVALID_TRUSTED_HOST_PROFILE');
    }
    const record = this.deps.fleet.get(instanceId);
    const identity = this.identityFor(instanceId, tokenUpgrade);
    const digest = scopeDigest(tuple, identity);
    const approved = this.deps.store.readGrantByScope(digest);
    if (approved && this.deps.store.validateGrant(identity, tuple) &&
        record.toolsPreset === tuple.toolsPreset && record.policyMode === tuple.policyMode &&
        record.terminalExecution === tuple.terminalExecution) {
      return { status: 'approved', requestId: approved.requestId, expiresAt: 0, instanceId };
    }
    const existing = this.deps.store.findPendingByInstance(instanceId);
    if (existing) {
      if (existing.scopeHash !== digest || existing.requestedBy !== principal.id) {
        throw new Error('CONSENT_INTENT_CONFLICT');
      }
      return { status: 'pending', requestId: existing.requestId, expiresAt: existing.expiresAt, instanceId };
    }
    const createdAt = this.deps.now();
    const requestId = `req_${randomBytes(24).toString('base64url')}`;
    this.deps.recordAudit('trusted_host_intent_requested');
    this.deps.store.createPending({
      schemaVersion: 1,
      requestId, instanceId,
      tuple, identity, scopeHash: digest,
      expectedInstanceRevision: fleetRevision(record),
      requestedBy: principal.id,
      createdAt, expiresAt: createdAt + 600_000,
    });
    return { status: 'pending', requestId, expiresAt: createdAt + 600_000, instanceId };
  }

  status(instanceId: string, requestId?: string): RedactedConsentView {
    const record = this.deps.fleet.get(instanceId);
    if (record.authMode === 'none' && record.allowPublicNoAuth !== true && !requestId) {
      // "No auth" is a supported one-click onboarding state, never a grant.
      return { status: 'not_requested', instanceId };
    }
    const identity = this.identityFor(instanceId);
    const requested = requestId
      ? this.deps.store.readIntentRecord(requestId)
      : this.deps.store.findPendingByInstance(instanceId);
    if (requestId && !requested) throw new Error('CONSENT_REQUEST_UNAVAILABLE');
    if (requested && requested.instanceId !== instanceId) throw new Error('CONSENT_SCOPE_MISMATCH');
    if (requested) {
      if (scopeDigest(requested.tuple, identity) !== requested.scopeHash) {
        return { status: 'not_requested', instanceId };
      }
      const grant = this.deps.store.readGrantByScope(requested.scopeHash);
      if (grant?.requestId === requested.requestId) {
        return { status: 'approved', instanceId, requestId: grant.requestId };
      }
    }
    if (requested && !requested.consumedAt && requested.expiresAt > this.deps.now()) {
      return { status: 'pending', instanceId, requestId: requested.requestId, expiresAt: requested.expiresAt };
    }
    if (requested && requested.expiresAt <= this.deps.now()) {
      return { status: 'expired', instanceId, requestId: requested.requestId };
    }
    // A saved tuple is NOT authority. Check the actual scope-bound operator
    // grant after an earlier intent was consumed; this also allows the UI to
    // distinguish a revoked permission from one that is genuinely enabled.
    if (!requested && record.terminalExecution === 'trusted-host') {
      const grant = this.deps.store.readGrantByScope(scopeDigest({
        toolsPreset: record.toolsPreset,
        policyMode: record.policyMode,
        terminalExecution: 'trusted-host',
      }, identity));
      if (grant) return { status: 'approved', instanceId, requestId: grant.requestId };
    }
    return { status: 'not_requested', instanceId };
  }

  cancelPending(instanceId: string, requestId: string, principal: OperatorPrincipal): void {
    this.checkOperator(principal);
    this.assertWritable();
    const pending = this.deps.store.readPending(requestId);
    if (!pending || pending.instanceId !== instanceId || pending.requestedBy !== principal.id) {
      throw new Error('CONSENT_REQUEST_UNAVAILABLE');
    }
    this.deps.recordAudit('trusted_host_intent_cancelled');
    this.deps.store.cancelPending(requestId);
  }

  /**
   * Server-side grant resolution for a registry-selected Fleet. This does not
   * authenticate a caller or accept principal/session claims from tool arguments.
   * Transport binding is separate; never expose this as a client authority API.
   */
  resolveWorkspaceGrant(instanceId: string, tuple: FleetProfileTuple, fresh = false): WorkspaceGrantContext {
    const identity = this.identityFor(instanceId, false, fresh);
    const grant = this.deps.store.readGrantByScope(scopeDigest(tuple, identity));
    if (!grant || grant.instanceId !== identity.instanceId || !grant.identity.workspaceFingerprint) throw new Error('TRUSTED_HOST_CONSENT_REQUIRED');
    return Object.freeze({
      workspaceId: grant.instanceId,
      canonicalRoot: grant.identity.workspaceRealpath,
      workspaceFingerprint: grant.identity.workspaceFingerprint,
      grantId: grant.requestId,
      grantRevision: grant.identity.revocationGeneration,
    });
  }

  assertAuthorized(instanceId: string, tuple: FleetProfileTuple): void {
    this.resolveWorkspaceGrant(instanceId, tuple);
  }

  assertAuthorizedForIntent(instanceId: string, tuple: FleetProfileTuple, requestId: string): void {
    this.assertWritable();
    const intent = this.deps.store.readIntentRecord(requestId);
    const instance = this.deps.fleet.get(instanceId);
    // An owner-verified no-auth upgrade stages a prospective token identity;
    // after commit the same identity becomes the real instance identity.
    const tokenUpgrade = instance.authMode === 'none' && intent?.identity.authMode === 'token';
    const identity = this.identityFor(instanceId, tokenUpgrade);
    if (!this.deps.store.validateGrant(identity, tuple)) {
      throw new Error('TRUSTED_HOST_CONSENT_REQUIRED');
    }
    if (!intent || intent.instanceId !== instanceId || intent.scopeHash !== scopeDigest(tuple, identity)) {
      throw new Error('CONSENT_SCOPE_MISMATCH');
    }
    if (intent.expectedInstanceRevision !== fleetRevision(instance)) {
      throw new Error('CONSENT_STALE_REVISION');
    }
  }

  authorizationDigest(instanceId: string, tuple: FleetProfileTuple, tokenUpgrade = false): string {
    return scopeDigest(tuple, this.identityFor(instanceId, tokenUpgrade));
  }

  /** Apply gate: the approved digest must also bind an unchanged pending-intent CAS revision. */
  assertAuthorizedForDigest(instanceId: string, tuple: FleetProfileTuple, digest: string): void {
    const grant = this.deps.store.readGrantByScope(digest);
    if (!grant) throw new Error('TRUSTED_HOST_CONSENT_REQUIRED');
    const record = this.deps.fleet.get(instanceId);
    const tokenUpgrade = record.authMode === 'none' && grant.identity.authMode === 'token';
    const identity = this.identityFor(instanceId, tokenUpgrade);
    if (scopeDigest(tuple, identity) !== digest) throw new Error('CONSENT_SCOPE_MISMATCH');
    this.assertAuthorizedForIntent(instanceId, tuple, grant.requestId);
  }

  /**
   * SSH sessions and explicitly credential-authenticated loopback Control
   * Dashboard sessions enter through separate HTTP authorization gates.
   * Neither caller may mint a grant from an unauthenticated forwarded tab.
   *
   * The common operation retains exact-instance, workspace realpath, auth,
   * CAS revision, PID-fencing, audit and revocation guarantees.
   */
  private applyOwnerAuthorizedProfile(
    instanceId: string,
    tuple: FleetProfileTuple,
    principal: OperatorPrincipal,
    assertProofLive: () => void,
    auditEvent: string,
    commit: (tuple: FleetProfileTuple, upgradeAuth: boolean) => void,
  ): { newlyApproved: boolean } {
    assertProofLive();
    this.checkOperator(principal);
    this.assertWritable();
    const record = this.deps.fleet.get(instanceId);
    if ((record.authMode !== 'none' || record.allowPublicNoAuth === true) &&
        record.toolsPreset === tuple.toolsPreset &&
        record.policyMode === tuple.policyMode &&
        record.terminalExecution === tuple.terminalExecution) {
      try {
        if (this.deps.store.validateGrant(this.identityFor(instanceId), tuple)) {
          return { newlyApproved: false };
        }
      } catch { /* Never interpret stale/revoked metadata as authority. */ }
    }
    const requiresTokenUpgrade = record.authMode === 'none' && record.allowPublicNoAuth !== true;
    if (record.pid !== undefined || record.sessionId !== undefined ||
        record.lastError?.startsWith('FLEET_PROFILE_STOP_UNVERIFIED')) {
      throw new Error('FLEET_CHILD_TERMINATION_UNVERIFIED');
    }
    if (['running', 'starting', 'stopping'].includes(record.state) ||
        record.openAiTunnel?.state === 'running' ||
        record.openAiTunnel?.state === 'starting') {
      throw new Error('FLEET_INSTANCE_ACTIVE');
    }
    const requested = this.requestProfile(instanceId, tuple, principal, requiresTokenUpgrade);
    if (requested.status === 'approved') return { newlyApproved: false };
    const pending = this.deps.store.readPending(requested.requestId);
    if (!pending || pending.instanceId !== instanceId) {
      throw new Error('CONSENT_REQUEST_UNAVAILABLE');
    }
    // Revalidate immediately before issuing a durable capability.
    assertProofLive();
    this.deps.store.consumeLocalApproval(pending.requestId, pending.scopeHash);
    try {
      this.applyApprovedProfile(instanceId, pending.requestId, approved =>
        commit(approved, requiresTokenUpgrade));
    } catch (error) {
      this.deps.store.revoke(pending.identity);
      this.deps.recordAudit('trusted_host_owner_apply_failed_revoked');
      throw error;
    }
    this.deps.recordAudit(auditEvent);
    return { newlyApproved: true };
  }

  applyVerifiedSshProfile(
    instanceId: string,
    tuple: FleetProfileTuple,
    principal: OperatorPrincipal,
    broker: SshSessionBroker,
    authority: SshOperatorAuthority,
    commit: (tuple: FleetProfileTuple, upgradeAuth: boolean) => void,
  ): { newlyApproved: boolean } {
    const assertProofLive = () => {
      broker.assertAuthorityLive(authority);
      if (!['ssh-remote-exec', 'local-operator-launch'].includes(authority.source) ||
          authority.installationId !== this.deps.installationId ||
          authority.serviceUid !== this.deps.serviceUid) {
        throw new Error('SSH_OPERATOR_INSTALLATION_MISMATCH');
      }
    };
    return this.applyOwnerAuthorizedProfile(
      instanceId, tuple, principal, assertProofLive,
      'trusted_host_verified_ssh_one_click_approved', commit,
    );
  }

  /**
   * Call ONLY after the Control Dashboard's HTTP gate has checked a real
   * header bearer credential, explicit requireAuth=true, and local loopback
   * bind/peer. A Dashboard with auth=none MUST NOT reach this method.
   *
   * This is intentional delegated host authority, not OS/SSH identity proof.
   * Anyone holding the Control Dashboard admin credential can authorize
   * full/danger/trusted-host; keep its file 0600 and never expose externally.
   */
  applyAuthenticatedDashboardProfile(
    instanceId: string,
    tuple: FleetProfileTuple,
    principal: OperatorPrincipal,
    commit: (tuple: FleetProfileTuple, upgradeAuth: boolean) => void,
  ): { newlyApproved: boolean } {
    return this.applyOwnerAuthorizedProfile(
      instanceId, tuple, principal, () => {},
      'trusted_host_authenticated_dashboard_one_click_approved', commit,
    );
  }

  /** Call only after the authenticated loopback Dashboard owner boundary.
   * A prior directory-bound grant proves identity, never authority at a new
   * path. Revoke first, then issue a distinct grant before publishing the
   * stopped attachment. A PREPARED rollback cannot restore old authority.
   */
  reattachAuthenticatedDashboard(
    instanceId: string, previousRequestId: string, projectPath: string, principal: OperatorPrincipal,
  ): { instance: FleetInstance; credential: string; grantId: string } {
    this.checkOperator(principal);
    if (!principal.id.startsWith('credential:')) throw new Error('HOST_OPERATOR_AUTH_REQUIRED');
    this.assertWritable();
    if (!this.deps.fleet.reattachWorkspace) throw new Error('FLEET_REATTACHMENT_UNAVAILABLE');
    let grantId = '';
    const result = this.deps.fleet.reattachWorkspace(instanceId, projectPath, (before, after) => {
      this.assertWritable();
      const previous = this.deps.store.readIntentRecord(previousRequestId);
      const grant = previous && this.deps.store.readGrantByScope(previous.scopeHash);
      const tuple: FleetProfileTuple = {
        toolsPreset: before.toolsPreset, policyMode: before.policyMode, terminalExecution: 'trusted-host',
      };
      if (!grant || grant.requestId !== previousRequestId || grant.instanceId !== instanceId ||
          grant.identity.installationId !== this.deps.installationId ||
          grant.identity.serviceUid !== this.deps.serviceUid ||
          grant.identity.workspaceRealpath !== before.projectPath ||
          grant.identity.authMode !== before.authMode ||
          grant.scopeHash !== scopeDigest(tuple, grant.identity) ||
          !hasCurrentToolSurface(tuple, grant.identity) ||
          !grant.identity.workspaceFingerprint) throw new Error('CONSENT_GRANT_UNAVAILABLE');
      this.deps.store.assertWorkspaceOutsideStore(after.projectPath);
      if (workspaceFingerprint(after.projectPath) !== grant.identity.workspaceFingerprint) {
        throw new Error('CONSENT_WORKSPACE_CHANGED');
      }
      this.deps.recordAudit('trusted_host_reattachment_requested', true);
      return () => {
        this.assertWritable();
        // Advancing the generation is intentionally irreversible even when the
        // subsequent journal rolls back. No crash can revive a prior grant.
        const generation = this.deps.store.revokeForReattachment(grant.identity);
        const identity: ConsentIdentity = {
          ...grant.identity, workspaceRealpath: after.projectPath,
          revocationGeneration: generation,
        };
        const createdAt = this.deps.now();
        const requestId = 'req_' + randomBytes(24).toString('base64url');
        const digest = scopeDigest(tuple, identity);
        this.deps.store.createPending({
          schemaVersion: 1, requestId, instanceId, tuple, identity, scopeHash: digest,
          expectedInstanceRevision: fleetRevision(after), requestedBy: principal.id,
          createdAt, expiresAt: createdAt + 600_000,
        });
        this.deps.store.consumeLocalApproval(requestId, digest);
        grantId = requestId;
        this.deps.recordAudit('trusted_host_reattachment_grant_approved', true);
        return digest;
      };
    });
    return { ...result, grantId };
  }

  /** A network caller may request application only AFTER separate local approval. */
  applyApprovedProfile<T>(instanceId: string, requestId: string, commit: (tuple: FleetProfileTuple) => T): T {
    const intent = this.deps.store.readIntentRecord(requestId);
    if (!intent || intent.instanceId !== instanceId) throw new Error('CONSENT_SCOPE_MISMATCH');
    this.assertAuthorizedForIntent(instanceId, intent.tuple, requestId);
    return commit(intent.tuple);
  }

  revokeFromLocal(instanceId: string): void {
    this.deps.recordAudit('trusted_host_grant_revoked');
    this.deps.store.revoke(this.identityFor(instanceId));
  }
}
