import { describe, expect, it } from 'vitest';
import { openAiTunnelUiState, openAiTunnelStopToast } from '../../packages/mission-control/src/fleet-openai-tunnel.js';
import type { FleetInstance } from '../../packages/mission-control/src/types.js';

const instance: FleetInstance = {
  id: 'flt_test', name: 'fixture', projectPath: '/fixture', port: 7410,
  toolsPreset: 'full', policyMode: 'dev', authMode: 'token', state: 'stopped',
};
const tunnel = (state: string, lastError?: string): FleetInstance => ({
  ...instance,
  openAiTunnel: { state, lastError, tunnelId: 'tunnel_' + '1'.repeat(32), apiKeyEnv: 'CONTROL_PLANE_API_KEY', oauth: false },
});

describe('Fleet OpenAI tunnel stop UI', () => {
  it('blocks startup, keeps supervisor logs, and offers stop retry while termination is unverified', () => {
    for (const row of [tunnel('stopping'), tunnel('failed', 'OPENAI_TUNNEL_STOP_UNVERIFIED')]) {
      expect(openAiTunnelUiState(row)).toMatchObject({ blocksStart: true, canStop: true, stopping: true });
    }
    for (const state of ['running', 'starting']) {
      expect(openAiTunnelUiState(tunnel(state))).toMatchObject({ blocksStart: true, canStop: true, stopping: false });
    }
    for (const row of [instance, tunnel('stopped'), tunnel('failed')]) {
      expect(openAiTunnelUiState(row)).toMatchObject({ blocksStart: false, canStop: false, stopping: false });
    }
  });

  it('does not show a stop-completed message for an accepted but unverified stop', () => {
    const pending = openAiTunnelStopToast(instance.id, { ok: true, data: tunnel('stopping') });
    expect(pending.kind).toBe('error');
    expect(pending.message).toMatch(/stop requested.*termination unverified.*retry/i);
    expect(openAiTunnelStopToast(instance.id, { ok: true, data: tunnel('stopped') })).toMatchObject({
      kind: 'success', message: expect.stringContaining('OpenAI tunnel stopped'),
    });
    expect(openAiTunnelStopToast(instance.id, { ok: true })).toMatchObject({ kind: 'error' });
    expect(openAiTunnelStopToast(instance.id, { ok: false, error: 'policy denied' })).toEqual({
      kind: 'error', message: 'policy denied',
    });
  });
});
