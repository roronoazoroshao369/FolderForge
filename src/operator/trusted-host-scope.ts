import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { isAbsolute, normalize, sep } from 'node:path';
import { canonicalCandidatePath, canonicalExistingPath, displayPath, isPathWithin, samePath } from '../core/path-identity.js';
import { isOsFilesystemRoot } from '../core/os-root.js';

export interface FleetProfileTuple {
  toolsPreset: string;
  policyMode: string;
  terminalExecution: 'sandbox-required' | 'trusted-host';
}

export interface ConsentIdentity {
  installationId: string;
  serviceUid: number;
  instanceId: string;
  workspaceRealpath: string;
  /** Present on directory-bound grants; absent only on legacy path-only records. */
  workspaceFingerprint?: string;
  authMode: 'token' | 'api-key' | 'oauth' | 'none';
  allowPublicNoAuth?: boolean;
  revocationGeneration: number;
  /** Absent on legacy scopes; binds owner consent to the expanded vibe-lite surface. */
  vibeLiteSurfaceRevision?: number;
}

/** Advance this revision if a future change widens the previously approved surface. */
export const VIBE_LITE_SURFACE_REVISION = 1;

export function hasCurrentToolSurface(tuple: FleetProfileTuple, identity: ConsentIdentity): boolean {
  return tuple.toolsPreset !== 'vibe-lite' || identity.vibeLiteSurfaceRevision === VIBE_LITE_SURFACE_REVISION;
}

/** A symlinked allowed project must not expose the host-only operator store. */
export function operatorStateOutsideProjects(operatorRoot: string, projectRoots: string[]): boolean {
  try {
    const protectedRoot = canonicalCandidatePath(operatorRoot);
    return projectRoots.every((root) => {
      const lexical = displayPath(root);
      const canonical = canonicalCandidatePath(root);
      if (
        isOsFilesystemRoot(lexical) &&
        isOsFilesystemRoot(canonical) &&
        samePath(lexical, canonical) &&
        !samePath(canonical, protectedRoot)
      ) {
        // Explicit owner-selected OS root ('/' on Linux/macOS, 'C:\' on Windows):
        // PathPolicy hard-denies operator-consent, .folderforge/fleet, .ssh, .aws, .gnupg.
        return true;
      }
      return !isPathWithin(canonical, protectedRoot) && !isPathWithin(protectedRoot, canonical);
    });
  } catch {
    return false; // Ambiguous filesystem identity fails closed.
  }
}

/**
 * Bind to the existing directory object, not merely to a reusable pathname.
 * This is a point-in-time attachment check, not a root-fd or OS sandbox.
 */
export function workspaceFingerprint(root: string): string {
  const canonical = canonicalExistingPath(root);
  if (!samePath(root, canonical)) throw new Error('CONSENT_WORKSPACE_CHANGED');
  const stat = lstatSync(canonical, { bigint: true });
  if (!stat.isDirectory() || stat.dev < 0n) {
    throw new Error('CONSENT_WORKSPACE_UNVERIFIABLE');
  }
  const inoPart = stat.ino > 0n
    ? stat.ino
    : BigInt('0x' + createHash('sha256').update(canonical).digest('hex').slice(0, 15)) + 1n;
  const birthPart = stat.birthtimeNs >= 0n ? stat.birthtimeNs : 0n;
  return `${stat.dev}:${inoPart}:${birthPart}`;
}

/** The digest excludes volatile Fleet revision; the pending intent CAS tracks that independently. */
export function scopeDigest(tuple: FleetProfileTuple, identity: ConsentIdentity): string {
  if (identity.authMode === 'none' && identity.allowPublicNoAuth !== true) throw new Error('TRUSTED_HOST_AUTH_REQUIRED');
  if (!identity.installationId || !identity.instanceId || !identity.workspaceRealpath ||
      !Number.isSafeInteger(identity.serviceUid) || identity.serviceUid < 0 ||
      !Number.isSafeInteger(identity.revocationGeneration) || identity.revocationGeneration < 0 ||
      !isAbsolute(identity.workspaceRealpath) ||
      normalize(identity.workspaceRealpath) !== identity.workspaceRealpath ||
      identity.workspaceRealpath.split(sep).includes('..') ||
      !tuple.toolsPreset || !tuple.policyMode ||
      !['sandbox-required', 'trusted-host'].includes(tuple.terminalExecution)) {
    throw new Error('INVALID_TRUSTED_HOST_SCOPE');
  }
  if (identity.workspaceFingerprint !== undefined &&
      (typeof identity.workspaceFingerprint !== 'string' || !/^\d+:\d+:\d+$/.test(identity.workspaceFingerprint))) {
    throw new Error('INVALID_TRUSTED_HOST_SCOPE');
  }
  if (identity.vibeLiteSurfaceRevision !== undefined &&
      (!Number.isSafeInteger(identity.vibeLiteSurfaceRevision) || identity.vibeLiteSurfaceRevision <= 0)) {
    throw new Error('INVALID_TRUSTED_HOST_SCOPE');
  }
  // Explicit ordered fields avoid JS object insertion order altering a capability identity.
  return createHash('sha256').update(JSON.stringify([
    identity.workspaceFingerprint === undefined ? 'folderforge-trusted-host-scope-v1' : 'folderforge-trusted-host-scope-v2',
    identity.installationId, identity.serviceUid, identity.instanceId,
    identity.workspaceRealpath, identity.authMode, identity.revocationGeneration,
    tuple.toolsPreset, tuple.policyMode, tuple.terminalExecution,
    ...(identity.workspaceFingerprint === undefined ? [] : [identity.workspaceFingerprint]),
    // Preserve the exact legacy digest for historical/revocation readers and
    // unaffected presets. A current vibe-lite scope has a different digest.
    ...(tuple.toolsPreset === 'vibe-lite' && identity.vibeLiteSurfaceRevision !== undefined
      ? ['vibe-lite-surface-revision', identity.vibeLiteSurfaceRevision] : []),
    ...(identity.authMode === 'none' && identity.allowPublicNoAuth === true
      ? ['allow-public-no-auth'] : []),
  ])).digest('hex');
}
