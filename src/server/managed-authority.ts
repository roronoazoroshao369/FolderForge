import { createHash } from 'node:crypto';
import type { ManagedAuthorizedRunContext } from '../workspace/workspace-context.js';
import type { TaskAuthority } from './mcp-task-manager.js';

export type ManagedAuthorityGuard = () => Promise<ManagedAuthorizedRunContext>;

// A managed task is accessible only from the same verified launch, grant and
// server-issued transport session. No credential digest or operation UUID
// is persisted. A reconnect or regrant cannot adopt old task authority.
function launchIdentity(context: ManagedAuthorizedRunContext): unknown[] {
  return [
    context.authority, context.workspaceId, context.canonicalRoot, context.workspaceFingerprint,
    context.grantId, context.grantRevision, context.leaseId, context.executorSessionId,
    context.executorPid, context.authMode, context.toolsPreset, context.policyMode,
    context.principalId,
  ];
}

function taskKey(context: ManagedAuthorizedRunContext): string {
  return JSON.stringify([...launchIdentity(context), context.sessionId]);
}

/** A persistent workflow may reconnect only within the same grant and launch. */
export function managedWorkflowAuthoritySha256(context: ManagedAuthorizedRunContext): string {
  return createHash('sha256').update('folderforge-workflow-authority\0')
    .update(JSON.stringify(launchIdentity(context))).digest('hex');
}

export async function managedTaskAuthority(guard: ManagedAuthorityGuard): Promise<TaskAuthority> {
  const context = await guard();
  const key = taskKey(context);
  return { key, workflowAuthoritySha256: managedWorkflowAuthoritySha256(context), revalidate: async () => taskKey(await guard()), workspaceAttachment: guard };
}
