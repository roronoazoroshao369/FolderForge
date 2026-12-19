import type { FleetInstance } from './types';

/** A persisted stop fence is not proof that the supervisor has exited. */
export function openAiTunnelUiState(instance: FleetInstance) {
  const tunnel = instance.openAiTunnel;
  const stopping = tunnel?.state === 'stopping' || tunnel?.lastError === 'OPENAI_TUNNEL_STOP_UNVERIFIED';
  const active = stopping || tunnel?.state === 'running' || tunnel?.state === 'starting';
  return { blocksStart: active, canStop: active, stopping };
}

/** The stop endpoint accepts a request even while termination is unverified. */
export function openAiTunnelStopToast(
  id: string,
  result: { ok?: boolean; data?: FleetInstance; error?: string },
): { kind: 'success' | 'error'; message: string } {
  if (!result.ok || !result.data || result.data.id !== id) {
    return { kind: 'error', message: result.error ?? 'OpenAI tunnel stop outcome could not be verified.' };
  }
  if (openAiTunnelUiState(result.data).stopping) {
    return {
      kind: 'error',
      message: `OpenAI tunnel stop requested for ${id}; supervisor termination unverified. Retry stop to verify.`,
    };
  }
  if (result.data.openAiTunnel?.state === 'stopped') {
    return { kind: 'success', message: `OpenAI tunnel stopped for ${id}` };
  }
  return { kind: 'error', message: 'OpenAI tunnel stop outcome could not be verified.' };
}
