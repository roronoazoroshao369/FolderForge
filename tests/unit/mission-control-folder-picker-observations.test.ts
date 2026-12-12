import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { initialBrowseView } from '../../packages/mission-control/src/folder-picker-listing.js';
import type { BrowseResult } from '../../packages/mission-control/src/types.js';

type View = typeof initialBrowseView;
// Supply an already observed reducer snapshot. SSR does not run the API-loading effect.
const fixture = vi.hoisted(() => ({ view: null as View | null }));
vi.mock('../../packages/mission-control/src/folder-picker-listing', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../packages/mission-control/src/folder-picker-listing.js')>(),
  get initialBrowseView() { return fixture.view; },
}));

const installed = existsSync(fileURLToPath(new URL('../../packages/mission-control/node_modules/react/package.json', import.meta.url)));
const required = process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_JOB === 'compatibility' &&
  Boolean(process.env.GITHUB_REPOSITORY) && process.env.GITHUB_WORKFLOW_REF?.startsWith(`${process.env.GITHUB_REPOSITORY}/.github/workflows/ci.yml@`);
const uiRequire = createRequire(new URL('../../packages/mission-control/package.json', import.meta.url));
const initial: View = { browse: null, pending: null, error: null, requestedPath: undefined };
const empty: BrowseResult = { path: 'demo', parent: 'demo', home: 'demo', root: 'demo', canGoUp: false,
  directories: [], count: 0, total: 0, offset: 0, nextOffset: null, truncated: false };

describe.skipIf(!installed && !required)('Folder Picker listing presentation', () => {
  let render: (view: View) => string;
  beforeAll(async () => {
    if (!installed) throw new Error('Mission Control dependencies required for Folder Picker presentation tests.');
    const { createElement } = uiRequire('react');
    const { renderToStaticMarkup } = uiRequire('react-dom/server');
    const { FolderPicker } = await import('../../packages/mission-control/src/FolderPicker.js');
    render = (view) => {
      fixture.view = view;
      return renderToStaticMarkup(createElement(FolderPicker, { open: true, onClose: vi.fn(), onSelect: vi.fn() }));
    };
  });

  it('qualifies an observed empty listing rather than claiming the folder has no children', () => {
    const html = render({ ...initial, browse: empty });
    expect(html).toContain('No visible subfolders.');
    expect(html).not.toContain('Loading folders');
  });

  it.each([initial, { ...initial, pending: { path: 'other', offset: 0 } }])(
    'announces loading before a listing is available', (view) => {
      const html = render(view);
      expect(html).toMatch(/role="status"[^>]*>(?:(?!<\/div>)[\s\S])*?Loading folders…/);
      expect(html).not.toMatch(/No (visible )?subfolders/);
    },
  );

  it('keeps an unsuccessful replacement visible as an error rather than an empty or pending listing', () => {
    const html = render({ ...initial, error: 'Listing unavailable in fixture' });
    expect(html).toContain('Listing unavailable in fixture');
    expect(html).not.toMatch(/No (visible )?subfolders|Loading folders/);
  });

  it.each([null, { path: 'demo', offset: 1 }])('keeps known rows visible, including during append', (pending) => {
    const browse = { ...empty, directories: [{ name: 'tiles', path: 'demo/tiles' }], count: 1, total: 2, nextOffset: 1, truncated: true };
    const html = render({ ...initial, browse, pending });
    expect(html).toContain('tiles/');
    expect(html).not.toMatch(/No (visible )?subfolders|Loading folders/);
  });
});
