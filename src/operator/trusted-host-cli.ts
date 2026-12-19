import { homedir } from 'node:os';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { checkLocalTerminal, requireSupportedLocalPlatform } from './trusted-host-platform.js';
import { TrustedHostStore } from './trusted-host-store.js';

export interface OperatorCliIO {
  stdinIsTTY: boolean;
  stdoutIsTTY: boolean;
  osUid: number;
  print(text: string): void;
  ask(question: string): Promise<string>;
}

export interface OperatorCliResult {
  exitCode: number;
  output: string;
}

export async function runTrustedHostOperatorCli(
  args: string[], io: OperatorCliIO, store: TrustedHostStore,
): Promise<OperatorCliResult> {
  const [verb, id] = args;
  if (args.length !== 2 || !id || (verb !== 'approve' && verb !== 'revoke')) {
    return { exitCode: 2, output: 'Usage: folderforge operator trusted-host approve <request-id> | revoke <scope-hash>\n' };
  }
  try {
    checkLocalTerminal(io);
    if (verb === 'approve') {
      const pending = store.readPending(id);
      if (!pending) throw new Error('CONSENT_REQUEST_UNAVAILABLE');
      if (io.osUid !== pending.identity.serviceUid) throw new Error('WRONG_OPERATOR_UID');
      const details = [
        'Trusted host execution requires local operator consent.',
        `Fleet instance: ${pending.instanceId}`,
        `Project: ${pending.identity.workspaceRealpath}`,
        `Preset: ${pending.tuple.toolsPreset}`,
        ...(pending.tuple.toolsPreset === 'vibe-lite'
          ? ['vibe-lite now exposes every tool in the selected capability groups, including mutating tools allowed by policy.'] : []),
        `Policy: ${pending.tuple.policyMode}`,
        `Execution: ${pending.tuple.terminalExecution}`,
        'Commands will execute as the FolderForge OS account; audit and hard-denies still apply.',
      ].join('\n');
      io.print(details);
      const answer = await io.ask(`Type APPROVE ${pending.instanceId} to proceed: `);
      if (answer !== `APPROVE ${pending.instanceId}`) {
        return { exitCode: 1, output: 'Local operator confirmation declined.\n' };
      }
      store.consumeLocalApproval(pending.requestId, pending.scopeHash);
      return { exitCode: 0, output: `${details}\nLocal consent recorded for ${pending.instanceId}.\n` };
    }
    // Accept the original request ID so operators can revoke without ever
    // exposing the capability's stable scope digest in a Dashboard URL.
    const scope = id.startsWith('req_') ? store.readIntentRecord(id)?.scopeHash : id;
    if (!scope) throw new Error('CONSENT_GRANT_UNAVAILABLE');
    const grant = store.readGrantByScope(scope);
    if (!grant) throw new Error('CONSENT_GRANT_UNAVAILABLE');
    if (io.osUid !== grant.identity.serviceUid) throw new Error('WRONG_OPERATOR_UID');
    io.print(`Revoke trusted host grant for ${grant.instanceId} (${grant.identity.workspaceRealpath})`);
    if ((await io.ask(`Type REVOKE ${grant.instanceId} to proceed: `)) !== `REVOKE ${grant.instanceId}`) {
      return { exitCode: 1, output: 'Local operator revocation declined.\n' };
    }
    store.revoke(grant.identity);
    return { exitCode: 0, output: `Local grant revoked for ${grant.instanceId}; stop any existing trusted-host child separately.\n` };
  } catch (error) {
    return { exitCode: 1, output: `Operator confirmation unavailable: ${error instanceof Error ? error.message : String(error)}\n` };
  }
}

/** The Linux parent must be root-owned, sticky, and world-writable.
 * This prevents other UIDs from replacing this user's protected consent root.
 * Same-UID malicious code is outside the documented operator-consent boundary.
 */
export function validateLinuxOperatorBase(path: string): void {
  try {
    const st = lstatSync(path);
    if (st.isDirectory() && !st.isSymbolicLink() &&
        st.uid === 0 && (st.mode & 0o1000) !== 0 && (st.mode & 0o002) !== 0) return;
  } catch { /* A missing/ambiguous parent is not safe. */ }
  throw new Error('UNSAFE_LINUX_OPERATOR_PARENT');
}

/** Platform-specific operator storage, kept outside a home-wide agent workspace. */
export function defaultHostConsentRoot(): string {
  if (process.platform === 'linux') {
    if (typeof process.getuid !== 'function') throw new Error('LOCAL_CONFIRMATION_UNAVAILABLE');
    const uid = process.getuid();
    if (!Number.isSafeInteger(uid) || uid < 0) throw new Error('LOCAL_CONFIRMATION_UNAVAILABLE');
    validateLinuxOperatorBase('/var/tmp');
    return join('/var/tmp', 'folderforge-operator-consent-' + String(uid));
  }
  if (process.platform !== 'darwin') throw new Error('LOCAL_CONFIRMATION_UNAVAILABLE');
  return join(homedir(), 'Library', 'Application Support', 'FolderForge', 'operator-consent');
}

export async function executeHostOperatorCli(args: string[]): Promise<OperatorCliResult> {
  requireSupportedLocalPlatform(process.platform);
  if (typeof process.getuid !== 'function') throw new Error('LOCAL_CONFIRMATION_UNAVAILABLE');
  const uid = process.getuid();
  const readline = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const io: OperatorCliIO = {
      stdinIsTTY: process.stdin.isTTY === true,
      stdoutIsTTY: process.stdout.isTTY === true,
      osUid: uid,
      print: (value) => process.stdout.write(`${value}\n`),
      ask: async (prompt) => readline.question(prompt),
    };
    const store = new TrustedHostStore({ operatorRoot: defaultHostConsentRoot(), currentUid: uid, now: Date.now });
    return runTrustedHostOperatorCli(args, io, store);
  } finally {
    readline.close();
  }
}
