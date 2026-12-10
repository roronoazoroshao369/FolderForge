import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { FleetInstance } from '../../packages/mission-control/src/types.js';

const poll = vi.hoisted(() => vi.fn());
vi.mock('../../packages/mission-control/src/hooks', () => ({
  useApi: poll,
  useAction: () => ({ busy: false, error: null }),
}));

const uiRequire = createRequire(new URL('../../packages/mission-control/package.json', import.meta.url));
const uiInstalled = existsSync(fileURLToPath(new URL('../../packages/mission-control/node_modules/react/package.json', import.meta.url)));
// .github/workflows/ci.yml installs the UI's lockfile in jobs.compatibility.
function suiteMode(installed: boolean, env: NodeJS.ProcessEnv): 'run' | 'skip' | 'missing-required' {
  if (installed) return 'run';
  return env.GITHUB_ACTIONS === 'true' && env.GITHUB_JOB === 'compatibility' && env.GITHUB_REPOSITORY &&
    env.GITHUB_WORKFLOW_REF?.startsWith(`${env.GITHUB_REPOSITORY}/.github/workflows/ci.yml@`)
    ? 'missing-required' : 'skip';
}
const mode = suiteMode(uiInstalled, process.env);

it('requires UI dependencies only on this repository’s compatibility workflow job', () => {
  const hosted = {
    GITHUB_ACTIONS: 'true', GITHUB_JOB: 'compatibility', GITHUB_REPOSITORY: 'fixture/repo',
    GITHUB_WORKFLOW_REF: 'fixture/repo/.github/workflows/ci.yml@refs/pull/1/merge',
  };
  expect(suiteMode(false, hosted)).toBe('missing-required');
  expect(suiteMode(false, { ...hosted, GITHUB_JOB: 'native-golden' })).toBe('skip');
  expect(suiteMode(false, { ...hosted, GITHUB_WORKFLOW_REF: 'fixture/repo/.github/workflows/other.yml@refs/heads/main' })).toBe('skip');
  expect(suiteMode(false, { CI: 'true' })).toBe('skip');
  expect(suiteMode(false, {})).toBe('skip');
  expect(suiteMode(true, {})).toBe('run');
});

const row: FleetInstance = {
  id: 'flt_fixture', port: 7410, state: 'running', name: 'fixture', projectPath: '/private-fixture',
  toolsPreset: 'full', policyMode: 'dev', authMode: 'token',
};
type FleetPoll = { loading: boolean; error: string | null; data: { instances: FleetInstance[] } | null };

describe.skipIf(mode === 'skip')('Overview Fleet quick view', () => {
  let render: (snapshot: FleetPoll) => string;
  beforeAll(async () => {
    if (mode === 'missing-required') throw new Error('Mission Control dependencies are required in the ci/compatibility job to verify Fleet quick view.');
    // Use the UI's installed React/renderer pair; isolated SSR does not mount hooks or contact Fleet.
    const { createElement } = uiRequire('react');
    const { renderToStaticMarkup } = uiRequire('react-dom/server');
    const { StaticRouter } = uiRequire('react-router-dom');
    const { OverviewScreen } = await import('../../packages/mission-control/src/screens/Overview.js');
    render = (snapshot) => {
      poll.mockImplementation((path: string) => path === '/fleet' ? snapshot : { data: {}, loading: false, error: null });
      const markup = renderToStaticMarkup(createElement(StaticRouter, { location: '/' }, createElement(OverviewScreen)));
      return markup.slice(markup.indexOf('Fleet quick view'));
    };
  });

  it('keeps the Fleet skeleton when other polls have completed first', () => {
    const html = render({ loading: true, data: null, error: null });
    expect(html).toContain('animate-pulse');
    expect(html).not.toContain('No instances yet');
  });

  it.each([null, { instances: [] }])('does not report an empty fleet on an unsuccessful poll (%#)', (data) => {
    const html = render({ loading: false, data, error: 'private error details' });
    expect(html).toContain('Fleet status unavailable');
    expect(html).not.toContain('No instances yet');
    expect(html).not.toContain('Provision a folder');
    expect(html).not.toContain('private error details');
  });

  it('does not turn a settled but absent snapshot into zero instances', () => {
    const html = render({ loading: false, data: null, error: null });
    expect(html).toContain('Fleet status unavailable');
    expect(html).not.toContain('No instances yet');
  });

  it('shows the empty state only after a successful empty snapshot', () => {
    expect(render({ loading: false, data: { instances: [] }, error: null })).toContain('No instances yet');
  });

  it.each([null, 'private error details'])('preserves rows and labels only a failed refresh as last known (%#)', (error) => {
    const html = render({ loading: false, data: { instances: [row] }, error });
    const header = html.slice(0, html.indexOf('</thead>'));
    const columns = Array.from(header.matchAll(/<th\b[^>]*>([^<]+)<\/th>/g), (match) => match[1]);
    expect(columns).toEqual(['Instance', 'MCP port', 'Fleet state']);
    for (const value of ['flt_fixture', '7410', 'running']) expect(html).toContain(value);
    expect(html).not.toContain(row.projectPath);
    expect(html).not.toContain('private error details');
    if (error) expect(html).toMatch(/last known/i);
    else expect(html).not.toMatch(/last known/i);
  });
});
