import { randomUUID } from 'node:crypto';
import { projectPrincipalId } from '../core/principal.js';
import type { ToolPrincipal } from '../core/types.js';
import type { TrustedHostConsentService, WorkspaceGrantContext } from '../operator/trusted-host-consent.js';
import type { FleetManager } from '../provisioner/fleet-manager.js';

declare const issuedBinding: unique symbol;
export type WorkspaceBinding = Readonly<{ [issuedBinding]: true }>;

type RunContext = WorkspaceGrantContext & Readonly<{
  principalId: string;
  sessionId: string | null;
  capsuleId: string;
  operationId: string;
  executionMode: 'trusted-host';
  effectiveLimits: Readonly<Record<string, never>>;
}>;

/** Legacy logical context is not proof of an applied executor profile. */
export type LegacyAuthorizedRunContext = RunContext & Readonly<{ authority: 'legacy-logical' }>;

/** A server-private authorization result from the parent of a managed executor. */
export type ManagedAuthorizedRunContext = RunContext & Readonly<{
  authority: 'managed-launch';
  leaseId: string;
  executorSessionId: string;
  executorPid: number;
  authMode: 'token' | 'api-key';
  toolsPreset: string;
  policyMode: string;
}>;

export type AuthorizedRunContext = LegacyAuthorizedRunContext | ManagedAuthorizedRunContext;

/**
 * Private IPC caller contract, NOT client-provided authority. The Fleet parent
 * captures the grant and launch identity, verifies the actual child's READY
 * tuple against the same launch, and supplies this immutable snapshot only
 * from the channel bound to that child. A persisted record or a copy of this
 * object alone is not proof of a live executor or of OS confinement.
 */
export type ManagedWorkspaceLaunch = Pick<WorkspaceGrantContext,
  'canonicalRoot' | 'grantId' | 'grantRevision' | 'workspaceFingerprint'> & Readonly<{
  instanceId: string;
  leaseId: string;
  executorSessionId: string;
  pid: number;
  tokenSha256: string;
  authMode: 'token' | 'api-key';
  toolsPreset: string;
  policyMode: string;
  terminalExecution: 'trusted-host';
}>;

interface CurrentAuthority {
  grant: WorkspaceGrantContext;
  tokenSha256: string;
  leaseId: string;
  executorSessionId: string;
  pid: number | undefined;
  authMode: 'token' | 'api-key';
  toolsPreset: string;
  policyMode: string;
  principalId: string;
  sessionId: string | null;
}

interface BindingState extends CurrentAuthority {
  expiresAt: number;
}

// Server-private, in-process contract. Callers provide authenticated request
// identity and parent-owned Fleet launch data. Never deserialize an authority
// binding from HTTP/tool arguments or accept it as a reattachment instruction.
export class WorkspaceContextResolver {
  readonly #bindings = new WeakMap<WorkspaceBinding, BindingState>();

  constructor(
    private readonly fleet: FleetManager,
    private readonly consent: TrustedHostConsentService,
    private readonly now: () => number = Date.now,
  ) {
    if (!consent.usesFleet(fleet)) throw new Error('WORKSPACE_REGISTRY_MISMATCH');
  }

  /** Legacy logical binding retained for internal compatibility only. A managed
   * transport must use authorizeManaged and must never fall back here. */
  bind(instanceId: string, principal: ToolPrincipal): WorkspaceBinding {
    const current = this.current(instanceId, principal);
    const binding = Object.freeze({}) as WorkspaceBinding;
    // Limit the age of the authentication binding to keep authority fresh.
    this.#bindings.set(binding, { ...current, expiresAt: this.now() + 300_000 });
    return binding;
  }

  resolve(binding: WorkspaceBinding, principal: ToolPrincipal): LegacyAuthorizedRunContext {
    const pinned = this.#bindings.get(binding);
    if (!pinned || this.now() >= pinned.expiresAt) throw new Error('WORKSPACE_BINDING_INVALID');
    const current = this.current(pinned.grant.workspaceId, principal);
    const grant = current.grant;
    if (current.principalId !== pinned.principalId || current.sessionId !== pinned.sessionId ||
        current.tokenSha256 !== pinned.tokenSha256 || current.leaseId !== pinned.leaseId ||
        current.executorSessionId !== pinned.executorSessionId || current.pid !== pinned.pid ||
        current.authMode !== pinned.authMode || current.toolsPreset !== pinned.toolsPreset || current.policyMode !== pinned.policyMode ||
        grant.workspaceId !== pinned.grant.workspaceId ||
        grant.canonicalRoot !== pinned.grant.canonicalRoot || grant.grantId !== pinned.grant.grantId ||
        grant.grantRevision !== pinned.grant.grantRevision ||
        grant.workspaceFingerprint !== pinned.grant.workspaceFingerprint) throw new Error('WORKSPACE_BINDING_STALE');
    return Object.freeze({ ...this.runContext(current), authority: 'legacy-logical' });
  }

