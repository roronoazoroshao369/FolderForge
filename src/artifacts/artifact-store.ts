import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { totalmem } from 'node:os';
import { join } from 'node:path';
import { PNG, type PNGWithMetadata } from 'pngjs';
import type { ArtifactStorePort } from '../evidence/ports.js';

const DEFAULT_MAX_ARTIFACT_BYTES = 20 * 1024 * 1024;
const MAX_SCREENSHOT_PNG_PIXELS = 64 * 1024 * 1024; // 64M pixels (256 MiB RGBA buffer)
const MIN_HEADROOM_AVAILABLE_MEMORY_BYTES = 1024 * 1024; // 1 MiB floor for totalmem fallback
const ARTIFACT_ID = /^art_([a-f0-9]{64})$/;

export interface ArtifactMetadata {
  id: string;
  sha256: string;
  mimeType: string;
  bytes: number;
  createdAt: string;
  sourceTool?: string;
  label?: string;
  width?: number;
  height?: number;
}

export interface ArtifactComparison {
  baseline: ArtifactMetadata;
  actual: ArtifactMetadata;
  comparable: boolean;
  width?: number;
  height?: number;
  pixels?: number;
  differentPixels?: number;
  differencePercent?: number;
  meanChannelDelta?: number;
  threshold: number;
  diffArtifact?: ArtifactMetadata;
  reason?: string;
}

export interface ArtifactStoreOptions {
  maxArtifactBytes?: number;
  maxScreenshotDecodeBytes?: number;
}

function positiveInteger(value: number | undefined, fallback: number, name: string): number {
  const normalized = value ?? fallback;
  if (!Number.isSafeInteger(normalized) || normalized < 1) {
    throw new Error(`${name} must be a positive safe integer.`);
  }
  return normalized;
}

/** Match the tool schema's 256 Unicode code points, not JavaScript's UTF-16 units. */
function boundedLabel(label: string): string {
  if (label.length <= 256) return label;
  let end = 0;
  let count = 0;
  for (const char of label) {
    end += char.length;
    if (++count === 256) break;
  }
  return label.slice(0, end);
}

function writeAtomic(path: string, data: Buffer | string): void {
  const temp = `${path}.tmp-${process.pid}-${randomUUID()}`;
  writeFileSync(temp, data, { mode: 0o600 });
  renameSync(temp, path);
  if (process.platform !== 'win32') chmodSync(path, 0o600);
}

// Compare only the candidate bytes already hashed by put, in bounded chunks.
// A metadata hit alone does not prove the original object can be reopened.
function matchesStoredObject(path: string, data: Buffer): boolean {
  let fd: number | undefined;
  try {
    if (!lstatSync(path).isFile()) return false;
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size !== data.byteLength) return false;
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, data.byteLength));
    let offset = 0;
    while (offset < data.byteLength) {
      const length = Math.min(chunk.length, data.byteLength - offset);
      const count = readSync(fd, chunk, 0, length, offset);
      if (!count || !chunk.subarray(0, count).equals(data.subarray(offset, offset + count))) return false;
      offset += count;
    }
    return readSync(fd, chunk, 0, 1, offset) === 0;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function imageDimensions(mimeType: string, data: Buffer): { width?: number; height?: number } {
  if (mimeType !== 'image/png') return {};
  try {
    const png = PNG.sync.read(data, { skipRescale: true });
    return { width: png.width, height: png.height };
  } catch {
    return {};
  }
}

/**
 * Playwright produces non-interlaced PNG screenshots. Preflight their IHDR
 * and chunk framing before the decoder can allocate image-sized buffers.
 * This is per-payload memory safety, not an aggregate artifact or usage limit.
 */
