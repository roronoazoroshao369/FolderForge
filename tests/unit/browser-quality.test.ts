import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { PNG } from 'pngjs';
import {
  A11Y_AUDIT_FUNCTION,
  browserTools,
  extractJsonReport,
} from '../../src/tools/browser-tools.js';
import { ArtifactStore } from '../../src/artifacts/artifact-store.js';
import { artifactTools } from '../../src/tools/artifact-tools.js';
import { toCallToolResult } from '../../src/server/mcp-server.js';
import type { ToolContext } from '../../src/core/types.js';

function png(red: number): Buffer {
  const image = new PNG({ width: 1, height: 1 });
  image.data[0] = red;
  image.data[1] = 0;
  image.data[2] = 0;
  image.data[3] = 255;
  return PNG.sync.write(image);
}

// Baseline and progressive 2×2 grayscale JPEG fixtures. These verify JPEG
// result handling; they are not a captured browser screenshot.
const jpegFixtures: [string, string] = [
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAACAAIBAREA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oACAEBAAA/AGV//9k=',
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wgALCAACAAIBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAAv/aAAgBAQAAAAE//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABBQJ//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAGPwJ//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPyF//9oACAEBAAAAEP8A/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxB//9k=',
];

function context(
  root: string,
  callTool: (name: string, args: Record<string, unknown>) => Promise<unknown>,
  listTools: () => Promise<unknown[]> = async () => []
): ToolContext {
  return {
    projectRoot: root,
    config: {} as ToolContext['config'],
    container: {
      artifacts: new ArtifactStore(root),
      adapters: {
        isEnabled: (name: string) => name === 'playwright',
        ensure: async () => ({ callTool, listTools }),
      },
      policy: { getMode: () => 'dev' },
    },
  };
}

