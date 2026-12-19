import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { FleetInstance } from '../../packages/mission-control/src/types.js';

const installed = existsSync(fileURLToPath(new URL('../../packages/mission-control/node_modules/react/package.json', import.meta.url)));
const required = process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_JOB === 'compatibility' &&
  Boolean(process.env.GITHUB_REPOSITORY) && process.env.GITHUB_WORKFLOW_REF?.startsWith(`${process.env.GITHUB_REPOSITORY}/.github/workflows/ci.yml@`);
const old = {
  id: 'flt_fixture', projectPath: 'fixture', port: 7410, name: 'test',
  toolsPreset: 'readonly', policyMode: 'safe', authMode: 'token', state: 'failed',
  openAiTunnel: { state: 'stopped', tunnelId: 'tunnel_fixture', apiKeyEnv: 'TEST_KEY', oauth: false },
} satisfies FleetInstance;

describe.skipIf(!installed && !required)('Fleet runtime recovery owner observations', () => {
  let target: typeof import('../../packages/mission-control/src/fleet-runtime-recovery.js')['fleetRuntimeRecoveryTarget'];
  let outcome: typeof import('../../packages/mission-control/src/fleet-runtime-recovery.js')['fleetRuntimeRecoveryOutcome'];

  beforeAll(async () => {
    if (!installed) throw new Error('Mission Control dependencies are required for Fleet recovery tests.');
    ({ fleetRuntimeRecoveryTarget: target, fleetRuntimeRecoveryOutcome: outcome } =
      await import('../../packages/mission-control/src/fleet-runtime-recovery.js'));
  });

  it('binds recovery to the signed owner’s current observed Fleet port', () => {
    expect(target(old, true, true)).toEqual({ id: old.id, expectedPort: old.port });
    expect(target(old, false, true)).toBeNull();
    expect(target(old, true, false)).toBeNull();
    expect(target({ ...old, port: NaN }, true, true)).toBeNull();
    expect(target({ ...old, state: 'running' }, true, true)).toBeNull();
  });

  it('does not turn an ambiguous, failed or wrong-target response into success', () => {
    const selected = { id: old.id, expectedPort: old.port };
    expect(outcome({ ok: false, error: 'Runtime proof was not available.' }, selected).kind).toBe('error');
    expect(outcome({ ok: false, error: 'FLEET_RUNTIME_BOOT_WITNESS_RECORDED' }, selected).message).toMatch(/next normal boot/);
    expect(outcome({ ok: true }, selected).kind).toBe('error');
    expect(outcome({ ok: true, data: { ...old, id: 'flt_other' } }, selected).kind).toBe('error');
    expect(outcome({ ok: true, data: old }, selected).kind).toBe('error');
    const recovered: FleetInstance = { ...old, state: 'stopped', runtimeRecovered: true };
    expect(outcome({ ok: true, data: recovered }, selected).kind).toBe('success');
    expect(outcome({ ok: true, data: { ...recovered, leaseId: 'lse_other' } }, selected).kind).toBe('error');
    expect(outcome({ ok: true, data: { ...recovered, port: 7500 } }, selected).kind).toBe('error');
    expect(target(recovered, true, true)).toBeNull();
    expect(target({ ...old, runtimeRecovered: true }, true, true)).not.toBeNull();

  });
});
