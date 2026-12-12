import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it, vi } from 'vitest';

const { poll, run } = vi.hoisted(() => ({ poll: vi.fn(), run: vi.fn() }));
vi.mock('../../packages/mission-control/src/hooks', () => ({
  useApi: poll, useAction: () => ({ run, busy: false, error: null }),
}));

const installed = existsSync(fileURLToPath(new URL('../../packages/mission-control/node_modules/react/package.json', import.meta.url)));
const required = process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_JOB === 'compatibility' &&
  Boolean(process.env.GITHUB_REPOSITORY) && process.env.GITHUB_WORKFLOW_REF?.startsWith(`${process.env.GITHUB_REPOSITORY}/.github/workflows/ci.yml@`);
const uiRequire = createRequire(new URL('../../packages/mission-control/package.json', import.meta.url));
const policy = { policy: { mode: 'safe' } };
const runtime = { terminal: {
  defaultTimeoutMs: 42000, maxOutputBytes: 65536, envPolicy: 'redact',
  sandbox: { mode: 'process', requireInDanger: true },
} };
type Poll = { data: unknown; error?: string; loading?: boolean };

describe.skipIf(!installed && !required)('Settings observations', () => {
  let render: (status: Poll, limits: Poll) => string;
  beforeAll(async () => {
    if (!installed) throw new Error('Mission Control dependencies are required in ci/compatibility for Settings.');
    const { createElement } = uiRequire('react');
    const { renderToStaticMarkup } = uiRequire('react-dom/server');
    const { SettingsScreen } = await import('../../packages/mission-control/src/screens/Settings.js');
    render = (status, limits) => {
      poll.mockImplementation((path: string) => {
        expect(['/status', '/runtime/settings']).toContain(path);
        return { loading: false, error: null, ...(path === '/status' ? status : limits) };
      });
      const html = renderToStaticMarkup(createElement(SettingsScreen));
      expect(run).not.toHaveBeenCalled();
      return html;
    };
  });

  it('never offers a default policy while loading or after a failed first request', () => {
    for (const snapshot of [{ data: null, loading: true }, { data: null, error: 'offline' }]) {
      const html = render(snapshot, snapshot);
      expect(html).not.toContain('value="dev"');
      expect(html).toMatch(/<button[^>]* disabled=""[^>]*>Apply<\/button>/);
      expect(html).not.toMatch(/effective runtime configuration|Save terminal limits/);
      if (snapshot.loading) expect(html).toContain('Loading runtime configuration');
      else {
        expect(html).toContain('Runtime configuration unavailable');
        expect(html).not.toContain('Loading runtime configuration');
      }
    }
  });

  it('does not present malformed settings as an observation', () => {
    for (const terminal of [{}, { ...runtime.terminal, maxOutputBytes: 0 }, { ...runtime.terminal, sandbox: null }]) {
      const html = render({ data: { policy: { mode: 'unknown' } } }, { data: { terminal } });
      expect(html).toMatch(/<select[^>]* disabled=""/);
      expect(html).toContain('Runtime configuration unavailable');
    }
  });

  it.each([
    ['environment policy', { ...runtime.terminal, envPolicy: 'unknown' }],
    ['sandbox mode', { ...runtime.terminal, sandbox: { ...runtime.terminal.sandbox, mode: 'unknown' } }],
  ])('does not offer to save an unknown %s', (_, terminal) => {
    const html = render({ data: policy }, { data: { terminal } });
    expect(html).toContain('Runtime configuration unavailable');
    expect(html).not.toMatch(/effective runtime configuration|Save terminal limits/);
    expect(html).not.toMatch(/<button[^>]* disabled=""[^>]*>Apply/);
  });

  it('renders observed values, including non-default limits, without a stale label', () => {
    const html = render({ data: policy }, { data: runtime });
    expect(html).toContain('value="safe" selected=""');
    expect(html).toContain('value="42000"');
    expect(html).toContain('value="65536"');
    expect(html).toContain('effective runtime configuration');
    expect(html).not.toMatch(/ disabled=""|last known/i);
  });

  it('isolates a policy refresh failure from fresh terminal limits', () => {
    const html = render({ data: policy, error: 'policy offline' }, { data: runtime });
    expect(html).toContain('policy offline');
    expect(html).toMatch(/last known policy/i);
    expect(html).toMatch(/<select[^>]* disabled=""/);
    expect(html).toMatch(/<button[^>]* disabled=""[^>]*>Apply<\/button>/);
    expect(html).not.toMatch(/<button[^>]* disabled=""[^>]*>Save terminal limits/);
  });

  it('qualifies stale terminal limits and prevents saving them without blocking policy', () => {
    const html = render({ data: policy }, { data: runtime, error: 'limits offline' });
    expect(html).toContain('limits offline');
    expect(html).toMatch(/last known runtime configuration/i);
    expect(html).not.toContain('effective runtime configuration');
    expect(html).toMatch(/<button[^>]* disabled=""[^>]*>Save terminal limits<\/button>/);
    expect(html).not.toMatch(/<button[^>]* disabled=""[^>]*>Apply/);
  });
});
