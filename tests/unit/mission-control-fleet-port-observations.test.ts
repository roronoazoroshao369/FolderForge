import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { FleetInstance, TunnelRecord } from '../../packages/mission-control/src/types.js';

const installed = existsSync(fileURLToPath(new URL('../../packages/mission-control/node_modules/react/package.json', import.meta.url)));
const required = process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_JOB === 'compatibility' &&
  Boolean(process.env.GITHUB_REPOSITORY) && process.env.GITHUB_WORKFLOW_REF?.startsWith(`${process.env.GITHUB_REPOSITORY}/.github/workflows/ci.yml@`);
const quiet: FleetInstance = {
  id: 'fixture', projectPath: 'fixture-project', port: 7410, name: 'test',
  toolsPreset: 'readonly', policyMode: 'safe', authMode: 'token', state: 'stopped',
};
const observation = { signedDashboardOwner: true, fleetObserved: true, tunnels: [] as TunnelRecord[] };
const cloudflare: TunnelRecord = { id: 'test-cf', targetPort: quiet.port, targetUrl: 'http://127.0.0.1:7410', state: 'stopped' };

describe.skipIf(!installed && !required)('Fleet port editor safety hints', () => {
  let reason: typeof import('../../packages/mission-control/src/FleetPorts.js')['fleetPortEditBlockReason'];
  beforeAll(async () => {
    if (!installed) throw new Error('Mission Control dependencies are required for Fleet port editor tests.');
    reason = (await import('../../packages/mission-control/src/FleetPorts.js')).fleetPortEditBlockReason;
  });

  it('offers edits only with owner and fresh runtime context', () => {
    expect(reason(quiet, observation)).toBeNull();
    expect(reason(quiet, { ...observation, signedDashboardOwner: false })).toMatch(/signed Dashboard/);
    expect(reason(quiet, { ...observation, tunnels: undefined })).toMatch(/unavailable/);
    expect(reason({ ...quiet, leaseId: 'test-lease' }, observation)).toMatch(/runtime lease/);
    expect(reason({ ...quiet, state: 'failed' }, observation)).toMatch(/Recover Fleet runtime/);
  });

  it.each(['stopped', 'failed'])('does not treat historical OpenAI %s metadata as teardown proof', state => {
    const instance = { ...quiet, openAiTunnel: { state, tunnelId: 'tunnel_fixture', apiKeyEnv: 'TEST_NAME', oauth: true } };
    expect(reason(instance, observation)).toEqual(expect.stringMatching(/prior OpenAI tunnel processes have stopped/));
  });

  it('only unlocks historical tunnel editing when the server verified this stopped runtime', () => {
    const tunnel = { state: 'stopped', tunnelId: 'tunnel_fixture', apiKeyEnv: 'TEST_NAME', oauth: true };
    const verified = { ...quiet, openAiTunnel: tunnel, runtimeRecovered: true } satisfies FleetInstance;
    expect(reason(verified, observation)).toBeNull();
    expect(reason({ ...verified, sessionId: 'proc_current' }, observation)).toMatch(/runtime lease/);
    expect(reason({ ...verified, openAiTunnel: { ...tunnel, state: 'running' } }, observation)).toMatch(/active or unverified/);
    expect(reason(verified, { ...observation, tunnels: [cloudflare] })).toMatch(/Cloudflare tunnel record/);
  });

  it('does not claim eligibility while a Cloudflare record retains the current port', () => {
    expect(reason(quiet, { ...observation, tunnels: [cloudflare] })).toEqual(expect.stringMatching(/Cloudflare tunnel record/));
    expect(reason(quiet, { ...observation, tunnels: [{ ...cloudflare, targetPort: 7420 }] })).toBeNull();
  });
});
