import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { CapabilityManifest, ToolsCatalog } from '../../packages/mission-control/src/types.js';

const poll = vi.hoisted(() => vi.fn());
vi.mock('../../packages/mission-control/src/hooks', () => ({ useApi: poll }));

// Root-only installs omit the UI. Its dedicated compatibility job must not silently skip.
const installed = existsSync(fileURLToPath(new URL('../../packages/mission-control/node_modules/react/package.json', import.meta.url)));
const required = process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_JOB === 'compatibility' &&
  Boolean(process.env.GITHUB_REPOSITORY) && process.env.GITHUB_WORKFLOW_REF?.startsWith(`${process.env.GITHUB_REPOSITORY}/.github/workflows/ci.yml@`);
const uiRequire = createRequire(new URL('../../packages/mission-control/package.json', import.meta.url));
type Snapshot = { loading: boolean; data: ToolsCatalog | null; error: string | null };
type CapSnapshot = { loading: boolean; data: CapabilityManifest | null; error: string | null; reload?: () => void };
const fresh = (data: ToolsCatalog): Snapshot => ({ loading: false, data, error: null });
const failed = (data: ToolsCatalog | null = null): Snapshot => ({ loading: false, data, error: 'fixture transport message' });
const sample: ToolsCatalog = {
  tools: [{ name: 'palette_preview', group: 'art', risk: 'LOW', mutates: false, description: 'Preview a palette' }],
  presets: { creative: { groups: ['art'], toolCount: 1 } },
};
const sampleCapabilities: CapabilityManifest = {
  schemaVersion: 1,
  detectedAt: '2026-12-19T10:00:00.000Z',
  platform: 'linux',
  arch: 'x64',
  nodeVersion: 'v22.12.0',
  summary: {
    total: 3,
    available: 1,
    degraded: 1,
    missing: 1,
    sensesReady: ['browser'],
  },
  capabilities: [
    {
      id: 'playwright',
      label: 'Playwright',
      category: 'browser',
      status: 'available',
      available: true,
      version: '1.50.0',
    },
    {
      id: 'ffmpeg',
      label: 'FFmpeg',
      category: 'media',
      status: 'degraded',
      available: false,
      detail: 'libx264 encoder missing',
    },
    {
      id: 'blender',
      label: 'Blender',
      category: 'creative',
      status: 'missing',
      available: false,
      detail: 'not found on PATH',
    },
  ],
};

describe.skipIf(!installed && !required)('Mission Control Tools catalog observations', () => {
  let render: (snapshot: Snapshot, filter?: string, capabilities?: CapSnapshot) => string;
  beforeAll(async () => {
    if (!installed) throw new Error('Mission Control dependencies required in ci/compatibility for Tools catalog tests.');
    const { createElement } = uiRequire('react');
    const { renderToStaticMarkup } = uiRequire('react-dom/server');
    const screens = await import('../../packages/mission-control/src/screens/Tools.js');
    render = (snapshot, filter, capabilities) => {
      poll.mockImplementation((route: string) => {
        expect(['/tools', '/capabilities']).toContain(route);
        if (route === '/capabilities') {
          return capabilities ?? { loading: false, data: null, error: null, reload: () => {} };
        }
        return snapshot;
      });
      const element =
        filter === undefined && capabilities === undefined
          ? createElement(screens.ToolsScreen)
          : createElement(screens.ToolsCatalogView, {
              catalog: snapshot,
              ...(capabilities !== undefined ? { capabilities } : {}),
              filter: filter ?? '',
              onFilterChange: () => {},
            });
      return renderToStaticMarkup(element).replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
    };
  });

  it('never reports zero or a filter miss on first load, first failure, or a response omitting the tool list', () => {
    const loading = render({ loading: true, data: null, error: null });
    expect(loading).toMatch(/loading catalog/i);
    for (const text of [loading, render(failed()), render(fresh({}))]) {
      expect(text).not.toMatch(/0 of 0 tools|No tools match|No tools listed/i);
    }
    expect(render(failed())).toMatch(/Tool catalog unavailable/i);
    expect(render(fresh({}))).toMatch(/Tool catalog unavailable/i);
    expect(render(failed())).not.toContain('fixture transport message');
  });

  it('reports an observed empty catalog rather than suggesting a search filter', () => {
    const text = render(fresh({ tools: [] }));
    expect(text).toContain('0 of 0 tools');
    expect(text).toContain('No tools listed');
    expect(text).not.toMatch(/No tools match|different filter|last known/i);
  });

  it('uses singular and plural tool labels in group headings', () => {
    const shared = { group: 'art', risk: 'LOW', mutates: false } as const;
    const catalog = fresh({ tools: [
      { ...shared, name: 'palette_preview' },
      { ...shared, name: 'palette_export' },
    ] });
    expect(render(catalog)).toMatch(/\bart 2 tools\b/);
    expect(render(catalog, 'preview')).toMatch(/\bart 1 tool\b/);
  });

  it('retains known tool rows and presets after refresh failure while clearly qualifying the counts', () => {
    const text = render(failed(sample));
    expect(text).toMatch(/Last known: 1 of 1 tools/i);
    expect(text).toContain('palette_preview');
    expect(text).toContain('creative');
    expect(text).not.toContain('fixture transport message');
    const oldEmpty = render(failed({ tools: [] }));
    expect(oldEmpty).toMatch(/Last known: 0 of 0 tools/i);
    expect(oldEmpty).toMatch(/Last known catalog was empty/i);
    expect(oldEmpty).not.toContain('No tools listed');
  });

  it('keeps normal grouping, search results, and a genuine no-match distinct from an empty or unavailable catalog', () => {
    const normal = render(fresh(sample));
    expect(normal).toContain('1 of 1 tools');
    expect(normal).toContain('palette_preview');
    expect(normal).not.toMatch(/last known|unavailable/i);
    expect(render(fresh(sample), 'palette')).toContain('palette_preview');
    const miss = render(fresh(sample), 'missing');
    expect(miss).toContain('0 of 1 tools');
    expect(miss).toContain('No tools match');
    expect(miss).not.toContain('No tools listed');
    expect(render(failed(sample), 'missing')).toContain('No matches in the last known catalog');
  });

  it('renders Host Capabilities & Senses summary counts and available, degraded, and missing badges', () => {
    const text = render(fresh(sample), '', {
      loading: false,
      data: sampleCapabilities,
      error: null,
      reload: () => {},
    });
    expect(text).toContain('Host Capabilities & Senses');
    expect(text).toContain('1 / 3 ready');
    expect(text).toContain('linux/x64');
    expect(text).toContain('Re-scan');
    expect(text).toContain('Playwright');
    expect(text).toContain('1.50.0');
    expect(text).toContain('available');
    expect(text).toContain('FFmpeg');
    expect(text).toContain('degraded');
    expect(text).toContain('Blender');
    expect(text).toContain('missing');
    expect(text).toContain('Senses ready: browser');
  });
});
