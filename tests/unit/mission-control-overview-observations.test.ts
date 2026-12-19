import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it, vi } from 'vitest';

const poll = vi.hoisted(() => vi.fn());
vi.mock('../../packages/mission-control/src/hooks', () => ({
  useApi: poll, useAction: () => ({ busy: false, error: null }),
}));

// Root-only development installs omit the SPA; the repository compatibility job explicitly installs it.
const installed = existsSync(fileURLToPath(new URL('../../packages/mission-control/node_modules/react/package.json', import.meta.url)));
const required = process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_JOB === 'compatibility' &&
  Boolean(process.env.GITHUB_REPOSITORY) && process.env.GITHUB_WORKFLOW_REF?.startsWith(`${process.env.GITHUB_REPOSITORY}/.github/workflows/ci.yml@`);
const uiRequire = createRequire(new URL('../../packages/mission-control/package.json', import.meta.url));
const fresh = (data: unknown) => ({ loading: false, data, error: null });
const failed = (data: unknown = null) => ({ loading: false, data, error: 'private transport detail' });
const loading = { loading: true, data: null, error: null };
const fleet = { instances: [
  { id: 'app-a', port: 7410, state: 'running' }, { id: 'app-b', port: 7411, state: 'stopped' },
] };
const tunnels = { tunnels: [{ state: 'running' }, { state: 'stopped' }] };
const approvals = { pending: [{ id: 'a' }, { id: 'b' }] };
const status = { policy: { mode: 'dev' }, server: { version: 'fixture-version' } };
const empty = { '/fleet': fresh({ instances: [] }), '/tunnels': fresh({ tunnels: [] }), '/approvals': fresh({ pending: [] }) };

