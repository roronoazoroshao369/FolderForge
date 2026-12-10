import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PNG } from 'pngjs';
import { ArtifactStore, type ArtifactComparison } from '../../src/artifacts/artifact-store.js';
import type { ToolContext } from '../../src/core/types.js';
import { artifactTools } from '../../src/tools/artifact-tools.js';

function png(width: number, height: number, pixels: Array<[number, number, number, number]>): Buffer {
  const image = new PNG({ width, height });
  for (let index = 0; index < pixels.length; index += 1) {
    const offset = index * 4;
    const pixel = pixels[index]!;
    image.data[offset] = pixel[0];
    image.data[offset + 1] = pixel[1];
    image.data[offset + 2] = pixel[2];
    image.data[offset + 3] = pixel[3];
  }
  return PNG.sync.write(image);
}

describe('ArtifactStore', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'folderforge-artifacts-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('stores content by SHA-256, deduplicates bytes, and verifies reads', () => {
    const store = new ArtifactStore(root);
    const first = store.put(Buffer.from('hello artifact'), 'text/plain', {
      sourceTool: 'test',
      label: 'hello',
    });
    const second = store.put(Buffer.from('hello artifact'), 'text/plain', {
      sourceTool: 'other',
    });

    expect(first.id).toMatch(/^art_[a-f0-9]{64}$/);
    expect(second).toEqual(first);
    expect(store.list()).toEqual([first]);
    expect(store.read(first.id)).toEqual({ metadata: first, data: Buffer.from('hello artifact') });
    expect(store.stats()).toMatchObject({ count: 1, bytes: 14 });
    expect(readFileSync(join(store.root, '.gitignore'), 'utf8')).toContain('!.gitignore');
  });

  it('looks up artifact_get metadata without reading bytes unless content is requested', async () => {
    const store = new ArtifactStore(root);
    const text = 'Palette notes: use cobalt for the sky.';
    const artifact = store.put(Buffer.from(text), 'text/plain');
    const metadata = vi.spyOn(store, 'metadata');
    const read = vi.spyOn(store, 'read');
    const get = artifactTools().find(entry => entry.name === 'artifact_get')!;
    const ctx = { projectRoot: root, config: {} as ToolContext['config'], container: { artifacts: store } };

    for (const args of [{ id: artifact.id }, { id: artifact.id, includeContent: false }]) {
      metadata.mockClear();
      expect(await get.handler(args, ctx)).toEqual({ ok: true, data: { artifact } });
      expect(metadata).toHaveBeenCalledExactlyOnceWith(artifact.id);
      expect(read).not.toHaveBeenCalled();
    }

    const result = await get.handler({ id: artifact.id, includeContent: true }, ctx);
    expect(read).toHaveBeenCalledExactlyOnceWith(artifact.id);
    expect(result).toEqual({ ok: true, data: { artifact, inline: true }, content: [{ kind: 'text', text }] });
  });

  it.each([
    { title: 'emoji at the limit', label: 'a'.repeat(255) + '🎨', expected: 'a'.repeat(255) + '🎨' },
    { title: 'long emoji label', label: '🖼'.repeat(256) + ' draft', expected: '🖼'.repeat(256) },
    { title: 'long ASCII label', label: 'b'.repeat(257), expected: 'b'.repeat(256) },
  ])('preserves complete characters in artifact labels: $title', ({ label, expected }) => {
    const data = Buffer.from('Concept art revision');
    const stored = new ArtifactStore(root).put(data, 'text/plain', { label });
    expect(stored.label).toBe(expected);

    const reopened = new ArtifactStore(root);
    expect(reopened.read(stored.id)).toEqual({ metadata: stored, data });
    expect(reopened.list()).toEqual([stored]);
  });

  it('fails closed when stored bytes are modified after metadata creation', () => {
    const store = new ArtifactStore(root);
    const artifact = store.put(Buffer.from('trusted'), 'text/plain');
    writeFileSync(join(store.root, 'objects', artifact.sha256), 'tampered');
    expect(() => store.read(artifact.id)).toThrow(/integrity mismatch/i);
  });

  it('retains the per-object bound where data is loaded in memory', () => {
    const objectBound = new ArtifactStore(root, { maxArtifactBytes: 3 });
    expect(() => objectBound.put(Buffer.from('four'), 'text/plain')).toThrow(/1-3 bytes/);
  });

  it('validates screenshot PNGs before storing any bytes or reusing a legacy artifact', () => {
    const store = new ArtifactStore(root);
    const malformed = Buffer.from('not a PNG');
    expect(() => store.put(malformed, 'image/png', { requireValidPng: true })).toThrow(/PNG/i);
    expect(store.stats().count).toBe(0);

    // The generic artifact contract still permits arbitrary bytes, even if a
    // caller labels them as PNG. A prior generic write cannot certify a screenshot.
    const legacy = store.put(malformed, 'image/png');
    expect(() => store.put(malformed, 'image/png', { requireValidPng: true })).toThrow(/PNG/i);
    expect(store.read(legacy.id).data).toEqual(malformed);
    expect(store.stats().count).toBe(1);
  });

  it.each([0, 1])('rejects screenshot PNG at %i bytes available decode memory', (available) => {
    const store = new ArtifactStore(root);
    const valid = png(2, 2, [[0, 0, 0, 255]]);
    const memory = vi.spyOn(process, 'availableMemory').mockReturnValue(available);
    try {
      expect(() => store.put(valid, 'image/png', { requireValidPng: true })).toThrow(/memory/i);
      expect(store.stats().count).toBe(0);
    } finally {
      memory.mockRestore();
    }
  });

  it('checks the compressed payload bound before screenshot decoding', () => {
    const bytes = png(2, 2, [[0, 0, 0, 255]]);
    const store = new ArtifactStore(root, { maxArtifactBytes: bytes.length - 1 });
    const memory = vi.spyOn(process, 'availableMemory');
    try {
      expect(() => store.put(bytes, 'image/png', { requireValidPng: true })).toThrow(/bytes/i);
      expect(memory).not.toHaveBeenCalled();
      expect(store.stats().count).toBe(0);
    } finally {
      memory.mockRestore();
    }
  });

  it('preflights oversized PNG dimensions before allocating decode buffers', () => {
    const bytes = png(2, 2, [[0, 0, 0, 255]]);
    bytes.writeUInt32BE(0xffffffff, 16);
    bytes.writeUInt32BE(0xffffffff, 20);
    const store = new ArtifactStore(root);
    expect(() => store.put(bytes, 'image/png', { requireValidPng: true })).toThrow(/memory/i);
    expect(store.stats().count).toBe(0);
  });

  it('does not certify a deduplicated screenshot when its stored bytes are corrupt', () => {
    const store = new ArtifactStore(root);
    const bytes = png(2, 2, [[0, 0, 0, 255]]);
    const first = store.put(bytes, 'image/png', { requireValidPng: true });
    writeFileSync(join(store.root, 'objects', first.sha256), 'tampered');
    expect(() => store.put(bytes, 'image/png', { requireValidPng: true })).toThrow(/integrity mismatch/i);
  });

  it('rejects screenshot metadata relinked to a different valid artifact address', () => {
    const store = new ArtifactStore(root);
    const firstBytes = png(1, 1, [[10, 0, 0, 255]]);
    const otherBytes = png(1, 1, [[20, 0, 0, 255]]);
    const first = store.put(firstBytes, 'image/png', { requireValidPng: true });
    const other = store.put(otherBytes, 'image/png', { requireValidPng: true });
    writeFileSync(join(store.root, 'metadata', `${first.sha256}.json`), JSON.stringify(other));
    expect(() => store.put(firstBytes, 'image/png', { requireValidPng: true })).toThrow(/identity mismatch/i);
    expect(() => store.read(first.id)).toThrow(/identity mismatch/i);
    expect(store.read(other.id).data).toEqual(otherBytes);
  });

  it('deduplicates repeated strictly validated screenshots and preserves readable bytes', () => {
    const store = new ArtifactStore(root);
    const bytes = png(2, 1, [[10, 20, 30, 255]]);
    const first = store.put(bytes, 'image/png', { requireValidPng: true });
    const second = store.put(bytes, 'image/png', { requireValidPng: true });

    expect(second).toEqual(first);
    expect(first).toMatchObject({ mimeType: 'image/png', width: 2, height: 1 });
    expect(store.read(first.id).data).toEqual(bytes);
    expect(store.stats().count).toBe(1);
  });

  it('ignores legacy count settings without losing existing artifacts', () => {
    const oldOptions = { maxArtifactBytes: 10, maxArtifacts: 1 };
    const store = new ArtifactStore(root, oldOptions);
    const first = store.put(Buffer.from('abc'), 'text/plain');
    const second = new ArtifactStore(root, oldOptions).put(Buffer.from('def'), 'text/plain');
    expect(store.read(first.id).data.toString()).toBe('abc');
    expect(store.read(second.id).data.toString()).toBe('def');
    expect(store.stats()).toEqual({ count: 2, bytes: 6 });
  });

  it('continues saving artifacts beyond the retired aggregate-byte budget', () => {
    const oldOptions = { maxArtifactBytes: 10, maxTotalBytes: 5 };
    const store = new ArtifactStore(root, oldOptions);
    const first = store.put(Buffer.from('abc'), 'text/plain');
    const second = store.put(Buffer.from('def'), 'text/plain');
    expect(store.read(first.id).data.toString()).toBe('abc');
    expect(store.read(second.id).data.toString()).toBe('def');
    expect(store.stats()).toEqual({ count: 2, bytes: 6 });
  });

  it('reports the whole inventory above the former 1000-entry ceiling with paginated retrieval', () => {
    const store = new ArtifactStore(root);
    for (let i = 0; i < 1001; i += 1) store.put(Buffer.from(String(i)), 'text/plain');
    expect(store.stats().count).toBe(1001);
    const page1 = store.list(1000, 0);
    const page2 = store.list(1000, 1000);
    expect(page1).toHaveLength(1000);
    expect(page2).toHaveLength(1);
    expect(page1.map((item) => item.id)).not.toContain(page2[0]!.id);
  }, 60_000);

  it('compares PNG artifacts, reports exact pixel differences, and stores a diff', () => {
    const store = new ArtifactStore(root);
    const baseline = store.put(
      png(2, 1, [
        [0, 0, 0, 255],
        [255, 255, 255, 255],
      ]),
      'image/png',
      { sourceTool: 'baseline' }
    );
    const actual = store.put(
      png(2, 1, [
        [0, 0, 0, 255],
        [0, 255, 255, 255],
      ]),
      'image/png',
      { sourceTool: 'actual' }
    );

    const result = store.comparePng(baseline.id, actual.id, { storeDiff: true });
    expect(result).toMatchObject({
      comparable: true,
      width: 2,
      height: 1,
      pixels: 2,
      differentPixels: 1,
      differencePercent: 50,
      threshold: 0,
    });
    expect(result.diffArtifact?.mimeType).toBe('image/png');
    expect(store.read(result.diffArtifact!.id).data.byteLength).toBeGreaterThan(0);
  });

  function compareExports(before: Buffer, after: Buffer) {
    const store = new ArtifactStore(root);
    const baselineId = store.put(before, 'image/png').id;
    const actualId = store.put(after, 'image/png').id;
    const tool = artifactTools().find((entry) => entry.name === 'artifact_compare')!;
    const compare = async (threshold = 0, storeDiff = false) => {
      const result = await tool.handler({ baselineId, actualId, threshold, storeDiff }, {
        projectRoot: root, config: {} as ToolContext['config'], container: { artifacts: store },
      });
      expect(result.ok).toBe(true);
      return result.data as ArtifactComparison;
    };
    return { compare, store };
  }

  function rgba16(channels: number[]): Buffer {
    const image = new PNG({ width: 1, height: 1 });
    image.data = Buffer.from(Uint16Array.from(channels).buffer);
    return PNG.sync.write(image, { bitDepth: 16 });
  }

  it('compares equivalent 8-bit and 16-bit RGBA exports as the same color', async () => {
    const color: [number, number, number, number] = [33, 107, 193, 127];
    const { compare } = compareExports(png(1, 1, [color]), rgba16(color.map((value) => value * 257)));
    expect(await compare()).toMatchObject({ comparable: true, pixels: 1, differentPixels: 0, meanChannelDelta: 0 });
  });

  it('preserves a 16-bit alpha revision at threshold zero and scales the diff preview', async () => {
    const { compare, store } = compareExports(rgba16([12000, 30001, 56000, 46000]), rgba16([12000, 30001, 56000, 46001]));
    expect(await compare()).toMatchObject({ pixels: 1, differentPixels: 1, meanChannelDelta: 1 / (4 * 257) });
    const tolerant = await compare(1, true);
    expect(tolerant).toMatchObject({ differentPixels: 0, meanChannelDelta: 1 / (4 * 257) });
    const preview = PNG.sync.read(store.read(tolerant.diffArtifact!.id).data);
    expect([...preview.data]).toEqual([47, 117, 218, 255]); // existing diff overlay is opaque
  });

  it.each([[257, 0], [258, 1]])('applies the 8-bit threshold of one to a 16-bit channel delta of %i', async (delta, count) => {
    const { compare } = compareExports(rgba16([12000, 0, 0, 65535]), rgba16([12000 + delta, 0, 0, 65535]));
    expect(await compare(1)).toMatchObject({ differentPixels: count, meanChannelDelta: delta / (4 * 257) });
  });

  // Two 2×1 images with packed 1-bit samples: grayscale black/white and palette indices 0/1.
  it.each([
    ['grayscale', 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABAQAAAADcWUInAAAACklEQVR4nGNwAAAAQgBBKTf07wAAAABJRU5ErkJggg==',
      [[0, 0, 0, 255], [255, 255, 255, 255]]],
    ['indexed', 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABAQMAAADO7O3JAAAABlBMVEUlWcGxzV2m5hn+AAAACklEQVR4nGNwAAAAQgBBKTf07wAAAABJRU5ErkJggg==',
      [[37, 89, 193, 255], [177, 205, 93, 255]]],
  ] as Array<[string, string, Array<[number, number, number, number]>]>)(
    'compares equivalent packed %s and RGBA exports without double-scaling colors', async (_kind, bytes, colors) => {
      const { compare } = compareExports(Buffer.from(bytes, 'base64'), png(2, 1, colors));
      expect(await compare()).toMatchObject({ pixels: 2, differentPixels: 0, meanChannelDelta: 0 });
    },
  );

  it('reports non-comparable images without writing a diff and deletes cleanly', () => {
    const store = new ArtifactStore(root);
    const small = store.put(png(1, 1, [[0, 0, 0, 255]]), 'image/png');
    const large = store.put(
      png(2, 1, [
        [0, 0, 0, 255],
        [0, 0, 0, 255],
      ]),
      'image/png'
    );
    const result = store.comparePng(small.id, large.id, { storeDiff: true });
    expect(result).toMatchObject({ comparable: false, threshold: 0 });
    expect(result.reason).toMatch(/dimensions differ/i);
    expect(result.diffArtifact).toBeUndefined();

    expect(store.delete(small.id)).toEqual(small);
    expect(() => store.metadata(small.id)).toThrow(/not found/i);
  });
});
