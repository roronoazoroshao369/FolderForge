import type { FolderForgeConfig } from '../core/types.js';
import type { FleetIpcReady } from './fleet-ipc.js';
import { createHash } from 'node:crypto';
import { canonicalExistingPath } from '../core/path-identity.js';

export interface ManagedChildEffective {
  projectRoot: string;
  policyMode: string;
  toolsPreset: string;
  dashboardEnabled: boolean;
  toolOverrides: boolean;
  gatewayGuard: boolean;
  configSha256: string;
}
export function deriveManagedChildReady(config: FolderForgeConfig, effective: ManagedChildEffective): FleetIpcReady {
  const reject = (): never => { throw new Error('FLEET_MANAGED_PROFILE_MISMATCH'); };
  const { http } = config.server;
  const root = canonicalExistingPath(effective.projectRoot);
  const dirs = config.workspace.allowedDirectories;
  if (config.server.transport !== 'http' || http.host !== '127.0.0.1' ||
      http.auth?.mode !== 'token' || http.requireAuth !== true || http.auth.oauth ||
      (config.server.mcpProtocol?.mode ?? 'legacy') !== 'legacy' || effective.dashboardEnabled ||
      effective.toolOverrides || effective.gatewayGuard || !/^[a-f0-9]{64}$/.test(effective.configSha256) ||
      config.terminal.sandbox?.mode !== 'process' || config.terminal.sandbox.requireInDanger !== false ||
      effective.policyMode !== config.policy.defaultMode || !effective.toolsPreset ||
      canonicalExistingPath(config.workspace.defaultProject) !== root || dirs.length !== 1 ||
      canonicalExistingPath(dirs[0]!) !== root) return reject();
  const token = http.token;
  const keys = http.apiKeys ?? [];
  const authMode = token && keys.length === 0 ? 'token' : !token && keys.length === 1 ? 'api-key' : reject();
  const credential = authMode === 'token' ? token! : keys[0]!;
  if (!credential || credential.trim() !== credential) return reject();
  return Object.freeze({
    pid: process.pid, projectRoot: root, toolsPreset: effective.toolsPreset,
    policyMode: effective.policyMode, terminalExecution: 'trusted-host', authMode,
    tokenSha256: createHash('sha256').update(credential).digest('hex'),
    configSha256: effective.configSha256,
    host: '127.0.0.1', port: http.port, protocolMode: 'legacy',
    allowedDirectories: Object.freeze([root]), dashboardEnabled: false, transport: 'http',
  });
}
