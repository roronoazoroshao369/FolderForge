import type { ToolCallControl } from '../core/types.js';

/** The original queued OAuth credential is a lifetime fence, not a grant identity. */
export function assertWorkflowCredentialFresh(control?: ToolCallControl): void {
  const expiry = control?.credentialExpiresAtMs;
  if (expiry !== undefined && (!Number.isFinite(expiry) || Date.now() >= expiry)) {
    throw new Error('OAUTH_TASK_CREDENTIAL_EXPIRED: workflow checkpoint withheld. Do not replay automatically.');
  }
}

/** Never infer managed authority from workflow IDs, args or a credential prefix. */
export async function resolveWorkflowAuthority(control?: ToolCallControl): Promise<string | undefined> {
  assertWorkflowCredentialFresh(control);
  if (!control?.assertAuthority && !control?.workspaceAttachment && !control?.workflowAuthoritySha256) return undefined;
  if (!control.assertAuthority || !control.workflowAuthoritySha256) throw new Error('Managed workflow authority is unavailable.');
  await control.assertAuthority();
  const digest = await control.workflowAuthoritySha256();
  assertWorkflowCredentialFresh(control);
  if (control.signal?.aborted) throw new Error('Managed workflow request cancelled.');
  if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) throw new Error('Managed workflow authority is unavailable.');
  return digest;
}
