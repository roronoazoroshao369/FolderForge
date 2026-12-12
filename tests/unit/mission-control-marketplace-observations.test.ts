import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { MarketplaceEntryView } from '../../src/marketplace/marketplace-manager.js';

const poll = vi.hoisted(() => vi.fn());
const run = vi.hoisted(() => vi.fn());
vi.mock('../../packages/mission-control/src/hooks', () => ({
  useApi: poll, useAction: () => ({ busy: false, error: null, run }),
}));
const installed = existsSync(fileURLToPath(new URL('../../packages/mission-control/node_modules/react/package.json', import.meta.url)));
const required = process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_JOB === 'compatibility' &&
  Boolean(process.env.GITHUB_REPOSITORY) && process.env.GITHUB_WORKFLOW_REF?.startsWith(`${process.env.GITHUB_REPOSITORY}/.github/workflows/ci.yml@`);
const uiRequire = createRequire(new URL('../../packages/mission-control/package.json', import.meta.url));
const digest = 'a'.repeat(64);
const item: MarketplaceEntryView = {
  schemaVersion: 1, id: 'palette-tools', name: 'Palette tools', version: '1.2.0', publisherId: 'studio',
  publisher: {id: 'studio', name: 'Studio Sample', publicKeyFingerprint: digest, state: 'active', createdAt: 1, updatedAt: 2},
  packageUrl: 'https://example.invalid/palette.tgz', packageDigest: digest, manifestDigest: digest,
  sbomDigest: digest, provenanceDigest: digest, publishedAt: 2, signature: 'fixture-signature',
  provenance: { repository: 'fixture', commit: 'fixture', workflow: 'fixture', sourceDigest: digest },
  compatibility: { folderforge: '*' }, permissions: { network: false, filesystem: 'none', env: [] },
  moderation: { state: 'listed' }, signatureValid: true, trusted: true,
};
const fresh = (data: unknown) => ({ data, loading: false, error: null });
const failed = (data: unknown = null) => ({ data, loading: false, error: 'private test transport detail' });

