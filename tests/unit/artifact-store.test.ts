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

  it.each(['healthy', 'missing', 'changed tail', 'extra bytes', 'wrong byte count'])(
    'rechecks a reopened revision before artifact_put reports a duplicate: %s',
    async condition => {
      const bytes = Buffer.from('a'.repeat(64 * 1024) + '🎨');
      const original = new ArtifactStore(root).put(bytes, 'text/plain', { label: 'original', sourceTool: 'editor' });
      const store = new ArtifactStore(root);
      const objectPath = join(store.root, 'objects', original.sha256);
      const metadataPath = join(store.root, 'metadata', original.sha256 + '.json');
      if (condition === 'missing') rmSync(objectPath);
      if (condition === 'changed tail') writeFileSync(objectPath, Buffer.concat([bytes.subarray(0, -1), Buffer.of(0)]));
      if (condition === 'extra bytes') writeFileSync(objectPath, Buffer.concat([bytes, Buffer.of(0)]));
      if (condition === 'wrong byte count') {
        writeFileSync(metadataPath, JSON.stringify({ ...original, bytes: bytes.length - 1 }));
      }
      const ctx = { projectRoot: root, config: {} as ToolContext['config'], container: { artifacts: store } };
      const put = artifactTools().find(tool => tool.name === 'artifact_put')!;
      const get = artifactTools().find(tool => tool.name === 'artifact_get')!;
      const result = await put.handler({ data: bytes.toString('base64'), mimeType: 'text/plain', label: 'repeat' }, ctx);
      const retrieved = await get.handler({ id: original.id, includeContent: true }, ctx);
      if (condition === 'healthy') {
        expect(result).toMatchObject({ ok: true, data: { artifact: original } });
        expect(retrieved.content).toEqual([{ kind: 'text', text: bytes.toString('utf8') }]);
      } else {
        expect(result.ok).toBe(false);
        expect(retrieved.ok).toBe(false);
      }
    }
  );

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

  it('accepts a normal full-page high-DPI PNG screenshot (1440x4000) and rejects a 50000x50000 decompression bomb', () => {
    const store = new ArtifactStore(root);
    const fullPage = PNG.sync.write(new PNG({ width: 1440, height: 4000 }));
    const memory = vi.spyOn(process, 'availableMemory').mockReturnValue(64 * 1024 * 1024);
    try {
      const stored = store.put(fullPage, 'image/png', { requireValidPng: true });
      expect(stored).toMatchObject({ mimeType: 'image/png', width: 1440, height: 4000 });
      expect(store.stats().count).toBe(1);
    } finally {
      memory.mockRestore();
    }

    const bomb = png(2, 2, [[0, 0, 0, 255]]);
    bomb.writeUInt32BE(50_000, 16);
    bomb.writeUInt32BE(50_000, 20);
    expect(() => store.put(bomb, 'image/png', { requireValidPng: true })).toThrow(/memory/i);
    expect(store.stats().count).toBe(1);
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
    expect.soft(store.list()).toEqual([other]);
    expect.soft(store.list(1, 1)).toEqual([]);
    expect.soft(store.stats()).toEqual({ count: 1, bytes: otherBytes.byteLength });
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

  it.each(['binary', 'wrong MIME', 'wrong width', 'wrong height', 'matching PNG'])(
    'only reports a reusable PNG diff when its original metadata matches: %s',
    async condition => {
      const store = new ArtifactStore(root);
      const baselineId = store.put(png(1, 1, [[0, 0, 0, 255]]), 'image/png').id;
      const actualId = store.put(png(1, 1, [[0, 0, 255, 255]]), 'image/png').id;
      const red = png(1, 1, [[255, 0, 0, 255]]);
      const original = store.put(red, condition === 'binary' ? 'application/octet-stream' : 'image/png', {
        sourceTool: 'editor',
      });
      if (condition.startsWith('wrong')) {
        if (condition === 'wrong MIME') original.mimeType = 'image/jpeg';
        if (condition === 'wrong width') original.width = 2;
        if (condition === 'wrong height') original.height = 2;
        writeFileSync(join(store.root, 'metadata', original.sha256 + '.json'), JSON.stringify(original));
      }
      const ctx = { projectRoot: root, config: {} as ToolContext['config'], container: { artifacts: new ArtifactStore(root) } };
      const tool = artifactTools().find(entry => entry.name === 'artifact_compare')!;
      const compare = (storeDiff: boolean) => tool.handler({ baselineId, actualId, storeDiff }, ctx);
      expect(await compare(false)).toMatchObject({ ok: true, data: { differentPixels: 1 } });
      const result = await compare(true);
      if (condition === 'matching PNG') {
        expect(result).toMatchObject({ ok: true, data: { differentPixels: 1, diffArtifact: original } });
      } else {
        expect(result.ok).toBe(false);
        expect(result.error).toMatch(/metadata.*PNG/i);
        expect(result.data).toBeUndefined();
      }
      expect(store.read(original.id)).toEqual({ data: red, metadata: original });
      expect(store.stats().count).toBe(3);
    },
  );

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

  // Pillow 1×1 RGBA exports: all have white default pixels and a tEXt note
  // containing "acTL". Only the animations have a real acTL chunk and a second frame.
  const whiteStill = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXRFWHRub3RlAGFjVExV5Hv3AAAADUlEQVR4nGP4////fwAJ+wP9KobjigAAAABJRU5ErkJggg==';
  const toRed = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXRFWHRub3RlAGFjVExV5Hv3AAAACGFjVEwAAAACAAAAAPONk3AAAAAaZmNUTAAAAAAAAAABAAAAAQAAAAAAAAAAAAEABQAAUSN37QAAAA1JREFUeJxj+P///38ACfsD/SqG44oAAAAaZmNUTAAAAAEAAAABAAAAAQAAAAAAAAAAAAEABQAAylCdOQAAABFmZEFUAAAAAnicY/jPwPAfAAUAAf+alZNkAAAAAElFTkSuQmCC';
  const toBlue = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXRFWHRub3RlAGFjVExV5Hv3AAAACGFjVEwAAAACAAAAAPONk3AAAAAaZmNUTAAAAAAAAAABAAAAAQAAAAAAAAAAAAEABQAAUSN37QAAAA1JREFUeJxj+P///38ACfsD/SqG44oAAAAaZmNUTAAAAAEAAAABAAAAAQAAAAAAAAAAAAEABQAAylCdOQAAABFmZEFUAAAAAnicY2Bg+P8fAAMCAf/1e6XXAAAAAElFTkSuQmCC';

  it.each([
    ['both', toRed, toBlue],
    ['baseline', toRed, whiteStill],
    ['actual', whiteStill, toBlue],
  ])('does not report a still-image match for an animated PNG (%s)', async (_side, before, after) => {
    const store = new ArtifactStore(root);
    const baseline = store.put(Buffer.from(before, 'base64'), 'image/png');
    const actual = store.put(Buffer.from(after, 'base64'), 'image/png');
    const tool = artifactTools().find(entry => entry.name === 'artifact_compare')!;
    const result = await tool.handler({ baselineId: baseline.id, actualId: actual.id, storeDiff: true, threshold: 5 }, {
      projectRoot: root, config: {} as ToolContext['config'], container: { artifacts: store },
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/animated PNG/i);
    expect(result.data).toEqual({ baseline, actual, comparable: false, reason: result.error, threshold: 5 });
    expect(store.stats().count).toBe(2);
  });

  it('does not mistake a text note for an animated PNG control chunk', async () => {
    const { compare } = compareExports(Buffer.from(whiteStill, 'base64'), png(1, 1, [[255, 255, 255, 255]]));
    expect(await compare()).toMatchObject({ comparable: true, differentPixels: 0, pixels: 1 });
  });

  // Tiny tRNS PNGs: the keyed pixel retains its color samples even though alpha is zero.
  // Compare straight channels (like RGBA and indexed input), not composited appearance.
  const keyedAmber = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAABnRSTlMA9QCwAEEq91eqAAAAD0lEQVR4nGP4usHx////ABAzBOSH5dMyAAAAAElFTkSuQmCC', 'base64');
  const keyedTeal = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAABnRSTlMAGgC8AJxxC1CpAAAAD0lEQVR4nGOQ2jPn////AAy5BHAzAxmPAAAAAElFTkSuQmCC', 'base64');

  it('compares tRNS truecolor and equivalent RGBA equally and retains the actual color in the opaque overlay', async () => {
    const explicit = png(2, 1, [[245, 176, 65, 0], [255, 255, 255, 255]]);
    const { compare, store } = compareExports(explicit, keyedAmber);
    const result = await compare(0, true);
    expect(result).toMatchObject({ pixels: 2, differentPixels: 0, meanChannelDelta: 0 });
    const preview = PNG.sync.read(store.read(result.diffArtifact!.id).data);
    expect([...preview.data]).toEqual([245, 176, 65, 255, 255, 255, 255, 255]);
  });

  it('counts a hidden RGB revision in tRNS exports with the same threshold as explicit RGBA', async () => {
    const { compare } = compareExports(keyedAmber, keyedTeal);
    const explicit = compareExports(
      png(2, 1, [[245, 176, 65, 0], [255, 255, 255, 255]]),
      png(2, 1, [[26, 188, 156, 0], [255, 255, 255, 255]]),
    );
    for (const run of [explicit.compare, compare]) {
      expect(await run(218)).toMatchObject({ pixels: 2, differentPixels: 1, meanChannelDelta: 322 / 8 });
      expect(await run(219)).toMatchObject({ pixels: 2, differentPixels: 0, meanChannelDelta: 322 / 8 });
    }
  });

  it.each([
    [1, 255, 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABAQAAAADcWUInAAAAAnRSTlMAAQGU/a4AAAAKSURBVHicY2gAAACCAIF3zXK2AAAAAElFTkSuQmCC'],
    [2, 170, 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABAgAAAACb+Tj3AAAAAnRSTlMAApidrBQAAAAKSURBVHicY2gAAACCAIF3zXK2AAAAAElFTkSuQmCC'],
    [4, 170, 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABBAAAAAAUuc1XAAAAAnRSTlMACpZGJCYAAAAKSURBVHicY1gAAACiAKHcjbHMAAAAAElFTkSuQmCC'],
    [8, 170, 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAAAAADRSSBWAAAAAnRSTlMAqkCQh84AAAALSURBVHicY1jFAAABVwCrHhwlnQAAAABJRU5ErkJggg=='],
    [16, 170, 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABEAAAAACB2fwVAAAAAnRSTlOqqhR4060AAAANSURBVHicY1i1ioEBAASrAVXVQIfEAAAAAElFTkSuQmCC'],
  ] as const)('matches tRNS %i-bit grayscale with explicit RGBA, including opaque black', async (_depth, gray, encoded) => {
    const { compare } = compareExports(Buffer.from(encoded, 'base64'), png(2, 1, [[gray, gray, gray, 0], [0, 0, 0, 255]]));
    expect(await compare()).toMatchObject({ pixels: 2, differentPixels: 0, meanChannelDelta: 0 });
  });

  it('preserves a one-sample tRNS change at 16 bits', async () => {
    const original = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABEAIAAADA54+dAAAABnRSTlMu4HUx2sDiL5QkAAAAD0lEQVR4nGPQe1BqeOsAAApWA0/OAH/1AAAAAElFTkSuQmCC', 'base64');
    const revised = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABEAIAAADA54+dAAAABnRSTlMu4HUy2sDgaSp9AAAAD0lEQVR4nGPQe1BqdOsAAApZA1Af+yByAAAAAElFTkSuQmCC', 'base64');
    const { compare } = compareExports(original, revised);
    expect(await compare()).toMatchObject({ differentPixels: 1, meanChannelDelta: 1 / (4 * 257) });
    expect(await compare(1)).toMatchObject({ differentPixels: 0, meanChannelDelta: 1 / (4 * 257) });
  });

  it('leaves indexed tRNS transparent, semitransparent and opaque palette entries untouched', async () => {
    const indexed = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAMAAAABCAMAAAAsPuSGAAAACVBMVEX1sEEavJwiOE5WVh9pAAAAA3RSTlMAf/9/005qAAAADElEQVR4nGNgYGQCAAAIAAQ24LCmAAAAAElFTkSuQmCC', 'base64');
    const explicit = png(3, 1, [[245, 176, 65, 0], [26, 188, 156, 127], [34, 56, 78, 255]]);
    expect(await compareExports(indexed, explicit).compare()).toMatchObject({ pixels: 3, differentPixels: 0, meanChannelDelta: 0 });
  });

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
