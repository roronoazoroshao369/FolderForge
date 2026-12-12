import type { AuditEvent } from '../audit/event-types.js';

export function projectTunnelStopRequestedEvent(principalId: string): Pick<AuditEvent, 'type' | 'summary'> {
  return {
    type: 'dashboard_action',
    summary: `openai tunnel supervisor stop requested; process exit unverified (principal ${principalId})`,
  };
}
