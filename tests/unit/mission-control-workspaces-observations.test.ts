import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it, vi } from 'vitest';

const { poll, run } = vi.hoisted(() => ({ poll: vi.fn(), run: vi.fn() }));
vi.mock('../../packages/mission-control/src/hooks', () => ({
  useApi: poll, useAction: () => ({ busy: false, error: null, run }),
}));

const installed = existsSync(fileURLToPath(new URL('../../packages/mission-control/node_modules/react/package.json', import.meta.url)));
const required = process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_JOB === 'compatibility' &&
  Boolean(process.env.GITHUB_REPOSITORY) && process.env.GITHUB_WORKFLOW_REF?.startsWith(`${process.env.GITHUB_REPOSITORY}/.github/workflows/ci.yml@`);
const uiRequire = createRequire(new URL('../../packages/mission-control/package.json', import.meta.url));
const observed = { workspaces: [{ root: 'sample-one', current: true }, { root: 'sample-two', current: false }] };
const fresh = (data: unknown) => ({ data, loading: false, error: null });
const failed = (data: unknown = null) => ({ data, loading: false, error: 'fixture transport detail' });

describe.skipIf(!installed && !required)('Mission Control workspace inventory observations', () => {
  let render: (snapshot: { data: unknown; loading: boolean; error: string | null }) => { html: string; text: string };
  beforeAll(async () => {
    if (!installed) throw new Error('Mission Control dependencies required in ci/compatibility for workspace observations.');
    const { createElement } = uiRequire('react');
    const { renderToStaticMarkup } = uiRequire('react-dom/server');
    const { WorkspacesScreen } = await import('../../packages/mission-control/src/screens/Workspaces.js');
    render = (snapshot) => {
      poll.mockImplementation((route: string) => { expect(route).toBe('/workspaces'); return snapshot; });
      const html = renderToStaticMarkup(createElement(WorkspacesScreen));
      expect(run).not.toHaveBeenCalled();
      return { html, text: html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() };
    };
  });

  it('does not announce zero or show empty-folder advice on the first load, first failure, or a missing list', () => {
    const loading = render({ data: null, loading: true, error: null });
    const unavailable = [render(failed()), render(fresh({})), render(fresh({ workspaces: null }))];
    expect(loading.html).toMatch(/role="status"[^>]*>Loading workspace list/);
    for (const result of [loading, ...unavailable]) {
      expect(result.text).not.toMatch(/0 registered|No workspaces registered|Add a folder above/);
      expect(result.text).toContain('Add folder');
    }
    for (const result of unavailable) {
      expect(result.text).toContain('Workspace list unavailable');
      expect(result.text).not.toContain('fixture transport detail');
    }
  });

  it.each([[null], [{}], [{ root: { name: 'not a path' } }], [{ root: 'sample-one', current: 'false' }]])(
    'does not treat malformed observations as registered or current workspaces', (row) => {
      const { text } = render(fresh({ workspaces: [row] }));
      expect(text).toContain('Workspace list unavailable');
      expect(text).not.toMatch(/1 registered|No workspaces registered|sample-one current/);
    },
  );

  it('does not present a snapshot with two reported current rows as a usable inventory', () => {
    const ambiguous = { workspaces: [{ root: 'alpha', current: true }, { root: 'beta', current: true }] };
    for (const snapshot of [fresh(ambiguous), failed(ambiguous)]) {
      const { text } = render(snapshot);
      expect(text).toContain('Workspace list unavailable');
      expect(text).not.toMatch(/2 registered|alpha (last known )?current|beta (last known )?current/);
    }
  });

  it('does not count a whitespace-only path as a workspace', () => {
    const { text } = render(fresh({ workspaces: [{ root: ' \t ', current: true }] }));
    expect(text).toContain('Workspace list unavailable');
    expect(text).not.toContain('1 registered');
  });

  it('renders a genuine path containing spaces exactly as supplied', () => {
    const path = '/sample/ project  notes ';
    const { html, text } = render(fresh({ workspaces: [{ root: path, current: false }] }));
    expect(html).toContain('>' + path + '</code>');
    expect(text).toContain('1 registered');
    expect(text).toContain('registered Switch');
  });

  it('reserves the empty inventory and add-folder guidance for an explicitly observed empty list', () => {
    const { text } = render(fresh({ workspaces: [] }));
    expect(text).toContain('0 registered');
    expect(text).toContain('No workspaces registered');
    expect(text).toContain('Add a folder above');
    expect(text).not.toMatch(/last known|unavailable/i);
  });

  it('preserves the reported current and registered rows and switch for the noncurrent row', () => {
    const { html, text } = render(fresh(observed));
    expect(html).toMatch(/role="status"[^>]*>2 registered/);
    expect(text).toMatch(/sample-one current/);
    expect(text).toMatch(/sample-two registered Switch/);
    expect(text).not.toMatch(/last known|unavailable/i);
  });

  it('does not infer current from the presence of a registration without a selection flag', () => {
    const { text } = render(fresh({ workspaces: [{ path: 'sample-three' }] }));
    expect(text).toContain('1 registered');
    expect(text).toMatch(/sample-three registered Switch/);
    expect(text).not.toMatch(/sample-three current/);
  });

  it('marks remembered selections and registrations as last known, not the current path-less target', () => {
    const { html, text } = render(failed(observed));
    expect(html).toMatch(/role="status"[^>]*>Last known: 2 registered/);
    expect(text).toMatch(/sample-one last known current/);
    expect(text).toMatch(/sample-two last known registered Switch/);
    expect(text).toContain('The current workspace may have changed.');
    expect(text).not.toContain('fixture transport detail');
  });

  it('keeps a last-known empty list distinct from a freshly verified empty list', () => {
    const { text } = render(failed({ workspaces: [] }));
    expect(text).toContain('Last known: 0 registered');
    expect(text).toContain('Last known workspace list was empty');
    expect(text).not.toMatch(/No workspaces registered|Add a folder above/);
  });
});
