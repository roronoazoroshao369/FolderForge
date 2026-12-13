import type { FleetInstance } from './types';

export interface FleetRuntimeRecoveryTarget {
  id: string;
  expectedPort: number;
}

export function fleetRuntimeRecoveryVerified(instance: FleetInstance): boolean {
  return instance.runtimeRecovered === true && instance.state === 'stopped' &&
    instance.pid === undefined && instance.leaseId === undefined && instance.sessionId === undefined &&
    (!instance.openAiTunnel || instance.openAiTunnel.state === 'stopped');
}

export function fleetRuntimeRecoveryTarget(
  instance: FleetInstance,
  signed: boolean,
  observed: boolean,
): FleetRuntimeRecoveryTarget | null {
  if (!signed || !observed || !instance.id || !Number.isInteger(instance.port) ||
      instance.port < 1024 || instance.port > 65535 || fleetRuntimeRecoveryVerified(instance)) return null;
  if (instance.openAiTunnel?.state === 'running' || instance.openAiTunnel?.state === 'starting') return null;
  const hasPriorRuntime = !!instance.openAiTunnel || instance.leaseId !== undefined ||
    instance.pid !== undefined || instance.sessionId !== undefined;
  if (instance.state !== 'failed' && instance.state !== 'stopping' &&
      !(instance.state === 'stopped' && hasPriorRuntime)) return null;
  return { id: instance.id, expectedPort: instance.port };
}

export function fleetRuntimeRecoveryFailure(reason?: string): string {
  if (reason === 'FLEET_RUNTIME_BOOT_WITNESS_RECORDED') {
    return 'Fleet retained. Retry Recover after this host’s next normal boot; restarting only FolderForge is not sufficient.';
  }
  if (reason === 'FLEET_PORT_CHANGED') return 'The Fleet port changed. Review its current state before trying again.';
  if (reason === 'FLEET_RUNTIME_TEARDOWN_UNVERIFIED') {
    return 'Could not verify that the Fleet-owned runtime ended. Fleet, tunnel settings, and files were retained.';
  }
  return 'Fleet runtime recovery was not verified. Reload and check Fleet status before trying again.';
}

export function fleetRuntimeRecoveryOutcome(
  result: { ok?: boolean; error?: string; data?: FleetInstance },
  target: FleetRuntimeRecoveryTarget,
): { kind: 'success' | 'error'; message: string } {
  if (result.ok === true && result.data?.id === target.id && result.data.port === target.expectedPort &&
      fleetRuntimeRecoveryVerified(result.data)) {
    return { kind: 'success', message: 'Fleet runtime verified stopped. Refreshing current Fleet state.' };
  }
  return { kind: 'error', message: fleetRuntimeRecoveryFailure(result.error) };
}
