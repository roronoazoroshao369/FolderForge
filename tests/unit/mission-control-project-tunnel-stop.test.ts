import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { poll, run, reload, toast, buttons, disabled } = vi.hoisted(() => ({
  poll: vi.fn(), run: vi.fn(), reload: vi.fn(), toast: vi.fn(),
  buttons: new Map<string, () => void>(), disabled: new Map<string, boolean>(),
}));
vi.mock('../../packages/mission-control/src/hooks', () => ({
  useApi: poll, useAction: () => ({ busy: false, error: null, run }),
}));
vi.mock('../../packages/mission-control/src/ui', async (importOriginal) => {
  const ui = await importOriginal<typeof import('../../packages/mission-control/src/ui.js')>();
  return {
    ...ui, useToast: () => toast,
    Button: (props: Parameters<typeof ui.Button>[0]) => {
      if (typeof props.children === 'string' && props.onClick && !buttons.has(props.children)) {
        buttons.set(props.children, props.onClick);
        disabled.set(props.children, Boolean(props.disabled));
      }
      return ui.Button(props);
    },
  };
});

const installed = existsSync(fileURLToPath(new URL('../../packages/mission-control/node_modules/react/package.json', import.meta.url)));
const required = process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_JOB === 'compatibility' &&
  Boolean(process.env.GITHUB_REPOSITORY) && process.env.GITHUB_WORKFLOW_REF?.startsWith(`${process.env.GITHUB_REPOSITORY}/.github/workflows/ci.yml@`);
const uiRequire = createRequire(new URL('../../packages/mission-control/package.json', import.meta.url));

describe.skipIf(!installed && !required)('project ChatGPT tunnel supervisor observations', () => {
  let render: (running: boolean, error?: string | null) => string;
  beforeAll(async () => {
    if (!installed) throw new Error('Mission Control dependencies are required in ci/compatibility.');
    const { createElement } = uiRequire('react');
    const { renderToStaticMarkup } = uiRequire('react-dom/server');
    const { TunnelsScreen } = await import('../../packages/mission-control/src/screens/Tunnels.js');
    render = (running, error = null) => {
      // The separate quick tunnel also has a Start tunnel button. Capture the first one per render.
      buttons.clear();
      disabled.clear();
      poll.mockImplementation((route: string) => ({
        data: route === '/openai-tunnel/status' ? { configured: true, running, apiKeyPresent: true } : null,
        error: route === '/openai-tunnel/status' ? error : null, loading: false, reload,
      }));
      return renderToStaticMarkup(createElement(TunnelsScreen)).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    };
  });
  beforeEach(() => { vi.clearAllMocks(); });

  it('does not infer confirmed exit from no observed running supervisor', () => {
    const text = render(false);
    expect(text).toContain('Supervisor not observed running');
    expect(text).not.toContain('Supervisor stopped');
    expect(buttons.has('Stop tunnel')).toBe(false);
  });

  it('keeps the observed running state and stop control', () => {
    expect(render(true)).toContain('Supervisor running');
    expect(buttons.has('Stop tunnel')).toBe(true);
  });

  it.each([
    [true, 'running', 'Stop tunnel'],
    [false, 'not observed running', 'Start tunnel'],
  ] as const)('qualifies stale supervisor data and restores fresh actions (running=%s)', (running, label, control) => {
    const stale = render(running, 'poll failed');
    expect(stale).toContain('Refresh failed. Showing last known tunnel settings.');
    expect(stale).toContain('Supervisor Last known: ' + label);
    expect(stale).not.toContain('Supervisor ' + label);
    expect(disabled.get(control)).toBe(true);

    const fresh = render(running);
    expect(fresh).not.toContain('Refresh failed');
    expect(fresh).not.toContain('Last known:');
    expect(fresh).toContain('Supervisor ' + label);
    expect(disabled.get(control)).toBe(false);
  });

  it('reports only a request after the stop action succeeds, not verified process exit', async () => {
    run.mockResolvedValue(true);
    render(true);
    buttons.get('Stop tunnel')!();
    await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(run).toHaveBeenCalledWith('/openai-tunnel/stop');
    expect(toast).toHaveBeenCalledWith('success', expect.stringMatching(/stop requested.*exit unverified/i));
    expect(toast).not.toHaveBeenCalledWith('success', expect.stringMatching(/supervisor stopped/i));
  });

  it('does not report a stop request as accepted if the action fails', async () => {
    run.mockResolvedValue(false);
    render(true);
    buttons.get('Stop tunnel')!();
    await Promise.resolve();
    expect(run).toHaveBeenCalledWith('/openai-tunnel/stop');
    expect(reload).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
  });
});
