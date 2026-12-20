import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { lstatSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { checkLocalTerminal, requireSupportedLocalPlatform } from './trusted-host-platform.js';
import { operatorStateOutsideProjects } from './trusted-host-scope.js';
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

/**
 * Resolve cross-platform runtime operator consent storage for the authenticated
 * Control Dashboard (macOS, Linux, and Windows). Keeps POSIX TTY CLI invariants
 * intact while supporting Windows per-user AppData ACLs and explicit overrides.
 */
export function resolveRuntimeConsentHost(
  projectRoots: readonly string[],
  platform: string = process.platform,
): { operatorRoot: string; uid: number } | null {
  const roots = [...projectRoots];
  const explicit = process.env.FOLDERFORGE_OPERATOR_CONSENT_DIR?.trim();
  if (explicit) {
    const candidate = resolve(explicit);
    const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
    if (!Number.isSafeInteger(uid) || uid < 0) return null;
    return operatorStateOutsideProjects(candidate, roots)
      ? { operatorRoot: candidate, uid }
      : null;
  }

  if (platform === 'win32') {
    const home = homedir();
    const localAppData = process.env.LOCALAPPDATA?.trim() || join(home, 'AppData', 'Local');
    const programData = process.env.ProgramData?.trim() || 'C:\\ProgramData';
    const profileKey = createHash('sha256').update(home.toLowerCase()).digest('hex').slice(0, 16);
    const candidates = [
      resolve(localAppData, 'FolderForge', 'operator-consent'),
      resolve(programData, 'FolderForge', `operator-consent-${profileKey}`),
    ];
    for (const candidate of candidates) {
      if (operatorStateOutsideProjects(candidate, roots)) {
        return { operatorRoot: candidate, uid: 0 };
      }
    }
    return null;
  }

  if ((platform === 'darwin' || platform === 'linux') && typeof process.getuid === 'function') {
    const uid = process.getuid();
    if (!Number.isSafeInteger(uid) || uid < 0) return null;
    try {
      const operatorRoot = resolve(defaultHostConsentRoot());
      if (!operatorStateOutsideProjects(operatorRoot, roots)) return null;
      return { operatorRoot, uid };
    } catch {
      return null;
    }
  }

  return null;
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