function strictScreenshotPngDimensions(
  data: Buffer,
  maxDecodeBytes?: number
): { width: number; height: number } {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (data.length < 33 || !data.subarray(0, 8).equals(signature) ||
    data.readUInt32BE(8) !== 13 || data.toString('ascii', 12, 16) !== 'IHDR') {
    throw new Error('Invalid screenshot PNG header.');
  }
  const width = data.readUInt32BE(16);
  const height = data.readUInt32BE(20);
  if (width === 0 || height === 0 || data[28] !== 0) {
    throw new Error('Screenshot PNG requires nonzero dimensions and non-interlaced encoding.');
  }
  // pngjs's non-interlaced inflate bounds output by the scanline size; the
  // interlaced path has an unbounded inflate and is not a Playwright screenshot.
  // Enforce a hard decompression-bomb pixel cap (64M pixels / 256 MiB RGBA)
  // plus realistic peak decode headroom (~16 bytes/pixel for inflate, unfilter,
  // and RGBA bitmap). On Linux/Docker containers where page cache makes
  // process.availableMemory() appear artificially small, fall back to at least
  // 25% of totalmem() once availableMemory is above the 1 MiB critical floor.
  const pixels = width * height;
  const estimatedPeakBytes = pixels * 16 + height * 4 + data.length * 4;
  const availableMemory = process.availableMemory();
  if (!Number.isFinite(availableMemory) || availableMemory <= 0 ||
    !Number.isSafeInteger(pixels) || pixels > MAX_SCREENSHOT_PNG_PIXELS ||
    !Number.isSafeInteger(estimatedPeakBytes) || width * 16 >= 0x7fffffff) {
    throw new Error('Screenshot PNG exceeds available decode memory.');
  }
  const headroomMemory = availableMemory >= MIN_HEADROOM_AVAILABLE_MEMORY_BYTES
    ? Math.max(availableMemory, Math.floor(totalmem() * 0.25))
    : availableMemory;
  const decodeBudget = maxDecodeBytes !== undefined
    ? Math.min(headroomMemory, maxDecodeBytes)
    : Math.floor(headroomMemory * 0.75);
  if (estimatedPeakBytes > decodeBudget) {
    throw new Error('Screenshot PNG exceeds available decode memory.');
  }
  let offset = 8;
  while (offset + 12 <= data.length) {
    const length = data.readUInt32BE(offset);
    const type = data.toString('ascii', offset + 4, offset + 8);
    const end = offset + 12 + length;
    if (end > data.length || (offset !== 8 && type === 'IHDR')) break;
    if (type === 'IEND') {
      if (length !== 0 || end !== data.length) break;
      const parsed = PNG.sync.read(data, { skipRescale: true });
      if (parsed.width !== width || parsed.height !== height) break;
      return { width, height };
    }
    offset = end;
  }
  throw new Error('Invalid screenshot PNG chunk framing.');
}

// pngjs decodes only the default image. APNG declares its animation before
// the first IDAT; inspect chunk names, not arbitrary text or compressed bytes.
function hasAnimationControl(data: Buffer): boolean {
  let offset = 8; // PNG signature already checked by the decoder
  while (offset + 12 <= data.length) {
    const type = data.toString('latin1', offset + 4, offset + 8);
    if (type === 'acTL') return true;
    if (type === 'IDAT' || type === 'IEND') break;
    offset += 12 + data.readUInt32BE(offset);
  }
  return false;
}

// pngjs 7 zeroes all four channels on a grayscale or RGB tRNS match.
// Its sync decoder retains the original key in transColor (absent from
// @types/pngjs). Restore the raw samples for parity with RGBA and palette
// input, where even fully transparent pixels keep their color channels.
function restoreKeyedSamples(image: PNGWithMetadata & { transColor?: readonly number[] }): void {
  const { colorType, data, transColor } = image;
  if ((colorType !== 0 && colorType !== 2) || !transColor) return;
  const [red, green = red, blue = red] = transColor;
  if (red === undefined || green === undefined || blue === undefined) return;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] !== 0) continue;
    data[i] = red;
    data[i + 1] = green;
    data[i + 2] = blue;
  }
}