  /**
   * Authorize one verified request/dispatch on the private managed-child
   * channel. The caller must derive the full digest only AFTER actual static
   * HTTP authentication and, on each call, verify the READY IPC is still
   * connected to the parent-owned launch. This function never infers either
   * from a principal ID or accepts the digest from public request parameters.
   * No legacy fallback when a managed authorization check fails.
   */
  authorizeManaged(launch: ManagedWorkspaceLaunch, verifiedCredentialSha256: string,
    principal: ToolPrincipal): ManagedAuthorizedRunContext {
    const current = this.current(launch.instanceId, principal);
    if (typeof verifiedCredentialSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(verifiedCredentialSha256) ||
        verifiedCredentialSha256 !== current.tokenSha256) throw new Error('WORKSPACE_CREDENTIAL_REQUIRED');
    if (!Number.isSafeInteger(launch.pid) || launch.pid <= 0 || current.pid !== launch.pid ||
        current.leaseId !== launch.leaseId || current.executorSessionId !== launch.executorSessionId ||
        current.authMode !== launch.authMode || current.toolsPreset !== launch.toolsPreset ||
        current.policyMode !== launch.policyMode || launch.terminalExecution !== 'trusted-host' ||
        current.tokenSha256 !== launch.tokenSha256 || current.grant.workspaceId !== launch.instanceId ||
        current.grant.canonicalRoot !== launch.canonicalRoot || current.grant.grantId !== launch.grantId ||
        current.grant.grantRevision !== launch.grantRevision ||
        current.grant.workspaceFingerprint !== launch.workspaceFingerprint || !launch.workspaceFingerprint) {
      throw new Error('WORKSPACE_LAUNCH_STALE');
    }
    return Object.freeze({
      ...this.runContext(current), authority: 'managed-launch', leaseId: current.leaseId,
      executorSessionId: current.executorSessionId, executorPid: launch.pid,
      authMode: current.authMode, toolsPreset: current.toolsPreset, policyMode: current.policyMode,
    });
  }

  private runContext(current: CurrentAuthority): RunContext {
    const grant = current.grant;
    return Object.freeze({
      ...grant, principalId: current.principalId, sessionId: current.sessionId,
      // Logical Fleet executor identity, not a Workspace Capsule policy ID or OS isolation proof.
      capsuleId: 'fleet:' + grant.workspaceId + ':' + current.leaseId,
      operationId: randomUUID(), executionMode: 'trusted-host', effectiveLimits: Object.freeze({}),
    });
  }

  private current(instanceId: string, principal: ToolPrincipal): CurrentAuthority {
    const record = this.fleet.getCurrentForAuthorization(instanceId);
    if ((record.authMode !== 'token' && record.authMode !== 'api-key') ||
        principal.role !== 'agent' || principal.authMode !== 'token' ||
        !record.tokenSha256 || !/^[0-9a-f]{64}$/.test(record.tokenSha256) ||
        principal.id !== 'credential:' + record.tokenSha256.slice(0, 24)) {
      throw new Error('WORKSPACE_CREDENTIAL_REQUIRED');
    }
    if (record.terminalExecution !== 'trusted-host' || record.state !== 'running' ||
        !record.leaseId || !record.sessionId) throw new Error('WORKSPACE_EXECUTOR_UNAVAILABLE');
    const grant = this.consent.resolveWorkspaceGrant(instanceId, {
      toolsPreset: record.toolsPreset, policyMode: record.policyMode, terminalExecution: record.terminalExecution,
    }, true);
    // Recheck the exact authority fields after reading the owner grant; a
    // racing writer (including another writer in this same manager) may not
    // supply a hybrid launch/consent snapshot.
    const confirmed = this.fleet.getCurrentForAuthorization(instanceId);
    if (confirmed.state !== record.state || confirmed.leaseId !== record.leaseId ||
        confirmed.sessionId !== record.sessionId || confirmed.pid !== record.pid ||
        confirmed.authMode !== record.authMode || confirmed.tokenSha256 !== record.tokenSha256 ||
        confirmed.projectPath !== record.projectPath || confirmed.toolsPreset !== record.toolsPreset ||
        confirmed.policyMode !== record.policyMode || confirmed.terminalExecution !== record.terminalExecution) {
      throw new Error('WORKSPACE_BINDING_STALE');
    }
    if ((principal.projectId !== undefined && principal.projectId !== projectPrincipalId(grant.canonicalRoot)) ||
        (principal.capsuleId !== undefined && principal.capsuleId !== 'fleet:' + grant.workspaceId + ':' + record.leaseId)) {
      throw new Error('WORKSPACE_PRINCIPAL_SCOPE_MISMATCH');
    }
    return {
      grant, tokenSha256: record.tokenSha256, leaseId: record.leaseId, executorSessionId: record.sessionId,
      pid: record.pid, authMode: record.authMode, toolsPreset: record.toolsPreset, policyMode: record.policyMode,
      principalId: principal.id, sessionId: principal.sessionId ?? null,
    };
  }
}
