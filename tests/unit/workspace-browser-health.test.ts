import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as runtime from '../../src/adapters/child-mcp/resolve.js';
import type { AdapterDef } from '../../src/core/types.js';
import { loadConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import { ToolRegistry } from '../../src/tools/registry.js';
import { workspaceTools } from '../../src/tools/workspace-tools.js';
import { cleanupIsolatedFixtures, isolatedFixture } from '../integration/fixtures.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  cleanupIsolatedFixtures();
});

function setup(overrides: Partial<AdapterDef> = {}) {
  for (const key of Object.keys(process.env)) {
    if (/^PLAYWRIGHT_MCP_/i.test(key)) vi.stubEnv(key, undefined);
  }
  const root = isolatedFixture();
  const config = loadConfig({ projectRoot: root });
  config.adapters.playwright = { ...runtime.packageLocalPlaywrightDef(true), ...overrides };
  const container = new Container(config);
  vi.spyOn(container.adapters, 'catalog').mockResolvedValue([{ name: 'browser_snapshot' }]);
  const registry = new ToolRegistry(container);
  registry.registerAll(workspaceTools());
  const binary = join(root, 'synthetic-private-browser');
  const probe = vi.spyOn(runtime, 'resolvePlaywrightMcpRuntime').mockReturnValue({
    chromiumExecutablePath: binary, mcpPackageJsonPath: '', mcpVersion: '',
    playwrightCliPath: '', playwrightPackageJsonPath: '', playwrightVersion: '',
  });
  return { binary, probe, check: () => registry.call('workspace_health', {}) };
}

describe('workspace_health Playwright prerequisites', () => {
  it('reports the bundled Chromium file separately from a healthy catalog without exposing its path', async () => {
    const { binary, check } = setup();
    const missing = await check();
    expect(missing).toMatchObject({
      ok: true, data: { adapters: { playwright: { ready: true, tools: 1, bundledChromiumFile: 'missing' } } },
    });
    expect(JSON.stringify(missing.data)).not.toContain(binary);

    writeFileSync(binary, 'fixture, not an executable');
    expect(await check()).toMatchObject({
      data: { adapters: { playwright: { ready: true, bundledChromiumFile: 'present' } } },
    });
  });

  it.each([
    { command: 'custom-child' }, { args: ['--executable-path', '/private/browser'] },
    { args: ['--cdp-endpoint', 'http://redacted.invalid'] }, { env: { PLAYWRIGHT_BROWSERS_PATH: '/private/cache' } },
    { inheritEnv: false }, { sandbox: { mode: 'docker' as const } },
  ])('does not probe a potentially different runtime (%#)', async (overrides) => {
    const { probe, check } = setup(overrides);
    expect(await check()).toMatchObject({
      data: { adapters: { playwright: { ready: true, bundledChromiumFile: 'unknown' } } },
    });
    expect(probe).not.toHaveBeenCalled();
  });

  it('does not probe an inherited MCP override or a disabled adapter', async () => {
    const enabled = setup();
    vi.stubEnv('PLAYWRIGHT_MCP_CDP_ENDPOINT', 'http://redacted.invalid');
    expect(await enabled.check()).toMatchObject({
      data: { adapters: { playwright: { bundledChromiumFile: 'unknown' } } },
    });
    expect(enabled.probe).not.toHaveBeenCalled();

    const disabled = setup({ enabled: false });
    const result = await disabled.check();
    expect(result).toMatchObject({ ok: true, data: { adapters: { playwright: { enabled: false } } } });
    expect(result.data).not.toHaveProperty('adapters.playwright.bundledChromiumFile');
    expect(disabled.probe).not.toHaveBeenCalled();
  });

  it('does not expose a resolution error or mistake it for a missing file', async () => {
    const { probe, check } = setup();
    probe.mockImplementation(() => { throw new Error('private resolution details'); });
    const result = await check();
    expect(result).toMatchObject({ data: { adapters: { playwright: { bundledChromiumFile: 'unknown' } } } });
    expect(JSON.stringify(result.data)).not.toContain('private resolution details');
  });
});