describe.skipIf(!installed && !required)('Overview local observations', () => {
  let render: (snapshots: Record<string, unknown>) => { text: string; html: string };
  beforeAll(async () => {
    if (!installed) throw new Error('Mission Control dependencies are required in ci/compatibility for Overview observation tests.');
    const { createElement } = uiRequire('react');
    const { renderToStaticMarkup } = uiRequire('react-dom/server');
    const { StaticRouter } = uiRequire('react-router-dom');
    const { OverviewScreen } = await import('../../packages/mission-control/src/screens/Overview.js');
    render = (snapshots) => {
      poll.mockImplementation((route: string) => snapshots[route] ?? loading);
      const html = renderToStaticMarkup(createElement(StaticRouter, { location: '/' }, createElement(OverviewScreen)));
      return { html, text: html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() };
    };
  });

  it('does not present unobserved Fleet, tunnels or approvals as zero or an unobserved control plane as live', () => {
    const { text } = render({});
    for (const label of ['instances running', 'folders provisioned', 'public tunnels', 'pending approvals']) {
      expect(text).toContain(`Loading… ${label}`);
      expect(text).not.toContain(`0 ${label}`);
    }
    expect(text).toContain('Control plane loading');
    expect(text).not.toContain('Set up AI access');
  });

  it('shows verified zero and the unchanged Fleet setup link only for a valid empty inventory', () => {
    const result = render({ ...empty, '/status': fresh(status) });
    for (const label of ['instances running', 'folders provisioned', 'public tunnels', 'pending approvals']) {
      expect(result.text).toContain(`0 ${label}`);
    }
    expect(result.text).toContain('Control plane live');
    expect(result.html).toContain('href="/fleet"');
    expect(result.text).toContain('Set up AI access');
    expect(result.text).not.toContain('Review approvals');
  });

  it('keeps independent successful counts and pending-approval navigation intact', () => {
    const result = render({ '/fleet': fresh(fleet), '/tunnels': failed(), '/approvals': fresh(approvals), '/status': loading });
    expect(result.text).toContain('1 instances running');
    expect(result.text).toContain('2 folders provisioned');
    expect(result.text).toContain('Unavailable public tunnels');
    expect(result.text).toContain('2 pending approvals');
    expect(result.text).toContain('2 approval requests waiting for your decision.');
    expect(result.html).toContain('href="/approvals"');
    expect(result.text).not.toContain('private transport detail');
  });

  it('keeps stale numeric counts (including zero) but distinguishes stale approval context and control-plane data', () => {
    const result = render({ '/fleet': failed({ instances: [] }), '/tunnels': failed(tunnels), '/approvals': failed(approvals), '/status': failed(status) });
    for (const value of ['0 Last known instances running', '0 Last known folders provisioned', '1 Last known public tunnels', '2 Last known pending approvals']) {
      expect(result.text).toContain(value);
    }
    expect(result.text).toMatch(/last known fleet inventory was empty/i);
    expect(result.text).not.toContain('approval requests waiting for your decision');
    expect(result.text).toMatch(/last known snapshot showed 2 pending approval requests/i);
    expect(result.html).toContain('href="/approvals"');
    expect(result.html).toContain('href="/fleet"');
    expect(result.text).toContain('Control plane last known');
    expect(result.text).toContain('fixture-version');
    expect(result.text).not.toContain('private transport detail');
  });

  it('reports unavailable on a first failure and does not print private transport errors', () => {
    const { text } = render({ '/fleet': failed(), '/tunnels': failed(), '/approvals': failed(), '/status': failed() });
    for (const label of ['instances running', 'folders provisioned', 'public tunnels', 'pending approvals']) {
      expect(text).toContain(`Unavailable ${label}`);
    }
    expect(text).toContain('Control plane unavailable');
    expect(text).not.toContain('private transport detail');
    expect(text).not.toContain('Set up AI access');
  });

  it('does not infer zero or offer setup from a successful response lacking the expected collection', () => {
    const { text } = render({ '/fleet': fresh({}), '/tunnels': fresh({}), '/approvals': fresh({}), '/status': fresh({}) });
    for (const label of ['instances running', 'folders provisioned', 'public tunnels', 'pending approvals']) {
      expect(text).toContain(`Unavailable ${label}`);
    }
    expect(text).toContain('Control plane unavailable');
    expect(text).not.toContain('Set up AI access');
  });

  it('separates active capsule bindings from distinct principal IDs and never presents them as slots', () => {
    const summary = { authorizedSessions: 10, distinctActiveCapsulePrincipalIdCount: 1 };
    const { text } = render({ '/mission-control': fresh({
      summary, isolations: [], authorizedSessions: [{ principalId: 'private-principal' }],
    }) });
    expect(text).toContain('Active capsule bindings 10');
    expect(text).toContain('Distinct principal IDs 1');
    expect(text).toContain('These counts do not verify independent users or isolated run slots.');
    expect(text).not.toContain('private-principal');
    expect(text).toContain('No managed task isolations.');
  });

  it('keeps observed zero distinct from a missing or invalid count', () => {
    const summary = { authorizedSessions: 0, distinctActiveCapsulePrincipalIdCount: 0 };
    const { text } = render({ '/mission-control': fresh({ summary, isolations: [] }) });
    expect(text).not.toContain('Workspace Capsules');
    expect(text).toContain('No managed task isolations.');
    const partial = render({ '/mission-control': fresh({ summary: { authorizedSessions: 0 } }) });
    expect(partial.text).toContain('Active capsule bindings 0');
    expect(partial.text).toContain('Distinct principal IDs Unavailable');
    for (const value of [undefined, -1, 1.5, '1', 2, 0]) {
      const legacy = { authorizedSessions: 1, distinctActiveCapsulePrincipalIdCount: value };
      const result = render({ '/mission-control': fresh({ summary: legacy }) });
      expect(result.text).toContain('Active capsule bindings 1');
      expect(result.text).toContain('Distinct principal IDs Unavailable');
    }
  });

  it('distinguishes a pending or unavailable mission snapshot from an observed empty inventory', () => {
    for (const snapshot of [loading, failed(), fresh({}), fresh({ isolations: {} })]) {
      const { text } = render({ '/mission-control': snapshot });
      expect(text).toContain(snapshot.loading ? 'Loading task isolations' : 'Task isolation status unavailable');
      expect(text).toContain(snapshot.loading ? 'Active capsule bindings Loading' : 'Active capsule bindings Unavailable');
      expect(text).not.toContain('No managed task isolations.');
      expect(text).not.toContain('private transport detail');
    }
  });

  it('marks retained observations, including zero, and never shows stale emptiness as current', () => {
    const summary = { authorizedSessions: 0, distinctActiveCapsulePrincipalIdCount: 0 };
    const { text } = render({ '/mission-control': failed({ summary, isolations: [] }) });
    expect(text).toContain('Active capsule bindings 0 Last known');
    expect(text).toContain('Distinct principal IDs 0 Last known');
    expect(text).toContain('Task isolation status unavailable');
    expect(text).not.toContain('No managed task isolations.');
    expect(text).not.toContain('private transport detail');
  });

  it('qualifies retained worktree health, preserving the current worktree display and control', () => {
    const snapshot = { isolations: [{
      id: 'iso-1', taskId: 'task-1', branch: 'fixture', state: 'active',
      worktreeRoot: '/fixture', observedHealth: 'present_consistent',
    }] };
    const current = render({ '/mission-control': fresh(snapshot) });
    expect(current.text).toContain('Health: Available');
    expect(current.text).toContain('Discard…');
    const stale = render({ '/mission-control': failed(snapshot) });
    expect(stale.text).toContain('Last known health: Available');
    expect(stale.text).not.toContain('Health: Available');
    expect(stale.text).not.toContain('private transport detail');
  });
});
