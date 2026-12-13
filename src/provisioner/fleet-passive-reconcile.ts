import type { FleetInstance } from './fleet-manager.js';

type RuntimeFields = Pick<FleetInstance, 'state' | 'pid' | 'sessionId' | 'leaseId' | 'lastError'>;
const OWNERSHIP_UNCERTAIN = /UNVERIFIED|UNCERTAIN|STOP_PENDING|RECOVERY_REQUIRED/;

function passive(runtime: RuntimeFields): boolean {
  return (runtime.state === 'stopped' || runtime.state === 'failed') &&
    runtime.pid === undefined && runtime.sessionId === undefined && runtime.leaseId === undefined &&
    (runtime.lastError === undefined ||
      (typeof runtime.lastError === 'string' && !OWNERSHIP_UNCERTAIN.test(runtime.lastError)));
}

function parseInventory(raw: string): FleetInstance[] {
  let state: { schemaVersion?: unknown; instances?: unknown } | null;
  try {
    state = JSON.parse(raw) as typeof state;
  } catch {
    throw new Error('FLEET_RELOAD_INVALID_INVENTORY');
  }
  if (state?.schemaVersion !== 1 || !Array.isArray(state.instances)) {
    throw new Error('FLEET_RELOAD_INVALID_INVENTORY');
  }
  const ids = new Set<string>();
  for (const instance of state.instances as FleetInstance[]) {
    if (!instance || typeof instance.id !== 'string' || !/^flt_[a-f0-9]{8}$/.test(instance.id) ||
        ids.has(instance.id) || typeof instance.projectPath !== 'string' ||
        !Number.isInteger(instance.port) || typeof instance.toolsPreset !== 'string' ||
        typeof instance.policyMode !== 'string' ||
        !['none', 'token', 'api-key', 'oauth'].includes(instance.authMode) ||
        (instance.openAiTunnel !== undefined &&
          (!instance.openAiTunnel || typeof instance.openAiTunnel !== 'object'))) {
      throw new Error('FLEET_RELOAD_INVALID_INVENTORY');
    }
    ids.add(instance.id);
  }
  return state.instances as FleetInstance[];
}

/**
 * Rebase the observer's cache only. Never normalize away a runtime ownership
 * marker or replace state that the local controller changed since observing it.
 * This is an explicit refresh, not authorization or a retry of a write.
 */
export function reconcilePassiveFleetInventory(
  current: readonly FleetInstance[], observedSnapshot: string, latestRaw: string | undefined,
): { instances: FleetInstance[]; observedSnapshot: string } {
  if (JSON.stringify(current) !== observedSnapshot) throw new Error('FLEET_RELOAD_LOCAL_STATE_CHANGED');
  if (latestRaw === undefined && observedSnapshot !== '[]') throw new Error('FLEET_INVENTORY_STALE_WRITER');
  const instances = latestRaw === undefined ? [] : parseInventory(latestRaw);
  for (const instance of [...current, ...instances]) {
    if (!passive(instance) || (instance.openAiTunnel && !passive(instance.openAiTunnel))) {
      throw new Error('FLEET_RELOAD_ACTIVE_OR_UNCERTAIN');
    }
  }
  return { instances, observedSnapshot: JSON.stringify(instances) };
}