describe('browser artifact, visual, and accessibility quality tools', () => {
  let root: string;
  const tools = new Map(browserTools().map((tool) => [tool.name, tool]));

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'folderforge-browser-quality-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  // Playwright's current pinned target schema treats an unknown ref field
  // as absent for screenshots, silently capturing the viewport. Model that
  // behavior in the child fixture rather than assuming all image successes
  // represent the requested element.
  function targetCatalog(key: string) {
    return ['browser_click', 'browser_type', 'browser_take_screenshot'].map((name) => ({
      name,
      inputSchema: { type: 'object', properties: { element: { type: 'string' }, [key]: { type: 'string' } } },
    }));
  }

  it.each([
    ['browser_click', { element: 'submit button', ref: 'e17' }, { element: 'submit button', target: 'e17' }],
    ['browser_type', { element: 'name field', ref: 'f2e18', text: 'Alice', submit: false, slowly: true }, {
      element: 'name field', target: 'f2e18', text: 'Alice', submit: false, slowly: true,
    }],
  ] as const)('routes %s through the discovered target schema exactly once', async (name, args, expected) => {
    const callTool = vi.fn(async (_name: string, childArgs: Record<string, unknown>) => ({
      ...(childArgs.target ? {} : { isError: true }),
      content: [{ type: 'text', text: childArgs.target ? 'done' : 'Missing target' }],
    }));
    const ctx = context(root, callTool, async () => targetCatalog('target'));
    const result = await tools.get(name)!.handler(args, ctx);
    expect(result.ok).toBe(true);
    expect(callTool).toHaveBeenCalledTimes(1);
    expect(callTool).toHaveBeenCalledWith(name, expected);
  });

  it('preserves the ref wire key for an explicitly configured legacy child schema', async () => {
    const callTool = vi.fn(async () => ({ content: [{ type: 'text', text: 'done' }] }));
    const ctx = context(root, callTool, async () => targetCatalog('ref'));
    const args = { element: 'submit button', ref: 'e17' };
    expect(await tools.get('browser_click')!.handler(args, ctx)).toMatchObject({ ok: true });
    expect(callTool).toHaveBeenCalledTimes(1);
    expect(callTool).toHaveBeenCalledWith('browser_click', args);
  });

  it.each(['browser_screenshot', 'browser_visual_compare'])('captures true element pixels for %s instead of a viewport', async (name) => {
    const cropped = PNG.sync.write(new PNG({ width: 3, height: 2 }));
    const viewport = PNG.sync.write(new PNG({ width: 40, height: 30 }));
    const callTool = vi.fn(async (_name: string, args: Record<string, unknown>) => ({
      content: [{ type: 'image', mimeType: 'image/png', data: (args.target === 'e17' ? cropped : viewport).toString('base64') }],
    }));
    const ctx = context(root, callTool, async () => targetCatalog('target'));
    const baseline = ctx.container.artifacts.put(cropped, 'image/png');
    const args = { element: 'submit button', ref: 'e17', fullPage: false, ...(name === 'browser_visual_compare' ? { baselineId: baseline.id } : {}) };
    const result = await tools.get(name)!.handler(args, ctx);
    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({ artifact: { id: baseline.id, width: 3, height: 2 } });
    expect(result.content).toEqual([{ kind: 'image', mimeType: 'image/png', data: cropped.toString('base64') }]);
    if (name === 'browser_visual_compare') expect(result.data).toMatchObject({ comparison: { comparable: true, differentPixels: 0, pixels: 6 } });
    expect(callTool).toHaveBeenCalledTimes(1);
    expect(callTool).toHaveBeenCalledWith('browser_take_screenshot', { element: 'submit button', target: 'e17', fullPage: false, ...(name === 'browser_visual_compare' ? { type: 'png' } : {}) });
  });

  it.each([
    { element: 'submit button' },
    { ref: 'e17' },
    { element: 'submit button', ref: '' },
    { element: 'submit button', ref: '#different-element' },
    { element: 'submit button', ref: 'e17\n' },
    { element: 'submit button', ref: 'e17', fullPage: true },
    { element: 'submit button', ref: 'e17', target: 'e18' },
    { target: 'e18' },
  ])('rejects ambiguous or non-snapshot element screenshot args without child dispatch: %j', async (args) => {
    const callTool = vi.fn(async () => ({ content: [{ type: 'image', mimeType: 'image/png', data: png(10).toString('base64') }] }));
    const ctx = context(root, callTool, async () => targetCatalog('target'));
    const baseline = ctx.container.artifacts.put(png(255), 'image/png');
    for (const name of ['browser_screenshot', 'browser_visual_compare']) {
      const result = await tools.get(name)!.handler({ ...args, ...(name === 'browser_visual_compare' ? { baselineId: baseline.id } : {}) }, ctx);
      expect(result.ok).toBe(false);
      expect(result.content?.some((block) => block.kind === 'image') ?? false).toBe(false);
      expect(callTool).not.toHaveBeenCalled();
      expect(ctx.container.artifacts.stats().count).toBe(1);
    }
  });

  it.each(['browser_click', 'browser_type'])('does not allow child target injection to override an authorized %s ref', async (name) => {
    const callTool = vi.fn(async () => ({ content: [{ type: 'text', text: 'done' }] }));
    const ctx = context(root, callTool, async () => targetCatalog('target'));
    const result = await tools.get(name)!.handler({ element: 'submit button', ref: 'e17', target: 'e18', ...(name === 'browser_type' ? { text: 'Alice' } : {}) }, ctx);
    expect(result.ok).toBe(false);
    expect(callTool).not.toHaveBeenCalled();
  });

  it.each(['missing', 'ambiguous', 'non-string'])('rejects a %s child target schema before dispatch', async (kind) => {
    const callTool = vi.fn(async () => ({ content: [{ type: 'image', mimeType: 'image/png', data: png(10).toString('base64') }] }));
    const properties = kind === 'missing' ? {} : kind === 'ambiguous'
      ? { ref: { type: 'string' }, target: { type: 'string' } }
      : { target: { type: 'object' } };
    const ctx = context(root, callTool, async () => [{
      name: 'browser_take_screenshot', inputSchema: { type: 'object', properties },
    }]);
    const result = await tools.get('browser_screenshot')!.handler({ element: 'submit button', ref: 'e17' }, ctx);
    expect(result.ok).toBe(false);
    expect(callTool).not.toHaveBeenCalled();
    expect(ctx.container.artifacts.stats().count).toBe(0);
  });

  it('does not retry a mutation after the targeted child call reports an error', async () => {
    const callTool = vi.fn(async () => ({ isError: true, content: [{ type: 'text', text: 'Action outcome uncertain' }] }));
    const ctx = context(root, callTool, async () => targetCatalog('target'));
    const result = await tools.get('browser_click')!.handler({ element: 'submit button', ref: 'e17' }, ctx);
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('Action outcome uncertain') });
    expect(callTool).toHaveBeenCalledTimes(1);
    expect(callTool).toHaveBeenCalledWith('browser_click', { element: 'submit button', target: 'e17' });
  });

  it.each([{}, { type: 'png' }])('persists browser screenshots while preserving the MCP image block: %j', async (format) => {
    const bytes = png(10);
    const callTool = vi.fn(async () => ({
      content: [{ type: 'image', mimeType: 'image/png', data: bytes.toString('base64') }],
    }));
    const ctx = context(root, callTool);

    const args = { fullPage: true, ...format };
    const result = await tools.get('browser_screenshot')!.handler(args, ctx);
    expect(result.ok).toBe(true);
    expect(result.content).toEqual([
      { kind: 'image', mimeType: 'image/png', data: bytes.toString('base64') },
    ]);
    expect(result.data).toMatchObject({
      artifact: { id: expect.stringMatching(/^art_[a-f0-9]{64}$/), mimeType: 'image/png', width: 1, height: 1 },
    });
    expect(ctx.container.artifacts.stats()).toMatchObject({ count: 1, bytes: bytes.length });
    expect(callTool).toHaveBeenCalledWith('browser_take_screenshot', args);
  });

  it.each(jpegFixtures.map((data, index) => [index === 0 ? 'baseline' : 'progressive', data]))(
    'persists a complete %s JPEG image using the existing format option',
    async (_label, data) => {
      const callTool = vi.fn(async () => ({
        content: [{ type: 'image', mimeType: 'image/jpeg', data }],
      }));
      const ctx = context(root, callTool);
      const result = await tools.get('browser_screenshot')!.handler({ type: 'jpeg' }, ctx);
      expect(result.ok).toBe(true);
      expect(result.content).toEqual([{ kind: 'image', mimeType: 'image/jpeg', data }]);
      expect(result.data).toMatchObject({ artifact: { mimeType: 'image/jpeg' } });
      expect(callTool).toHaveBeenCalledWith('browser_take_screenshot', { type: 'jpeg' });
    }
  );

  it.each([
    ['browser_screenshot', 'png', 'image/jpeg', jpegFixtures[0]],
    ['browser_screenshot', 'jpeg', 'image/png', png(10).toString('base64')],
    ['browser_visual_compare', 'png', 'image/jpeg', jpegFixtures[0]],
  ] as const)('rejects a %s request for %s when the child returns %s', async (name, type, mimeType, data) => {
    const callTool = vi.fn(async () => ({ content: [{ type: 'image', mimeType, data }] }));
    const ctx = context(root, callTool);
    const args = name === 'browser_screenshot' ? { type } : {
      baselineId: ctx.container.artifacts.put(png(0), 'image/png').id,
    };
    const before = ctx.container.artifacts.stats();
    const result = await tools.get(name)!.handler(args, ctx);
    expect(callTool).toHaveBeenCalledTimes(1);
    expect(callTool).toHaveBeenCalledWith('browser_take_screenshot', { type });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('requested format') });
    expect(result.content?.some((block) => block.kind === 'image') ?? false).toBe(false);
    expect(result.data).not.toHaveProperty('artifact');
    expect(result.data).not.toHaveProperty('comparison');
    expect(ctx.container.artifacts.stats()).toEqual(before);
  });

  it('keeps a valid child JPEG when no screenshot format was specified', async () => {
    const data = jpegFixtures[0];
    const callTool = vi.fn(async () => ({ content: [{ type: 'image', mimeType: 'image/jpeg', data }] }));
    const ctx = context(root, callTool);
    const result = await tools.get('browser_screenshot')!.handler({}, ctx);
    expect(callTool).toHaveBeenCalledWith('browser_take_screenshot', {});
    expect(result).toMatchObject({ ok: true, data: { artifact: { mimeType: 'image/jpeg' } } });
    expect(result.content).toEqual([{ kind: 'image', mimeType: 'image/jpeg', data }]);
  });

  it('does not certify a JPEG screenshot whose deduplicated artifact is corrupt', async () => {
    const data = jpegFixtures[0]!;
    const ctx = context(root, async () => ({
      content: [{ type: 'image', mimeType: 'image/jpeg', data }],
    }));
    const screenshot = tools.get('browser_screenshot')!;
    const first = await screenshot.handler({ type: 'jpeg' }, ctx);
    expect(first.ok).toBe(true);
    const artifact = ctx.container.artifacts.list()[0]!;
    writeFileSync(join(ctx.container.artifacts.root, 'objects', artifact.sha256), 'tampered');
    expect(await screenshot.handler({ type: 'jpeg' }, ctx)).toMatchObject({
      ok: false, error: expect.stringContaining('integrity mismatch'),
    });
  });

  it('rejects path-only screenshot responses without claiming usable image evidence', async () => {
    const ctx = context(root, async () => ({
      content: [{ type: 'text', text: 'Saved screenshot to screenshot.png' }],
    }));

    const result = await tools.get('browser_screenshot')!.handler({}, ctx);
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining('image'),
      content: [{ kind: 'text', text: 'Saved screenshot to screenshot.png' }],
    });
    expect(ctx.container.artifacts.stats().count).toBe(0);
  });

  it.each([
    ['non-canonical base64', 'image/png', png(10).toString('base64') + '!!!'],
    ['invalid PNG bytes', 'image/png', Buffer.from('not a PNG').toString('base64')],
    ['invalid JPEG bytes', 'image/jpeg', Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64')],
    ['truncated JPEG', 'image/jpeg', Buffer.from(jpegFixtures[0], 'base64').subarray(0, -1).toString('base64')],
    ['unsupported media type', 'application/octet-stream', png(10).toString('base64')],
  ])('rejects %s as screenshot evidence', async (_label, mimeType, data) => {
    const ctx = context(root, async () => ({
      content: [{ type: 'image', mimeType, data }],
    }));

    const result = await tools.get('browser_screenshot')!.handler({}, ctx);
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('image') });
    expect(result.content?.some((block) => block.kind === 'image') ?? false).toBe(false);
    expect(ctx.container.artifacts.stats().count).toBe(0);
  });

  it('rejects unexpected multiple screenshot image blocks without promoting malformed content', async () => {
    const ctx = context(root, async () => ({
      content: [
        { type: 'text', text: 'Screenshot diagnostics' },
        { type: 'image', mimeType: 'image/png', data: png(10).toString('base64') },
        { type: 'image', mimeType: 'image/png', data: 'bogus' },
      ],
    }));

    const result = await tools.get('browser_screenshot')!.handler({}, ctx);
    expect(result).toMatchObject({
      ok: false,
      content: [{ kind: 'text', text: 'Screenshot diagnostics' }],
      data: { content: [{ type: 'text', text: 'Screenshot diagnostics' }] },
    });
    expect(ctx.container.artifacts.stats().count).toBe(0);
  });

  it('captures and compares a visual artifact with deterministic pixel metrics', async () => {
    const ctx = context(root, async () => ({
      content: [{ type: 'image', mimeType: 'image/png', data: png(255).toString('base64') }],
    }));
    const baseline = ctx.container.artifacts.put(png(0), 'image/png', { sourceTool: 'baseline' });

    const result = await tools.get('browser_visual_compare')!.handler(
      { baselineId: baseline.id, storeDiff: true },
      ctx
    );
    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({
      artifact: { mimeType: 'image/png' },
      comparison: {
        comparable: true,
        pixels: 1,
        differentPixels: 1,
        differencePercent: 100,
        diffArtifact: { mimeType: 'image/png' },
      },
    });
    // The generated red diff is byte-identical to this 1px red screenshot, so
    // content addressing deduplicates it instead of storing a third object.
    expect(ctx.container.artifacts.stats().count).toBe(2);
  });

  it('returns one rich comparison image and retrieves its exact bytes without duplicating base64 in text', async () => {
    // A valid, deterministic PNG fixture representative of a larger screenshot.
    const image = new PNG({ width: 256, height: 256 });
    image.data.fill(255);
    const bytes = PNG.sync.write(image, { deflateLevel: 0 });
    expect(bytes.length).toBeGreaterThan(100_000);
    const data = bytes.toString('base64');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const artifactId = `art_${sha256}`;
    const ctx = context(root, async () => ({
      content: [
        { type: 'text', text: 'Screenshot captured' },
        { type: 'image', mimeType: 'image/png', data },
      ],
    }));
    const baseline = ctx.container.artifacts.put(bytes, 'image/png');
    const result = await tools.get('browser_visual_compare')!.handler({ baselineId: baseline.id, storeDiff: false }, ctx);
    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({
      artifact: { id: artifactId, sha256, bytes: bytes.length, width: 256, height: 256 },
      comparison: { comparable: true, pixels: 65_536, differentPixels: 0 },
    });
    const wire = toCallToolResult(result);
    expect(wire.content.filter((block) => block.type === 'image')).toEqual([{ type: 'image', mimeType: 'image/png', data }]);
    const text = wire.content.flatMap((block) => block.type === 'text' ? [block.text] : []).join('\n');
    expect(text.includes(data.slice(0, 128))).toBe(false);
    expect(text).toContain(artifactId);
    expect(text).toContain('Screenshot captured');
    expect(text.length).toBeLessThan(100_000);

    const retrieved = await artifactTools().find((tool) => tool.name === 'artifact_get')!.handler({
      id: artifactId, includeContent: true,
    }, ctx);
    expect(retrieved).toMatchObject({
      ok: true, data: { artifact: { id: artifactId, sha256 } },
      content: [{ kind: 'image', mimeType: 'image/png', data }],
    });
  });

  it.each(['browser_screenshot', 'browser_visual_compare'])('does not return unverified image evidence or spoofed artifact metadata when %s capture fails', async (name) => {
    const data = png(10).toString('base64');
    const ctx = context(root, async () => ({
      isError: true,
      content: [{ type: 'text', text: 'Capture failed' }, { type: 'image', mimeType: 'image/png', data }],
      artifact: { id: 'art_' + 'a'.repeat(64), sha256: 'a'.repeat(64) },
      comparison: { comparable: true },
    }));
    const result = await tools.get(name)!.handler({ baselineId: 'art_' + 'a'.repeat(64) }, ctx);
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('Capture failed') });
    expect(result.content?.filter((block) => block.kind === 'image')).toEqual([]);
    expect(result.data).not.toHaveProperty('artifact');
    expect(result.data).not.toHaveProperty('comparison');
    expect(JSON.stringify(toCallToolResult(result)).includes(data)).toBe(false);
    expect(ctx.container.artifacts.stats().count).toBe(0);
  });

  // Execute the actual fixed producer, rather than handing a pre-built
  // accessibility report to the parser. Only a small DOM surface is needed.
  it.each(['SELECT', 'TEXTAREA'])('does not mistake %s content for an accessible name', async (tagName) => {
    class Element {
      readonly child: { textContent: string };
      constructor(readonly id: string, readonly textContent: string, readonly attrs: Record<string, string> = {}) {
        this.child = { textContent };
      }
      tagName = tagName;
      labels: { textContent: string; nodes: { textContent: string }[]; contains: (node: Element) => boolean }[] = [];
      getAttribute(key: string) { return this.attrs[key] ?? null; }
      getBoundingClientRect() { return { width: 80, height: 30 }; }
      contains(node: unknown) { return node === this || node === this.child; }
    }
    const value = new Element('value', 'North');
    const empty = new Element('empty', '');
    const wrapped = new Element('wrapped', 'North');
    const named = new Element('named', 'North', { 'aria-label': 'Region' });
    const titled = new Element('titled', '', { title: 'Region' });
    const controls = [value, empty, wrapped, named, titled];
    const label = { textContent: 'Region', nodes: [{ textContent: 'Region' }], contains: () => false };
    empty.labels = [label];
    wrapped.labels = [{ textContent: 'North', nodes: [wrapped.child], contains: () => true }];
    const document = {
      title: 'Form', documentElement: { lang: 'en' },
      getElementById: (id: string) => id === 'region' ? label : null,
      querySelectorAll: (selector: string) => selector === '*' || selector.includes(tagName.toLowerCase()) ? controls : [],
      createTreeWalker: (root: typeof label) => {
        const nodes = [...root.nodes];
        return { nextNode: () => nodes.shift() ?? null };
      },
    };
    const ctx = context(root, async (_name, args) => {
      expect(args.function).toBe(A11Y_AUDIT_FUNCTION);
      const text = runInNewContext(`(${A11Y_AUDIT_FUNCTION})()`, {
        document, location: { href: 'about:blank' }, Element,
        HTMLInputElement: class {}, NodeFilter: { SHOW_TEXT: 4 }, CSS: { escape: (id: string) => id },
        getComputedStyle: () => ({ opacity: '1', display: 'block', visibility: 'visible' }),
      }, { timeout: 1000 });
      return { content: [{ type: 'text', text: JSON.stringify(text) }] };
    });

    const verify = () => tools.get('browser_accessibility_audit')!.handler({}, ctx);
    expect(await verify()).toMatchObject({ ok: true, data: {
      summary: { violations: 2, byImpact: { critical: 2 } },
      violations: [{ rule: 'form-label', selector: '#value' }, { rule: 'form-label', selector: '#wrapped' }],
    } });
    value.attrs['aria-labelledby'] = 'region';
    wrapped.labels = [{ textContent: 'North Region', nodes: [wrapped.child, ...label.nodes], contains: () => true }];
    expect(await verify()).toMatchObject({ ok: true, data: { summary: { violations: 0 }, violations: [] } });
  });

  it.each([
    ['button', 'value'], ['submit', 'value'], ['reset', 'value'], ['image', 'alt'],
  ])('checks only the native caption for input type=%s, not ordinary form values', async (type, caption) => {
    class HTMLInputElement {
      tagName = 'INPUT';
      textContent = '';
      constructor(readonly id: string, readonly type: string, readonly attrs: Record<string, string>) {}
      getAttribute(key: string) { return this.attrs[key] ?? null; }
      getBoundingClientRect() { return { width: 80, height: 30 }; }
    }
    // An image's submitted value is not its alternative text. Likewise alt
    // is not the caption of a non-image button.
    const subject = new HTMLInputElement('action', type, type === 'image' ? { value: 'save-id' } : { alt: 'Save' });
    const fields = ['text', 'password', 'checkbox', 'radio'].map((field) =>
      new HTMLInputElement(field, field, { value: 'not-a-caption', alt: 'not-an-image' }));
    const controls = [
      subject, ...fields, new HTMLInputElement('aria', type, { 'aria-label': 'Save' }),
      new HTMLInputElement('title', type, { title: 'Save' }),
    ];
    const document = {
      title: 'Form', documentElement: { lang: 'en' },
      querySelectorAll: (selector: string) => selector === '*' || selector.startsWith('input:') ? controls : [],
    };
    const ctx = context(root, async (_name, args) => {
      expect(args.function).toBe(A11Y_AUDIT_FUNCTION);
      const text = runInNewContext(`(${A11Y_AUDIT_FUNCTION})()`, {
        document, location: { href: 'about:blank' }, Element: HTMLInputElement, HTMLInputElement,
        CSS: { escape: (id: string) => id },
        getComputedStyle: () => ({ opacity: '1', display: 'block', visibility: 'visible' }),
      }, { timeout: 1000 });
      return { content: [{ type: 'text', text: JSON.stringify(text) }] };
    });
    const verify = async (expected: HTMLInputElement[]) => {
      const report = await tools.get('browser_accessibility_audit')!.handler({}, ctx);
      expect(report).toMatchObject({ ok: true, data: {
        summary: { violations: expected.length, byImpact: { critical: expected.length } },
        violations: expected.map(({ id }) => ({ rule: 'form-label', selector: '#' + id })),
      } });
      expect(JSON.stringify(report)).not.toContain('not-a-caption');
    };
    if (type === 'image') {
      await verify([subject, ...fields]);
      subject.attrs.alt = '';
      await verify([subject, ...fields]);
    }
    subject.attrs[caption] = '  ';
    await verify([subject, ...fields]);
    subject.attrs[caption] = 'Save changes';
    await verify(fields);
  });

  describe('fixed contrast audit on a solid sRGB surface', () => {
    // Run the actual producer and handler with a single synthetic text node.
    // No rendered pixels, native browser, or external client are involved.
    const verify = (style: Record<string, string>, ancestorOpacity = '1') => {
      class Element {
        id = 'caption';
        parentElement = { opacity: ancestorOpacity };
        childNodes = [{ nodeType: 3, textContent: 'Caption' }];
        getBoundingClientRect() { return { width: 100, height: 24 }; }
      }
      const caption = new Element();
      const document = {
        title: 'Contrast', documentElement: { lang: 'en' },
        querySelectorAll: (selector: string) => selector === '*' || selector === 'body *' ? [caption] : [],
      };
      const ctx = context(root, async (_name, args) => {
        expect(args.function).toBe(A11Y_AUDIT_FUNCTION);
        const result = runInNewContext(`(${A11Y_AUDIT_FUNCTION})()`, {
          document, location: { href: 'about:blank' }, Element,
          Node: { TEXT_NODE: 3 }, CSS: { escape: (id: string) => id },
          getComputedStyle: (node: unknown) => node === caption.parentElement ? caption.parentElement : ({
            display: 'block', visibility: 'visible', opacity: '1', fontSize: '16px', fontWeight: '400',
            backgroundColor: 'rgb(255, 255, 255)', backgroundImage: 'none', ...style,
          }),
        }, { timeout: 1000 });
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      });
      return tools.get('browser_accessibility_audit')!.handler({}, ctx);
    };

    it('reports translucent black on white and clears the finding after a sufficient opacity repair', async () => {
      const color = 'rgba(0, 0, 0, 0.25)';
      expect(await verify({ color, webkitTextFillColor: color, backgroundClip: 'border-box' })).toMatchObject({ ok: true, data: {
        scanned: { contrastTextNodes: 1 }, summary: { violations: 1, byImpact: { serious: 1 } },
        violations: [{ rule: 'color-contrast', selector: '#caption', actual: {
          ratio: 1.83, required: 4.5, foreground: color, background: 'rgb(255, 255, 255)',
        } }],
      } });
      expect(await verify({ color: 'rgba(0, 0, 0, 0.75)' })).toMatchObject({ ok: true, data: {
        scanned: { contrastTextNodes: 1 }, summary: { violations: 0 }, violations: [],
      } });
    });

    it('uses all three surface channels before linearizing and avoids opacity stacks', async () => {
      const style = { color: 'rgba(240, 180, 120, 0.35)', backgroundColor: 'rgb(20, 30, 40)' };
      // The composited text is sRGB(97, 82.5, 68), not a mix of linear luminances.
      expect(await verify(style)).toMatchObject({ ok: true, data: {
        violations: [{ rule: 'color-contrast', actual: { ratio: 2.26, required: 4.5 } }],
      } });
      expect(await verify(style, '0.5')).toMatchObject({ ok: true, data: { violations: [] } });
    });

    it.each([
      ['16px', 'rgba(0, 0, 0, 0.53)', 1], ['16px', 'rgba(0, 0, 0, 0.54)', 0],
      ['24px', 'rgba(0, 0, 0, 0.41)', 1], ['24px', 'rgba(0, 0, 0, 0.42)', 0],
      ['16px', 'rgb(120, 120, 120)', 1], ['16px', 'rgb(118, 118, 118)', 0],
    ] as const)('retains the AA threshold for %s and %s', async (fontSize, color, violations) => {
      expect(await verify({ color, fontSize })).toMatchObject({ ok: true, data: { summary: { violations } } });
    });

    it.each([
      { backgroundImage: 'linear-gradient(black, white)' },
      { backgroundColor: 'rgb(0, 0, 0)', backgroundClip: 'text', color: 'rgba(0, 0, 0, 0)' },
      { webkitBackgroundClip: 'text', color: 'rgba(0, 0, 0, 0)' },
      { webkitTextFillColor: 'rgb(0, 0, 0)', color: 'rgba(0, 0, 0, 0)' },
      { backgroundColor: 'rgba(255, 255, 255, 0.5)' },
      { opacity: '0.5' },
    ])('does not extend the translucent check to an unresolved surface: %j', async (style) => {
      expect(await verify({ color: 'rgba(0, 0, 0, 0.25)', ...style })).toMatchObject({
        ok: true, data: { violations: [] },
      });
    });
  });

  it('runs only the fixed accessibility audit and returns parsed structured evidence', async () => {
    const report = {
      url: 'http://localhost:3000',
      title: 'Fixture',
      scanned: { elements: 5, contrastTextNodes: 1 },
      summary: { violations: 1, byImpact: { critical: 1 } },
      violations: [{ rule: 'image-alt', impact: 'critical', selector: '#hero' }],
    };
    const callTool = vi.fn(async () => ({
      content: [{ type: 'text', text: JSON.stringify(report) }],
    }));
    const ctx = context(root, callTool);

    const result = await tools.get('browser_accessibility_audit')!.handler({}, ctx);
    expect(result).toEqual({ ok: true, data: report });
    expect(callTool).toHaveBeenCalledOnce();
    expect(callTool).toHaveBeenCalledWith('browser_evaluate', { function: A11Y_AUDIT_FUNCTION });
    expect(A11Y_AUDIT_FUNCTION).toContain('color-contrast');
    expect(A11Y_AUDIT_FUNCTION.length).toBeLessThan(20_000);
  });

  it('extracts JSON from direct, quoted, and decorated child text', () => {
    expect(extractJsonReport({ content: [{ text: '{"ok":true}' }] })).toEqual({ ok: true });
    expect(extractJsonReport({ text: JSON.stringify('{"nested":1}') })).toEqual({ nested: 1 });
    expect(extractJsonReport({ text: 'Result follows:\n{"value":2}\nDone' })).toEqual({ value: 2 });
    expect(extractJsonReport({ text: 'no json' })).toBeNull();
  });
});
