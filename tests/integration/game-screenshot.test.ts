import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { describe, expect, it, vi } from 'vitest';
import { withBridge } from './game-screenshot-sdk-fixture.js';

const image = new PNG({ width: 2, height: 3 });
image.data.fill(127);
const png = PNG.sync.write(image);
const pngBase64 = png.toString('base64');

describe('game screenshot MCP evidence (Golden B wire fixture)', () => {
  it('delivers one validated PNG image, parent artifact metadata and exact retrieved bytes under read-only authority', async () => {
    const sha256 = createHash('sha256').update(png).digest('hex');
    const artifactId = `art_${sha256}`;
    const spoofedId = `art_${'a'.repeat(64)}`;
    const f = await withBridge((request) => request.op === 'capture_screenshot'
      ? {
        ok: true,
        data: {
          pngBase64,
          width: 9, height: 9,
          path: 'user://unverified.png',
          artifact: { id: spoofedId, sha256: 'a'.repeat(64) },
        },
      }
      : { ok: true, data: { path: 'user://legacy.png' } });
    const result = await f.call('game_screenshot');
    expect(result.isError).not.toBe(true);
    expect(result.content).toEqual([
      expect.objectContaining({ type: 'text' }),
      { type: 'image', mimeType: 'image/png', data: pngBase64 },
    ]);
    const text = JSON.stringify(result.content.filter(block => block.type === 'text'));
    expect(text).toContain(artifactId);
    expect(text).not.toContain(pngBase64);
    expect(JSON.stringify(result.structuredContent ?? {})).not.toContain(pngBase64);
    expect(text).not.toContain(spoofedId);
    expect(text).not.toContain('user://unverified.png');
    const evidenceText = result.content[0];
    if (evidenceText?.type !== 'text') throw new Error('Expected text evidence');
    expect(JSON.parse(evidenceText.text)).toMatchObject({
      data: { artifact: { id: artifactId, sha256, width: 2, height: 3, bytes: png.length, mimeType: 'image/png' } },
    });
    expect(f.container.artifacts.metadata(artifactId)).toMatchObject({
      id: artifactId, sha256, mimeType: 'image/png', bytes: png.length, width: 2, height: 3,
    });
    const retrieved = await f.call('artifact_get', { id: artifactId, includeContent: true });
    expect(retrieved.isError).not.toBe(true);
    expect(retrieved.content).toContainEqual({ type: 'image', mimeType: 'image/png', data: pngBase64 });
    expect(f.requests).toEqual([{ id: expect.any(Number), op: 'capture_screenshot', params: {} }]);
  });

  it('refuses a legacy bridge without replaying its writing screenshot operation', async () => {
    const f = await withBridge((request) => request.op === 'screenshot'
      ? { ok: true, data: { path: 'user://folderforge_screenshot.png', width: 2, height: 3 } }
      : { ok: false, error: 'unknown op: capture_screenshot' });
    const result = await f.call('game_screenshot');
    expect(result.isError).toBe(true);
    expect(f.requests).toEqual([{ id: expect.any(Number), op: 'capture_screenshot', params: {} }]);
    expect(f.container.artifacts.stats().count).toBe(0);
  });

  it('rejects an explicit in-workspace path before any bridge request without granting a read-only file write', async () => {
    const f = await withBridge((request, root) => {
      // A legacy implementation would write to the requested path. Restrict
      // this simulation to this fixture's own pre-created sentinel.
      const output = join(root, 'sentinel.png');
      if (request.op === 'screenshot' && request.params.path === output) writeFileSync(output, 'unexpected write');
      return { ok: true, data: { path: output, width: 2, height: 3 } };
    }, ['group:game', 'group:artifact', 'group:file']);
    // Existing explicit-path behavior is intentionally rejected as a security
    // correction: the public LOW/read-only operation must not write that path.
    const path = join(f.root, 'sentinel.png');
    const blocked = join(f.root, 'blocked.txt');
    writeFileSync(path, 'unchanged');
    const negativeControl = await f.call('file_write', { path: blocked, content: 'forbidden' });
    expect(negativeControl.isError).toBe(true);
    expect(existsSync(blocked)).toBe(false);
    expect(f.registry.classifyCall('game_screenshot', { path })).toMatchObject({ risk: 'LOW', mutates: false });
    const result = await f.call('game_screenshot', { path });
    expect(f.requests).toEqual([]);
    expect(readFileSync(path, 'utf8')).toBe('unchanged');
    expect(result.isError).toBe(true);
    expect(f.container.artifacts.stats().count).toBe(0);
  });

  const malformed: Array<[string, unknown]> = [
    ['path-only success', { path: 'user://legacy.png', width: 2, height: 3 }],
    ['missing frame', null],
    ['non-string frame', { pngBase64: 123 }],
    ['noncanonical base64', { pngBase64: pngBase64 + '!' }],
    ['non-PNG bytes', { pngBase64: Buffer.from('not a PNG').toString('base64') }],
    ['PNG with invalid trailing bytes', { pngBase64: Buffer.concat([png, Buffer.from([0])]).toString('base64') }],
  ];
  it.each(malformed)('does not certify or persist %s', async (_name, frame) => {
    const f = await withBridge(() => ({ ok: true, data: frame }));
    const result = await f.call('game_screenshot');
    expect(result.isError).toBe(true);
    expect(result.content.filter(block => block.type === 'image')).toEqual([]);
    expect(f.container.artifacts.stats().count).toBe(0);
  });

  it('fails closed when no decode memory is available', async () => {
    const f = await withBridge(() => ({ ok: true, data: { pngBase64 } }));
    const memory = vi.spyOn(process, 'availableMemory').mockReturnValue(0);
    try {
      const result = await f.call('game_screenshot');
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toMatch(/available decode memory/);
      expect(result.content.filter(block => block.type === 'image')).toEqual([]);
      expect(f.container.artifacts.stats().count).toBe(0);
    } finally {
      memory.mockRestore();
    }
  });

  it('does not promote an image from an explicit capture failure', async () => {
    const f = await withBridge(() => ({ ok: false, error: 'viewport unavailable', data: { pngBase64 } }));
    const result = await f.call('game_screenshot');
    expect(result.isError).toBe(true);
    expect(result.content.filter(block => block.type === 'image')).toEqual([]);
    expect(JSON.stringify(result)).not.toContain(pngBase64);
    expect(f.container.artifacts.stats().count).toBe(0);
  });
});
