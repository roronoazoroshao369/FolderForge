import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { expect, it } from 'vitest';
import { packageLocalPlaywrightDef, resolvePlaywrightMcpRuntime } from '../../src/adapters/child-mcp/resolve.js';
import { defaultConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import { buildRegistry } from '../../src/tools/index.js';
import { isolatedFixture } from './fixtures.js';

const SOURCE = 'drawing.svg';
const SIZE = 32;
const BLUE = '#0044cc';
const ORANGE = '#ff8800';
const badge = (fill: string) => `<rect id="badge" x="8" y="8" width="16" height="16" fill="${fill}"/>`;
const drawing = (fill: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><rect width="32" height="32" fill="#ffffff"/>${badge(fill)}</svg>`;

function fixture(root: string, browser?: { origin: string; executable: string }) {
  const config = defaultConfig(root);
  config.policy.defaultMode = 'dev';
  if (browser) {
    const adapter = packageLocalPlaywrightDef(true);
    config.adapters.playwright = { ...adapter, cwd: root, args: [...adapter.args,
      '--headless', '--executable-path', browser.executable, '--allowed-origins', browser.origin] };
  }
  const container = new Container(config);
  const registry = buildRegistry(container);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await registry.call(name, args);
    expect(result.ok, `${name}: ${result.error ?? 'failed'}`).toBe(true);
    return result;
  };
  const reopen = async (fill: string) => {
    const result = await call('file_read', { path: SOURCE });
    expect(result.data).toMatchObject({ content: drawing(fill) });
  };
  const seed = async () => {
    await call('file_write', { path: SOURCE, content: drawing(BLUE) });
    await reopen(BLUE);
  };
  const revise = async () => {
    await call('file_edit_block', { path: SOURCE, oldText: badge(BLUE), newText: badge(ORANGE) });
    await reopen(ORANGE);
  };
  return { call, container, seed, revise };
}

it('reopens the editable SVG before and after revising its named shape', async () => {
  const { seed, revise } = fixture(isolatedFixture());
  await seed();
  await revise();
});

it.each([0, 395, 396, 410])('shows the named SVG revision after %i unchanged layers', async (layers) => {
  const { call } = fixture(isolatedFixture());
  const groups = (part: string) => Array.from({ length: layers }, (_, i) => `<g id="${part}-${i}"/>`);
  const head = ['<svg xmlns="http://www.w3.org/2000/svg">', ...groups('under')];
  const tail = [...groups('over'), '</svg>'];
  const source = (fill: string) => [...head, badge(fill), ...tail].join('\n');
  await call('file_write', { path: SOURCE, content: source(BLUE) });
  const revised = await call('file_edit_block', { path: SOURCE, oldText: badge(BLUE), newText: badge(ORANGE) });
  expect((await call('file_read', { path: SOURCE })).data).toMatchObject({ content: source(ORANGE) });

  const headers = [`--- ${SOURCE} (before)`, `+++ ${SOURCE} (after)`];
  const body = [...head.map((line) => `  ${line}`), `- ${badge(BLUE)}`, `+ ${badge(ORANGE)}`,
    ...tail.map((line) => `  ${line}`)];
  if (!layers) {
    expect(revised.diff).toBe([...headers, ...body].join('\n'));
  } else if (layers === 395 || layers === 396) {
    // The pair just fits at 395 layers; at 396 the removal would fill the last slot.
    const preview = revised.diff!.split('\n');
    expect(preview.slice(0, 2)).toEqual(headers);
    if (layers === 395) expect(preview[2]).toBe('  ' + head[0]);
    else expect(preview[2]).toMatch(/^\.\.\. \(\d+ earlier lines omitted\)$/);
    const removed = preview.indexOf('- ' + badge(BLUE));
    expect(removed).toBeGreaterThanOrEqual(2);
    expect(preview[removed + 1], 'the revision must not look like a deletion').toBe('+ ' + badge(ORANGE));
    expect(preview.at(-1)).toMatch(/^\.\.\. \(\d+ more lines\)$/);
    expect(preview.length).toBeLessThanOrEqual(401); // 400 preview entries plus the omitted-tail marker.
  } else {
    // The 400-line preview retains both headers and the edit; the final count is additional.
    expect(revised.diff?.split('\n')).toEqual([...headers, '... (408 earlier lines omitted)',
      ...body.slice(408, -19), '... (19 more lines)']);
  }
});

it.each([393, 394, 395, 396, 397])('keeps both SVG shapes in a replacement after %i unchanged layers', async (layers) => {
  const { call } = fixture(isolatedFixture());
  const shapes = (fill: string) => [badge(fill), `<circle id="dot" cx="4" cy="4" r="2" fill="${fill}"/>`];
  const head = ['<svg xmlns="http://www.w3.org/2000/svg">', ...Array.from({ length: layers }, (_, i) => `<g id="under-${i}"/>`)];
  const source = (fill: string) => [...head, ...shapes(fill), '</svg>'].join('\n');
  await call('file_write', { path: SOURCE, content: source(BLUE) });
  const revised = await call('file_edit_block', {
    path: SOURCE, oldText: shapes(BLUE).join('\n'), newText: shapes(ORANGE).join('\n'),
  });
  expect((await call('file_read', { path: SOURCE })).data).toMatchObject({ content: source(ORANGE) });
  const preview = revised.diff!.split('\n');
  const edits = [...shapes(BLUE).map(s => '- ' + s), ...shapes(ORANGE).map(s => '+ ' + s)];
  expect(preview.filter(line => /^[-+] /.test(line))).toEqual(edits);
  expect(preview.length).toBeLessThanOrEqual(401);
  if (layers === 393) { // All four edit lines fit; only the closing tag is clipped.
    expect(preview[2]).toBe('  ' + head[0]);
    expect(preview.at(-1)).toBe('... (1 more lines)');
  } else {
    expect(preview[2]).toBe(`... (${head.length - 3} earlier lines omitted)`);
    expect(preview.at(-1)).toBe('  </svg>');
  }
});

it('marks omitted lines on both sides of an oversized SVG replacement without hiding the new color', async () => {
  const { call } = fixture(isolatedFixture());
  const shapes = (fill: string) => Array.from({ length: 420 }, (_, i) =>
    `<rect id="layer-${i}" x="${i}" width="1" height="1" fill="${fill}"/>`).join('\n');
  const source = (fill: string) => `<svg xmlns="http://www.w3.org/2000/svg">\n${shapes(fill)}\n</svg>`;
  await call('file_write', { path: SOURCE, content: source(BLUE) });
  const revised = await call('file_edit_block', { path: SOURCE, oldText: shapes(BLUE), newText: shapes(ORANGE) });
  const preview = revised.diff!.split('\n');
  expect(preview[2]).toMatch(/^\.\.\. \(\d+ earlier lines omitted\)$/);
  expect(preview.at(-1)).toMatch(/^\.\.\. \(\d+ more lines\)$/);
  const lastOld = preview.indexOf('- ' + shapes(BLUE).split('\n').at(-1));
  expect(lastOld).toBeGreaterThan(2);
  expect(preview[lastOld + 1]).toBe('+ ' + shapes(ORANGE).split('\n')[0]);
  expect(preview.length).toBeLessThanOrEqual(401);
});

it.skipIf(process.env.FF_NATIVE_BROWSER_GOLDEN !== '1')('renders and retrieves both PNG revisions of the persisted SVG', async () => {
  const runtime = resolvePlaywrightMcpRuntime();
  expect(existsSync(runtime.chromiumExecutablePath), 'Exact child Chromium is required').toBe(true);
  const root = isolatedFixture();
  const app = createServer((req, res) => {
    if (req.url !== '/before' && req.url !== '/after') {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(`<!doctype html><html><style>body{margin:0}svg{display:block}</style><body>${readFileSync(join(root, SOURCE), 'utf8')}</body></html>`);
  });
  await new Promise<void>((resolve, reject) => {
    app.once('error', reject);
    app.listen(0, '127.0.0.1', resolve);
  });
  let container: Container | undefined;
  try {
    const address = app.address();
    if (!address || typeof address === 'string') throw new Error('Expected local TCP listener');
    const origin = `http://127.0.0.1:${address.port}`;
    const ctx = fixture(root, { origin, executable: runtime.chromiumExecutablePath });
    container = ctx.container;
    await ctx.seed();
    const capture = async (revision: 'before' | 'after', fill: string) => {
      await ctx.call('browser_open', { url: `${origin}/${revision}` });
      await ctx.call('browser_set_viewport', { width: SIZE, height: SIZE });
      const result = await ctx.call('browser_screenshot', { type: 'png' });
      const image = result.content?.find(block => block.kind === 'image');
      if (!image || image.kind !== 'image') throw new Error('Expected screenshot PNG');
      const bytes = Buffer.from(image.data, 'base64');
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const artifact = { id: `art_${sha256}`, sha256, mimeType: 'image/png', width: SIZE, height: SIZE };
      expect(result.data).toMatchObject({ artifact });
      const retrieved = await ctx.call('artifact_get', { id: artifact.id, includeContent: true });
      expect(retrieved.data).toMatchObject({ artifact });
      expect(retrieved.content).toEqual([image]);
      const png = PNG.sync.read(bytes);
      expect([png.width, png.height]).toEqual([SIZE, SIZE]);
      const expected = Buffer.alloc(SIZE * SIZE * 4, 255);
      const color = Buffer.from(fill.slice(1), 'hex');
      for (let y = 8; y < 24; y++) {
        for (let x = 8; x < 24; x++) color.copy(expected, (y * SIZE + x) * 4);
      }
      expect(png.data.equals(expected), `${revision}: badge and background RGBA`).toBe(true);
      return sha256;
    };
    const first = await capture('before', BLUE);
    await ctx.revise();
    expect(await capture('after', ORANGE)).not.toBe(first);
  } finally {
    try {
      await container?.adapters.stopAllAndWait(5_000);
    } finally {
      await new Promise<void>((resolve, reject) => {
        app.close(error => error ? reject(error) : resolve());
        app.closeAllConnections();
      });
    }
  }
}, 120_000);