// PNG sample depths divide 65535 exactly. Compare in that domain to preserve
// sub-byte color changes, then express thresholds, metrics and the overlay in 8-bit units.
const UNITS_PER_BYTE = 257;
function sampleScale(image: PNGWithMetadata): number {
  if (image.depth === 16) return 1;
  // pngjs expands palette entries to 8-bit RGBA even when the indices are packed.
  if (image.depth === 8 || image.palette) return UNITS_PER_BYTE;
  return 65535 / (2 ** image.depth - 1);
}

export class ArtifactStore implements ArtifactStorePort<ArtifactMetadata> {
  readonly root: string;
  private readonly objectsDir: string;
  private readonly metadataDir: string;
  private readonly maxArtifactBytes: number;
  private readonly maxScreenshotDecodeBytes?: number;

  constructor(projectRoot: string, options: ArtifactStoreOptions = {}) {
    this.root = join(projectRoot, '.folderforge', 'artifacts');
    this.objectsDir = join(this.root, 'objects');
    this.metadataDir = join(this.root, 'metadata');
    this.maxArtifactBytes = positiveInteger(
      options.maxArtifactBytes,
      DEFAULT_MAX_ARTIFACT_BYTES,
      'maxArtifactBytes'
    );
    if (options.maxScreenshotDecodeBytes !== undefined) {
      this.maxScreenshotDecodeBytes = positiveInteger(
        options.maxScreenshotDecodeBytes,
        options.maxScreenshotDecodeBytes,
        'maxScreenshotDecodeBytes'
      );
    }
  }

  put(
    data: Buffer,
    mimeType: string,
    details: { sourceTool?: string; label?: string; requireValidPng?: boolean } = {}
  ): ArtifactMetadata {
    if (!Buffer.isBuffer(data)) throw new Error('Artifact data must be a Buffer.');
    if (data.byteLength < 1 || data.byteLength > this.maxArtifactBytes) {
      throw new Error(`Artifact must contain 1-${this.maxArtifactBytes} bytes.`);
    }
    const normalizedMime = mimeType.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(normalizedMime)) {
      throw new Error('Artifact mimeType is invalid.');
    }

    // Strict screenshot validation follows the existing compressed-byte
    // bound and precedes both artifact creation and legacy deduplication.
    if (details.requireValidPng && normalizedMime !== 'image/png') {
      throw new Error('Strict screenshot PNG validation requires image/png.');
    }
    const validatedDimensions = details.requireValidPng
      ? strictScreenshotPngDimensions(data, this.maxScreenshotDecodeBytes)
      : undefined;
    const sha256 = createHash('sha256').update(data).digest('hex');
    const id = `art_${sha256}`;
    const existing = this.tryMetadata(id);
    if (existing) {
      if (validatedDimensions && (existing.mimeType !== 'image/png' ||
        existing.width !== validatedDimensions.width || existing.height !== validatedDimensions.height)) {
        throw new Error('Existing artifact metadata does not describe the validated screenshot PNG.');
      }
      if (existing.bytes !== data.byteLength || !matchesStoredObject(this.objectPath(sha256), data)) {
        throw new Error(`Artifact integrity mismatch: ${id}`);
      }
      return existing;
    }

