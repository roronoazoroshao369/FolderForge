import { isAbsolute } from 'node:path';
import type { FleetInstance, FleetOAuthConfig, FleetOpenAiTunnel } from './fleet-manager.js';

type RawObject = Record<string, unknown>;
type ProfileValues = {
  toolsPresets: readonly string[];
  policyModes: readonly string[];
  authModes: readonly string[];
};

const INSTANCE_FIELDS = new Set<keyof FleetInstance>([
  'id', 'name', 'projectPath', 'port', 'toolsPreset', 'policyMode', 'terminalExecution',
  'authMode', 'allowPublicNoAuth', 'oauth', 'tokenSha256', 'openAiTunnel', 'autoRestart', 'state',
  'sessionId', 'pid', 'leaseId', 'createdAt', 'createdBy', 'updatedAt', 'lastError', 'workspaceReattached',
]);
const TUNNEL_FIELDS = new Set<keyof FleetOpenAiTunnel>([
  'tunnelId', 'apiKeyEnv', 'apiKey', 'apiKeyFile', 'oauth', 'state', 'sessionId',
  'pid', 'leaseId', 'updatedAt', 'lastError',
]);
const OAUTH_FIELDS = new Set<keyof FleetOAuthConfig>([
  'resource', 'issuer', 'scopes', 'readScope', 'writeScope', 'clientRegistration', 'jwksUri',
  'trustedJwksHosts', 'algorithms', 'resourceDocumentation',
]);
const RUNTIME_STATES = ['stopped', 'failed', 'starting', 'running', 'stopping'];
const OWNERSHIP_UNCERTAIN = /UNVERIFIED|UNCERTAIN|STOP_PENDING|RECOVERY_REQUIRED/;

