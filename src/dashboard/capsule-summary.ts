import type { WorkspaceCapsule } from '../capsule/workspace-capsule-manager.js';

type CapsuleBinding = Pick<WorkspaceCapsule, 'principalId' | 'authorityRestriction' | 'revokedAt' | 'expiresAt'>;

export function summarizeDashboardCapsules<T extends CapsuleBinding>(capsules: readonly T[], now: number) {
  const activeCapsules = capsules.filter(
    (capsule) => capsule.authorityRestriction !== 'blocked' &&
      !capsule.revokedAt && Date.parse(capsule.expiresAt) > now,
  );
  return {
    activeCapsules,
    summary: {
      // Legacy binding count: a capsule need not be bound to a specific session.
      authorizedSessions: activeCapsules.length,
      // Binding metadata only, not proof of authenticated users or isolated run slots.
      distinctActiveCapsulePrincipalIdCount: new Set(activeCapsules.map((capsule) => capsule.principalId)).size,
    },
  };
}