    mkdirSync(this.objectsDir, { recursive: true, mode: 0o700 });
    mkdirSync(this.metadataDir, { recursive: true, mode: 0o700 });
    const dimensions = validatedDimensions ?? imageDimensions(normalizedMime, data);
    const metadata: ArtifactMetadata = {
      id,
      sha256,
      mimeType: normalizedMime,
      bytes: data.byteLength,
      createdAt: new Date().toISOString(),
      ...(details.sourceTool ? { sourceTool: details.sourceTool.slice(0, 128) } : {}),
      ...(details.label ? { label: boundedLabel(details.label) } : {}),
      ...dimensions,
    };
    writeAtomic(this.objectPath(sha256), data);
    try {
      writeAtomic(this.metadataPath(sha256), `${JSON.stringify(metadata, null, 2)}\n`);
    } catch (error) {
      rmSync(this.objectPath(sha256), { force: true });
      throw error;
    }
    this.ensureGitignore();
    return metadata;
  }

  list(limit = 100, offset = 0): ArtifactMetadata[] {
    const safeLimit = Math.max(0, Math.min(1000, Math.trunc(limit)));
    const safeOffset = Math.max(0, Math.trunc(offset));
    return this.allMetadata()
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id))
      .slice(safeOffset, safeOffset + safeLimit);
  }

  private allMetadata(): ArtifactMetadata[] {
    if (!existsSync(this.metadataDir)) return [];
    return readdirSync(this.metadataDir)
      .filter((name) => /^[a-f0-9]{64}\.json$/.test(name))
      .flatMap((name) => {
        const metadata = this.readMetadataFile(join(this.metadataDir, name));
        return metadata && name === `${metadata.sha256}.json` ? [metadata] : [];
      });
  }

  metadata(id: string): ArtifactMetadata {
    const metadata = this.tryMetadata(id);
    if (!metadata) throw new Error(`Artifact not found: ${id}`);
    return metadata;
  }

  read(id: string): { metadata: ArtifactMetadata; data: Buffer } {
    const metadata = this.metadata(id);
    const data = readFileSync(this.objectPath(metadata.sha256));
    const digest = createHash('sha256').update(data).digest('hex');
    if (digest !== metadata.sha256 || data.byteLength !== metadata.bytes) {
      throw new Error(`Artifact integrity mismatch: ${id}`);
    }
    return { metadata, data };
  }

  delete(id: string): ArtifactMetadata {
    const metadata = this.metadata(id);
    rmSync(this.metadataPath(metadata.sha256), { force: true });
    rmSync(this.objectPath(metadata.sha256), { force: true });
    return metadata;
  }

  comparePng(
    baselineId: string,
    actualId: string,
    options: { threshold?: number; storeDiff?: boolean } = {}
  ): ArtifactComparison {
    const threshold = options.threshold ?? 0;
    if (!Number.isInteger(threshold) || threshold < 0 || threshold > 255) {
      throw new Error('PNG comparison threshold must be an integer from 0 to 255.');
    }
    const baseline = this.read(baselineId);
    const actual = this.read(actualId);
    if (baseline.metadata.mimeType !== 'image/png' || actual.metadata.mimeType !== 'image/png') {
      return {
        baseline: baseline.metadata,
        actual: actual.metadata,
        comparable: false,
        threshold,
        reason: 'Both artifacts must be image/png.',
      };
    }

    let a: PNGWithMetadata;
    let b: PNGWithMetadata;
    try {
      a = PNG.sync.read(baseline.data, { skipRescale: true });
      b = PNG.sync.read(actual.data, { skipRescale: true });
    } catch (error) {
      return {
        baseline: baseline.metadata,
        actual: actual.metadata,
        comparable: false,
        threshold,
        reason: `Invalid PNG data: ${String(error)}`,
      };
    }
    if (hasAnimationControl(baseline.data) || hasAnimationControl(actual.data)) {
      return {
        baseline: baseline.metadata,
        actual: actual.metadata,
        comparable: false,
        threshold,
        reason: 'Animated PNG comparison is unsupported. Export matching frames as static PNGs to compare them.',
      };
    }
    if (a.width !== b.width || a.height !== b.height) {
      return {
        baseline: baseline.metadata,
        actual: actual.metadata,
        comparable: false,
        threshold,
        width: b.width,
        height: b.height,
        reason: `PNG dimensions differ: ${a.width}x${a.height} vs ${b.width}x${b.height}.`,
      };
    }

    restoreKeyedSamples(a);
    restoreKeyedSamples(b);
    const aScale = sampleScale(a);
    const bScale = sampleScale(b);
    const thresholdUnits = threshold * UNITS_PER_BYTE;
    const diff = new PNG({ width: a.width, height: a.height });
    let differentPixels = 0;
    let channelDelta = 0;
    for (let index = 0; index < a.data.length; index += 4) {
      let maxDelta = 0;
      for (let channel = 0; channel < 4; channel += 1) {
        const delta = Math.abs(a.data[index + channel]! * aScale - b.data[index + channel]! * bScale);
        channelDelta += delta;
        maxDelta = Math.max(maxDelta, delta);
      }
      const changed = maxDelta > thresholdUnits;
      if (changed) differentPixels += 1;
      diff.data[index] = changed ? 255 : Math.round(b.data[index]! * bScale / UNITS_PER_BYTE);
      diff.data[index + 1] = changed ? 0 : Math.round(b.data[index + 1]! * bScale / UNITS_PER_BYTE);
      diff.data[index + 2] = changed ? 0 : Math.round(b.data[index + 2]! * bScale / UNITS_PER_BYTE);
      diff.data[index + 3] = 255;
    }
    const pixels = a.width * a.height;
    const result: ArtifactComparison = {
      baseline: baseline.metadata,
      actual: actual.metadata,
      comparable: true,
      width: a.width,
      height: a.height,
      pixels,
      differentPixels,
      differencePercent: pixels === 0 ? 0 : (differentPixels / pixels) * 100,
      meanChannelDelta: a.data.length === 0 ? 0 : channelDelta / (a.data.length * UNITS_PER_BYTE),
      threshold,
    };
    if (options.storeDiff) {
      const stored = this.put(PNG.sync.write(diff), 'image/png', {
        sourceTool: 'artifact_compare',
        label: `Diff ${baselineId} vs ${actualId}`,
      });
      // Deduplication preserves the first writer's metadata, even for generic binary uploads.
      if (stored.mimeType !== 'image/png' || stored.width !== diff.width || stored.height !== diff.height) {
        throw new Error('Stored artifact metadata does not describe the generated PNG diff.');
      }
      result.diffArtifact = stored;
    }
    return result;
  }

  private parseId(id: string): string {
    const match = ARTIFACT_ID.exec(id);
    if (!match) throw new Error('Artifact id must be art_<64 lowercase hex>.');
    return match[1]!;
  }

  private objectPath(sha256: string): string {
    return join(this.objectsDir, sha256);
  }

  private metadataPath(sha256: string): string {
    return join(this.metadataDir, `${sha256}.json`);
  }

  private tryMetadata(id: string): ArtifactMetadata | null {
    const sha = this.parseId(id);
    const metadata = this.readMetadataFile(this.metadataPath(sha));
    if (metadata && metadata.id !== id) throw new Error(`Artifact metadata identity mismatch: ${id}`);
    return metadata;
  }

  private readMetadataFile(path: string): ArtifactMetadata | null {
    try {
      const value = JSON.parse(readFileSync(path, 'utf8')) as ArtifactMetadata;
      if (!ARTIFACT_ID.test(value.id) || value.sha256 !== value.id.slice(4)) return null;
      if (!Number.isSafeInteger(value.bytes) || value.bytes < 1) return null;
      return value;
    } catch {
      return null;
    }
  }

  private ensureGitignore(): void {
    const path = join(this.root, '.gitignore');
    if (!existsSync(path)) writeAtomic(path, '*\n!.gitignore\n');
    if (process.platform !== 'win32' && existsSync(this.root)) chmodSync(this.root, 0o700);
  }

  stats(): { count: number; bytes: number } {
    const artifacts = this.allMetadata();
    return {
      count: artifacts.length,
      bytes: artifacts.reduce((sum, item) => sum + item.bytes, 0),
    };
  }
}