function object(value: unknown): value is RawObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function knownFields(value: RawObject, fields: ReadonlySet<string>): boolean {
  return Object.keys(value).every(key => fields.has(key));
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function absolutePath(value: unknown): value is string {
  return text(value) && isAbsolute(value);
}

function inSet(value: unknown, values: readonly string[]): boolean {
  return typeof value === 'string' && values.includes(value);
}

function isoDate(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
}

function stringArray(value: unknown): boolean {
  return Array.isArray(value) && value.every(text);
}

function httpUrl(value: unknown): boolean {
  if (!text(value)) return false;
  try { return inSet(new URL(value).protocol, ['http:', 'https:']); }
  catch { return false; }
}

function validOauth(value: unknown): boolean {
  return object(value) && knownFields(value, OAUTH_FIELDS) &&
    httpUrl(value.resource) && httpUrl(value.issuer) &&
    Array.isArray(value.scopes) && value.scopes.length > 0 && stringArray(value.scopes) &&
    text(value.readScope) && text(value.writeScope) &&
    (value.clientRegistration === undefined || inSet(value.clientRegistration, ['cimd', 'dcr', 'predefined'])) &&
    (value.jwksUri === undefined || httpUrl(value.jwksUri)) &&
    (value.trustedJwksHosts === undefined || stringArray(value.trustedJwksHosts)) &&
    (value.algorithms === undefined || stringArray(value.algorithms)) &&
    (value.resourceDocumentation === undefined || httpUrl(value.resourceDocumentation));
}

function validRuntime(value: RawObject): boolean {
  return inSet(value.state, RUNTIME_STATES) &&
    (value.pid === undefined || (typeof value.pid === 'number' && Number.isSafeInteger(value.pid) && value.pid > 0)) &&
    (value.sessionId === undefined || text(value.sessionId)) &&
    (value.leaseId === undefined || text(value.leaseId)) &&
    (value.lastError === undefined || typeof value.lastError === 'string');
}

function passive(value: FleetInstance | FleetOpenAiTunnel): boolean {
  return (value.state === 'stopped' || value.state === 'failed') &&
    value.pid === undefined && value.sessionId === undefined && value.leaseId === undefined &&
    (value.lastError === undefined ||
      (typeof value.lastError === 'string' && !OWNERSHIP_UNCERTAIN.test(value.lastError)));
}

function validTunnel(value: unknown): boolean {
  return object(value) && knownFields(value, TUNNEL_FIELDS) && validRuntime(value) &&
    typeof value.tunnelId === 'string' && /^tunnel_[0-9a-f]{32}$/.test(value.tunnelId) &&
    typeof value.apiKeyEnv === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(value.apiKeyEnv) &&
    (value.apiKey === undefined || text(value.apiKey)) &&
    (value.apiKeyFile === undefined || (text(value.apiKey) && absolutePath(value.apiKeyFile))) &&
    typeof value.oauth === 'boolean' && isoDate(value.updatedAt);
}

function validProfile(value: RawObject, enums: ProfileValues): boolean {
  if (!inSet(value.toolsPreset, enums.toolsPresets) || !inSet(value.policyMode, enums.policyModes) ||
      !inSet(value.terminalExecution, ['sandbox-required', 'trusted-host']) ||
      !inSet(value.authMode, enums.authModes) ||
      (value.terminalExecution === 'trusted-host' && value.authMode === 'none' && value.allowPublicNoAuth !== true)) return false;
  if (value.authMode === 'oauth') return value.tokenSha256 === undefined && validOauth(value.oauth);
  if (value.oauth !== undefined) return false;
  if (value.authMode === 'none') return value.tokenSha256 === undefined;
  return typeof value.tokenSha256 === 'string' && /^[a-f0-9]{64}$/.test(value.tokenSha256);
}

function validInstance(value: unknown, enums: ProfileValues): value is FleetInstance {
  // Legacy or forward-unknown layouts remain loadable by the normal controller
  // where supported, but are never promoted by this narrow no-normalization path.
  return object(value) && knownFields(value, INSTANCE_FIELDS) && validProfile(value, enums) && validRuntime(value) &&
    typeof value.id === 'string' && /^flt_[a-f0-9]{8}$/.test(value.id) &&
    typeof value.name === 'string' && absolutePath(value.projectPath) &&
    typeof value.port === 'number' && Number.isInteger(value.port) && value.port >= 1024 && value.port <= 65535 &&
    isoDate(value.createdAt) && isoDate(value.updatedAt) && text(value.createdBy) &&
    (value.allowPublicNoAuth === undefined || (value.authMode === 'none' && typeof value.allowPublicNoAuth === 'boolean')) &&
    (value.autoRestart === undefined || typeof value.autoRestart === 'boolean') &&
    (value.workspaceReattached === undefined || value.workspaceReattached === true) &&
    (value.openAiTunnel === undefined || validTunnel(value.openAiTunnel));
}

function parseInventory(raw: string, enums: ProfileValues): FleetInstance[] {
  let state: unknown;
  try { state = JSON.parse(raw) as unknown; }
  catch { throw new Error('FLEET_RELOAD_INVALID_INVENTORY'); }
  if (!object(state) || !knownFields(state, new Set(['schemaVersion', 'instances'])) ||
      state.schemaVersion !== 1 || !Array.isArray(state.instances)) {
    throw new Error('FLEET_RELOAD_INVALID_INVENTORY');
  }
  const ids = new Set<string>();
  const ports = new Set<number>();
  const instances: FleetInstance[] = [];
  for (const instance of state.instances as unknown[]) {
    if (!validInstance(instance, enums) || ids.has(instance.id) || ports.has(instance.port)) {
      throw new Error('FLEET_RELOAD_INVALID_INVENTORY');
    }
    ids.add(instance.id);
    ports.add(instance.port);
    instances.push(instance);
  }
  return instances;
}

/**
 * Rebase the observer's cache only. Never normalize away a runtime ownership
 * marker or replace state that the local controller changed since observing it.
 * This is an explicit refresh, not authorization or a retry of a write.
 */
export function reconcilePassiveFleetInventory(
  current: readonly FleetInstance[], observedSnapshot: string, latestRaw: string | undefined, enums: ProfileValues,
): { instances: FleetInstance[]; observedSnapshot: string } {
  if (JSON.stringify(current) !== observedSnapshot) throw new Error('FLEET_RELOAD_LOCAL_STATE_CHANGED');
  if (latestRaw === undefined && observedSnapshot !== '[]') throw new Error('FLEET_INVENTORY_STALE_WRITER');
  const instances = latestRaw === undefined ? [] : parseInventory(latestRaw, enums);
  for (const instance of [...current, ...instances]) {
    if (!passive(instance) || (instance.openAiTunnel && !passive(instance.openAiTunnel))) {
      throw new Error('FLEET_RELOAD_ACTIVE_OR_UNCERTAIN');
    }
  }
  return { instances, observedSnapshot: JSON.stringify(instances) };
}
