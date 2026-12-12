import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it, vi } from 'vitest';

const { poll, action, run } = vi.hoisted(() => ({ poll: vi.fn(), action: vi.fn(), run: vi.fn() }));
vi.mock('../../packages/mission-control/src/hooks', () => ({ useApi: poll, useAction: action }));

const installed = existsSync(fileURLToPath(new URL('../../packages/mission-control/node_modules/react/package.json', import.meta.url)));
const required = process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_JOB === 'compatibility' &&
  Boolean(process.env.GITHUB_REPOSITORY) && process.env.GITHUB_WORKFLOW_REF?.startsWith(`${process.env.GITHUB_REPOSITORY}/.github/workflows/ci.yml@`);
const uiRequire = createRequire(new URL('../../packages/mission-control/package.json', import.meta.url));
const rows = [{ id: 'req-1', toolName: 'fixture-pending' }, { id: 'req-2', tool: 'fixture-resolved', status: 'approved' }];

describe.skipIf(!installed && !required)('Approvals list observations', () => {
  let render: (data: unknown, error?: string | null, loading?: boolean, actionError?: string | null) => string;
  beforeAll(async () => {
    if (!installed) throw new Error('Mission Control dependencies are required in ci/compatibility for approval observations.');
    const { createElement } = uiRequire('react');
    const { renderToStaticMarkup } = uiRequire('react-dom/server');
    const { ApprovalsScreen } = await import('../../packages/mission-control/src/screens/Approvals.js');
    render = (data, error = null, loading = false, actionError = null) => {
      poll.mockImplementation((path: string) => { expect(path).toBe('/approvals'); return { data, error, loading }; });
      action.mockReturnValue({ run, busy: false, error: actionError });
      const html = renderToStaticMarkup(createElement(ApprovalsScreen));
      expect(run).not.toHaveBeenCalled();
      return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    };
  });

  it('keeps initial loading distinct from an empty or failed list', () => {
    expect(render(null, null, true)).not.toMatch(/No pending approvals|Approval list unavailable/);
  });

  it('does not claim there are no pending requests on a first failure or absent list', () => {
    expect(render(null, 'fixture poll error')).toContain('fixture poll error');
    for (const data of [null, {}, { pending: 'unexpected' }]) {
      const text = render(data, 'fixture poll error');
      expect(text).toContain('Approval list unavailable');
      expect(text).not.toContain('No pending approvals');
    }
  });

  it('uses current empty wording only for an observed empty list and prefers canonical pending', () => {
    for (const data of [{ pending: [], approvals: rows }, { approvals: [] }]) {
      const text = render(data);
      expect(text).toContain('No pending approvals');
      expect(text).not.toMatch(/Last known|fixture-pending/);
    }
  });

  it('qualifies an empty snapshot after refresh failure without calling it current', () => {
    const text = render({ pending: [] }, 'fixture poll error');
    expect(text).toContain('Last known approval list was empty');
    expect(text).not.toContain('No pending approvals');
    expect(text).toContain('fixture poll error');
  });

  it.each([['pending', null], ['approvals', 'fixture poll error']] as const)(
    'retains decision controls and qualifies the populated %s snapshot only after refresh failure', (key, error) => {
      const text = render({ [key]: rows }, error);
      expect(text).toContain('2 shown');
      expect(text).toContain('fixture-pending');
      expect(text).toContain('fixture-resolved');
      expect(text.match(/\bApprove\b/g)).toHaveLength(1);
      expect(text.match(/\bDeny\b/g)).toHaveLength(1);
      if (error) {
        expect(text).toContain('Last known: 2 shown');
        expect(text).toContain('Request statuses may have changed.');
      } else {
        expect(text).not.toMatch(/Last known|Request statuses may have changed/);
      }
    },
  );

  it('keeps action errors distinct from refresh failures with the existing error precedence', () => {
    expect(render({ pending: [] }, null, false, 'fixture action error')).toContain('No pending approvals');
    const text = render({ pending: [] }, 'fixture poll error', false, 'fixture action error');
    expect(text).toContain('fixture action error');
    expect(text).not.toContain('fixture poll error');
  });
});
