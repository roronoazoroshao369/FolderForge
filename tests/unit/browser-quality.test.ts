import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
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