describe.skipIf(!installed && !required)('Plugins screen inventory and marketplace evidence', () => {
  type Snapshot = { data: unknown; loading: boolean; error: string | null };
  let render: (snapshot: Snapshot, inventory?: Snapshot) => string;
  beforeAll(async () => {
    if (!installed) throw new Error('Mission Control dependencies required in ci/compatibility for marketplace index observations.');
    const { createElement } = uiRequire('react');
    const { renderToStaticMarkup } = uiRequire('react-dom/server');
    const { PluginsScreen } = await import('../../packages/mission-control/src/screens/Plugins.js');
    render = (snapshot, inventory = fresh({ plugins: [] })) => {
      poll.mockImplementation((route: string) => {
        if (route === '/marketplace') return snapshot;
        expect(route).toBe('/plugins');
        return inventory;
      });
      const html = renderToStaticMarkup(createElement(PluginsScreen));
      expect(run).not.toHaveBeenCalled();
      return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    };
  });

  const index = fresh({ entries: [] });
  it('does not report zero installed plugins during the first load', () => {
    const text = render(index, { data: null, loading: true, error: null });
    expect(text).toContain('Loading installed plugins');
    expect(text).not.toMatch(/0 installed|No plugins installed/);
  });

  it('reports a missing inventory without inventing an empty list and preserves the polling error', () => {
    expect(render(index, failed())).toContain('private test transport detail');
    for (const snapshot of [failed(), fresh({}), fresh({ plugins: {} }), fresh({ plugins: [null] })]) {
      const text = render(index, snapshot);
      expect(text).toContain('Installed plugin list unavailable');
      expect(text).not.toMatch(/0 installed|No plugins installed|\bEnable\b|\bDisable\b/);
    }
  });

  it('reserves the current empty message for an actual empty inventory', () => {
    const text = render(index, fresh({ plugins: [] }));
    expect(text).toContain('0 installed');
    expect(text).toContain('No plugins installed');
    expect(text).not.toContain('Last known');
  });

  it('qualifies a retained empty inventory after refresh fails', () => {
    const text = render(index, failed({ plugins: [] }));
    expect(text).toContain('Last known: 0 installed');
    expect(text).toContain('Last known plugin list was empty');
    expect(text).not.toContain('No plugins installed');
  });

  it.each([false, true])('preserves installed rows and controls, qualifying stale=%s', (stale) => {
    const plugins = [{ id: 'fixture-on', enabled: true, version: '1.2.0' }, { id: 'fixture-off', enabled: false }];
    const text = render(index, stale ? failed({ plugins }) : fresh({ plugins }));
    expect(text).toContain('fixture-on 1.2.0 enabled Disable');
    expect(text).toContain('fixture-off — disabled Enable');
    expect(text).toContain('2 installed');
    if (stale) {
      expect(text).toContain('Last known: 2 installed');
      expect(text).toContain('Plugin states may have changed.');
    } else {
      expect(text).not.toMatch(/Last known|Plugin states may have changed/);
    }
  });

  it('renders a real list response shape with the publisher display name, not a verification or availability claim', () => {
    const text = render(fresh({ entries: [item] }));
    expect(text).toContain('palette-tools Studio Sample 1.2.0 Listed Trusted by index');
    expect(text).toContain('No plugins installed');
    expect(text).toContain('Installation and tool availability are not checked here.');
    expect(text).not.toMatch(/verified packages|fixture-signature|example\.invalid/);
  });

  it.each([['yanked', 'Yanked'], ['security-hold', 'Security hold']] as const)(
    'does not turn a valid signature into positive trust when a version is %s', (state, label) => {
      const text = render(fresh({ entries: [{ ...item, moderation: { state }, trusted: false }] }));
      expect(text).toContain(label + ' Not trusted by index');
      expect(text).not.toContain('Trusted by index');
    },
  );

  it('reports an untrusted listed version without equating listing to trust', () => {
    const text = render(fresh({ entries: [{ ...item, publisher: { ...item.publisher, state: 'revoked' }, trusted: false }] }));
    expect(text).toContain('Listed Not trusted by index');
  });

  it('keeps legacy publisher strings and falls back conservatively for incomplete or inconsistent fields', () => {
    const legacy = { id: 'legacy-palette', publisher: 'Archive Studio', version: '1.0.0' };
    expect(render(fresh({ results: [legacy] }))).toContain('legacy-palette Archive Studio 1.0.0 Not reported Not confirmed');
    expect(render(fresh({ entries: [{ ...item, publisher: { ...item.publisher, name: ' ' } }] })))
      .toContain('palette-tools studio 1.2.0');
    for (const entry of [
      { ...item, publisher: { name: {} }, moderation: { state: {} } },
      { ...item, publisher: { ...item.publisher, id: 'different-publisher' } },
      { ...item, trusted: 'true' },
      { ...item, signatureValid: false },
      { ...item, moderation: { state: 'security-hold' } },
      { ...item, publisher: { ...item.publisher, state: 'revoked' } },
    ]) {
      const text = render(fresh({ entries: [entry] }));
      expect(text).toContain('Not confirmed');
      expect(text).not.toContain('Trusted by index');
    }
  });

  it('attributes a conflicting nested publisher to neither its unrelated name nor its unrelated ID', () => {
    const other = { ...item.publisher, name: 'Unrelated Studio', id: 'unrelated-id' };
    for (const [publisherId, expected] of [['studio', 'studio'], [undefined, 'Not reported']] as const) {
      const text = render(fresh({ entries: [{ ...item, publisherId, publisher: other }] }));
      expect(text).not.toContain(other.name);
      expect(text).not.toContain(other.id);
      expect(text).toContain('palette-tools ' + expected + ' 1.2.0 Listed Not confirmed');
    }
  });

  it('distinguishes a missing list from a real empty index and identifies retained snapshots', () => {
    expect(render(fresh({ entries: [] }))).toContain('Marketplace index is empty');
    for (const s of [failed(), fresh({}), fresh({ entries: [null] })]) {
      const text = render(s);
      expect(text).toContain('Marketplace index unavailable');
      expect(text).not.toMatch(/index is empty|private test transport/);
    }
    expect(render(failed({ entries: [item] }))).toContain('Last known index');
    expect(render(failed({ entries: [] }))).toContain('Last known index was empty');
  });
});
