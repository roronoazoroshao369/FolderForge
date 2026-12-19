import { expect, it } from 'vitest';
import { projectTunnelStopRequestedEvent } from '../../src/dashboard/project-tunnel-stop-audit.js';

it('records the project supervisor stop request without claiming a signal was delivered or the process exited', () => {
  expect(projectTunnelStopRequestedEvent('fixture-principal')).toEqual({
    type: 'dashboard_action',
    summary: 'openai tunnel supervisor stop requested; process exit unverified (principal fixture-principal)',
  });
});
