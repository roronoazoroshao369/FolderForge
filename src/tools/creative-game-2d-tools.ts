import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, relative, sep } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';
import { z } from 'zod';
import { defineTool } from './registry.js';
import type { FrozenTool } from './schema-lock.js';
import type { ToolContentBlock, ToolContext, ToolDefinition } from '../core/types.js';

export const FROZEN_CREATIVE_GAME_2D_TOOLS: readonly FrozenTool[] = [
  { name: 'sprite_atlas_pack', mutates: true, risk: 'MEDIUM' },
  { name: 'pbr_map_from_image', mutates: true, risk: 'MEDIUM' },
  { name: 'ldtk_level_edit', mutates: true, risk: 'MEDIUM' },
] as const;

const MAX_PNG_FILE_BYTES = 64 * 1024 * 1024;
const MAX_IMAGE_DIMENSION = 8192;
const MAX_TOTAL_PIXELS = 33_554_432; // 128 MiB RGBA cap
const PREVIEW_MAX_BYTES = Math.floor(1.5 * 1024 * 1024); // 1.5 MB inline preview limit

// ---------------------------------------------------------------------------
// Cross-Platform Path & Atomic I/O Helpers
// ---------------------------------------------------------------------------

function resolveSafePath(rawPath: string, ctx: ToolContext): string {
  if (rawPath.includes('\0')) {
    throw new Error('Invalid path: NUL bytes are forbidden.');
  }
  return ctx.container.policy.path.resolveSafe(rawPath, ctx.projectRoot);
}

function toPosixRelative(absPath: string, projectRoot: string): string {
  return relative(projectRoot, absPath).split(sep).join('/').replaceAll('\\', '/');
}

function toGodotResPath(absPath: string, projectRoot: string): string {
  const rel = toPosixRelative(absPath, projectRoot).replace(/^\/+/, '');
  return `res://${escapeGodotString(rel)}`;
}

function escapeGodotString(value: string): string {
  return value
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('\r', '')
    .replaceAll('\n', '');
}

function sanitizeIdentifier(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_.-]/g, '_').replace(/^[^A-Za-z_]+/, '');
  return cleaned.length > 0 ? cleaned.slice(0, 96) : fallback;
}

function writeFileAtomic(targetPath: string, payload: Buffer | string): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${randomUUID()}`;
  try {
    writeFileSync(tmpPath, payload, { mode: 0o644 });
    renameSync(tmpPath, targetPath);
  } finally {
    if (existsSync(tmpPath)) {
      rmSync(tmpPath, { force: true });
    }
  }
}

function tryStorePngArtifact(
  ctx: ToolContext,
  pngBuffer: Buffer,
  sourceTool: string,
  label: string,
): unknown {
  const maybeArtifacts = (
    ctx.container as unknown as {
      artifacts?: {
        put?: (
          data: Buffer,
          mimeType: string,
          opts?: { sourceTool?: string; label?: string; requireValidPng?: boolean },
        ) => unknown;
      };
    }
  ).artifacts;
  if (maybeArtifacts && typeof maybeArtifacts.put === 'function') {
    return maybeArtifacts.put(pngBuffer, 'image/png', {
      sourceTool,
      label,
      requireValidPng: true,
    });
  }
  return undefined;
}

function clampByte(v: number): number {
  if (v <= 0) return 0;
  if (v >= 255) return 255;
  return Math.round(v);
}

function clamp01(v: number): number {
  if (v <= 0) return 0;
  if (v >= 1) return 1;
  return v;
}

// ---------------------------------------------------------------------------
// Pure-TypeScript RGBA / RGB PNG Encoder & Decoder (Zero External C++ Deps)
// ---------------------------------------------------------------------------

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC32_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function computeCrc32(typeBytes: Buffer, dataBytes: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < typeBytes.length; i++) {
    const b = typeBytes[i] ?? 0;
    c = ((CRC32_TABLE[(c ^ b) & 0xff] ?? 0) ^ (c >>> 8)) >>> 0;
  }
  for (let i = 0; i < dataBytes.length; i++) {
    const b = dataBytes[i] ?? 0;
    c = ((CRC32_TABLE[(c ^ b) & 0xff] ?? 0) ^ (c >>> 8)) >>> 0;
  }
  return (c ^ 0xffffffff) >>> 0;
}

function createPngChunk(chunkType: string, data: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(data.length >>> 0, 0);
  header.write(chunkType, 4, 4, 'ascii');
  const crcBuf = Buffer.alloc(4);
  const crc = computeCrc32(Buffer.from(header.subarray(4, 8)), data);
  crcBuf.writeUInt32BE(crc >>> 0, 0);
  const chunks: Buffer[] = [header, data, crcBuf];
  return Buffer.concat(chunks);
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export interface DecodedPng {
  width: number;
  height: number;
  rgba: Uint8Array;
  colorType: number;
}

/**
 * Encodes an 8-bit RGBA pixel buffer (`width * height * 4` bytes) into a standard
 * lossless PNG (`IHDR` colorType=6 + Sub-filtered `IDAT` via `node:zlib` + `IEND`).
 */
export function encodeRgbaPng(
  width: number,
  height: number,
  rgba: Uint8Array | Uint8ClampedArray,
): Buffer {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new Error(`Invalid PNG dimensions: ${width}x${height}`);
  }
  if (width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION || width * height > MAX_TOTAL_PIXELS) {
    throw new Error(`PNG dimensions exceed maximum supported bounds (${width}x${height}).`);
  }
  const expectedPixels = width * height * 4;
  if (rgba.length !== expectedPixels) {
    throw new Error(`RGBA buffer length mismatch: expected ${expectedPixels}, got ${rgba.length}.`);
  }

  const stride = width * 4;
  const rawScanlines = Buffer.alloc(height * (1 + stride));
  for (let y = 0; y < height; y++) {
    const srcRowOffset = y * stride;
    const dstRowOffset = y * (1 + stride);
    // Filter 1 (Sub) gives crisp compression on pixel art, normal maps, and atlases.
    rawScanlines[dstRowOffset] = 1;
    for (let i = 0; i < stride; i++) {
      const cur = rgba[srcRowOffset + i] ?? 0;
      const left = i >= 4 ? (rgba[srcRowOffset + i - 4] ?? 0) : 0;
      rawScanlines[dstRowOffset + 1 + i] = (cur - left) & 0xff;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width >>> 0, 0);
  ihdr.writeUInt32BE(height >>> 0, 4);
  ihdr[8] = 8; // 8-bit depth
  ihdr[9] = 6; // Truecolor with alpha (RGBA)
  ihdr[10] = 0; // Deflate compression
  ihdr[11] = 0; // Adaptive filtering method 0
  ihdr[12] = 0; // Non-interlaced

  const compressedIdat = deflateSync(rawScanlines, { level: 6 });
  const chunks: Buffer[] = [
    PNG_SIGNATURE,
    createPngChunk('IHDR', ihdr),
    createPngChunk('IDAT', compressedIdat),
    createPngChunk('IEND', Buffer.alloc(0)),
  ];
  return Buffer.concat(chunks);
}

/**
 * Decodes an 8-bit PNG (`colorType` 6=RGBA, 2=RGB, 4=Grayscale+Alpha, 0=Grayscale)
 * supporting all 5 PNG scanline filters (`None`, `Sub`, `Up`, `Average`, `Paeth`) and CRC32 verification.
 */
export function decodeRgbaPng(buf: Buffer): DecodedPng {
  if (buf.length < 33) {
    throw new Error('Invalid PNG buffer: file is too small.');
  }
  if (buf.length > MAX_PNG_FILE_BYTES) {
    throw new Error(`PNG file exceeds maximum allowed size (${MAX_PNG_FILE_BYTES} bytes).`);
  }
  if (!buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('Invalid PNG signature.');
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let interlace = 0;
  let sawIhdr = false;
  let sawIend = false;
  let trnsRgbKey: readonly [number, number, number] | undefined;
  let trnsGrayKey: number | undefined;
  const idatChunks: Buffer[] = [];

  while (offset < buf.length) {
    if (offset + 8 > buf.length) {
      throw new Error('Truncated PNG chunk header.');
    }
    const length = buf.readUInt32BE(offset);
    const typeBytes = Buffer.from(buf.subarray(offset + 4, offset + 8));
    const type = typeBytes.toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const crcEnd = dataEnd + 4;
    if (crcEnd > buf.length) {
      throw new Error(`Truncated PNG chunk "${type}".`);
    }

    const chunkData = Buffer.from(buf.subarray(dataStart, dataEnd));
    const expectedCrc = buf.readUInt32BE(dataEnd);
    const actualCrc = computeCrc32(typeBytes, chunkData);
    if (actualCrc !== expectedCrc) {
      throw new Error(`PNG CRC32 mismatch in "${type}" chunk.`);
    }

    if (type === 'IHDR') {
      if (sawIhdr || length !== 13) {
        throw new Error('Malformed PNG IHDR chunk.');
      }
      width = chunkData.readUInt32BE(0);
      height = chunkData.readUInt32BE(4);
      bitDepth = chunkData[8] ?? 0;
      colorType = chunkData[9] ?? 255;
      const compression = chunkData[10] ?? 255;
      const filterMethod = chunkData[11] ?? 255;
      interlace = chunkData[12] ?? 255;

      if (width < 1 || height < 1 || width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION) {
        throw new Error(`Unsupported PNG dimensions: ${width}x${height}.`);
      }
      if (width * height > MAX_TOTAL_PIXELS) {
        throw new Error(`PNG pixel count exceeds safety limit (${width}x${height}).`);
      }
      if (bitDepth !== 8) {
        throw new Error(`Unsupported PNG bit depth ${bitDepth}: expected 8-bit PNG.`);
      }
      if (colorType !== 6 && colorType !== 2 && colorType !== 4 && colorType !== 0) {
        throw new Error(
          `Unsupported PNG colorType ${colorType}: expected 6 (RGBA), 2 (RGB), 4 (Gray+Alpha), or 0 (Gray).`,
        );
      }
      if (compression !== 0 || filterMethod !== 0) {
        throw new Error('Unsupported PNG compression or filter method.');
      }
      if (interlace !== 0) {
        throw new Error('Interlaced Adam7 PNGs are not supported; export non-interlaced PNG.');
      }
      sawIhdr = true;
    } else if (type === 'tRNS') {
      if (colorType === 2 && chunkData.length >= 6) {
        trnsRgbKey = [
          chunkData.readUInt16BE(0) & 0xff,
          chunkData.readUInt16BE(2) & 0xff,
          chunkData.readUInt16BE(4) & 0xff,
        ];
      } else if (colorType === 0 && chunkData.length >= 2) {
        trnsGrayKey = chunkData.readUInt16BE(0) & 0xff;
      }
    } else if (type === 'IDAT') {
      if (!sawIhdr) {
        throw new Error('PNG IDAT chunk appeared before IHDR.');
      }
      idatChunks.push(Buffer.from(chunkData));
    } else if (type === 'IEND') {
      sawIend = true;
      break;
    }

    offset = crcEnd;
  }

  if (!sawIhdr || !sawIend || idatChunks.length === 0) {
    throw new Error('Incomplete PNG stream: missing IHDR, IDAT, or IEND.');
  }

  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1;
  const stride = width * bpp;
  const expectedRawBytes = height * (1 + stride);
  const compressed = Buffer.concat(idatChunks);
  const inflated = inflateSync(compressed, { maxOutputLength: expectedRawBytes + 64 });

  if (inflated.length !== expectedRawBytes) {
    throw new Error(
      `Decompressed PNG scanline byte count mismatch: expected ${expectedRawBytes}, got ${inflated.length}.`,
    );
  }

  const rgba = new Uint8Array(width * height * 4);
  const prevRow = new Uint8Array(stride);
  const curRow = new Uint8Array(stride);

  for (let y = 0; y < height; y++) {
    const rowOffset = y * (1 + stride);
    const filterType = inflated[rowOffset] ?? 0;

    for (let i = 0; i < stride; i++) {
      const raw = inflated[rowOffset + 1 + i] ?? 0;
      const a = i >= bpp ? (curRow[i - bpp] ?? 0) : 0;
      const b = y > 0 ? (prevRow[i] ?? 0) : 0;
      const c = y > 0 && i >= bpp ? (prevRow[i - bpp] ?? 0) : 0;

      let recon: number;
      switch (filterType) {
        case 0:
          recon = raw;
          break;
        case 1:
          recon = (raw + a) & 0xff;
          break;
        case 2:
          recon = (raw + b) & 0xff;
          break;
        case 3:
          recon = (raw + ((a + b) >>> 1)) & 0xff;
          break;
        case 4:
          recon = (raw + paethPredictor(a, b, c)) & 0xff;
          break;
        default:
          throw new Error(`Invalid PNG scanline filter type ${filterType} at row ${y}.`);
      }
      curRow[i] = recon;
    }

    const dstRowPixelBase = y * width * 4;
    if (colorType === 6) {
      rgba.set(curRow, dstRowPixelBase);
    } else if (colorType === 2) {
      for (let x = 0; x < width; x++) {
        const s = x * 3;
        const d = dstRowPixelBase + x * 4;
        const r = curRow[s] ?? 0;
        const g = curRow[s + 1] ?? 0;
        const bVal = curRow[s + 2] ?? 0;
        rgba[d] = r;
        rgba[d + 1] = g;
        rgba[d + 2] = bVal;
        rgba[d + 3] =
          trnsRgbKey !== undefined &&
          r === trnsRgbKey[0] &&
          g === trnsRgbKey[1] &&
          bVal === trnsRgbKey[2]
            ? 0
            : 255;
      }
    } else if (colorType === 4) {
      for (let x = 0; x < width; x++) {
        const s = x * 2;
        const d = dstRowPixelBase + x * 4;
        const gray = curRow[s] ?? 0;
        rgba[d] = gray;
        rgba[d + 1] = gray;
        rgba[d + 2] = gray;
        rgba[d + 3] = curRow[s + 1] ?? 255;
      }
    } else {
      for (let x = 0; x < width; x++) {
        const d = dstRowPixelBase + x * 4;
        const gray = curRow[x] ?? 0;
        rgba[d] = gray;
        rgba[d + 1] = gray;
        rgba[d + 2] = gray;
        rgba[d + 3] = trnsGrayKey !== undefined && gray === trnsGrayKey ? 0 : 255;
      }
    }

    prevRow.set(curRow);
  }

  return { width, height, rgba, colorType };
}

function readWorkspacePng(absPath: string, displayPath: string): DecodedPng {
  if (!existsSync(absPath) || !statSync(absPath).isFile()) {
    throw new Error(`PNG file does not exist: ${displayPath}`);
  }
  const bytes = readFileSync(absPath);
  return decodeRgbaPng(bytes);
}

// ---------------------------------------------------------------------------
// Tool 1: sprite_atlas_pack (MaxRects-BSSF Bin Packing + Slicer + Godot 4 .tres)
// ---------------------------------------------------------------------------

export interface PackRectInput {
  id: string;
  width: number;
  height: number;
}

export interface PackedRectPlacement {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface FreeRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

function rectsIntersect(a: FreeRect, b: FreeRect): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

function isContainedIn(a: FreeRect, b: FreeRect): boolean {
  return a.x >= b.x && a.y >= b.y && a.x + a.w <= b.x + b.w && a.y + a.h <= b.y + b.h;
}

function tryMaxRectsBssfSingleBin(
  sortedItems: readonly PackRectInput[],
  binWidth: number,
  binHeight: number,
): PackedRectPlacement[] | null {
  let freeRects: FreeRect[] = [{ x: 0, y: 0, w: binWidth, h: binHeight }];
  const placements: PackedRectPlacement[] = [];

  for (const item of sortedItems) {
    let bestRect: FreeRect | undefined;
    let bestShortSide = Number.POSITIVE_INFINITY;
    let bestLongSide = Number.POSITIVE_INFINITY;

    for (const free of freeRects) {
      if (free.w >= item.width && free.h >= item.height) {
        const leftoverHoriz = free.w - item.width;
        const leftoverVert = free.h - item.height;
        const shortSide = Math.min(leftoverHoriz, leftoverVert);
        const longSide = Math.max(leftoverHoriz, leftoverVert);

        const isBetter =
          shortSide < bestShortSide ||
          (shortSide === bestShortSide && longSide < bestLongSide) ||
          (shortSide === bestShortSide &&
            longSide === bestLongSide &&
            bestRect !== undefined &&
            (free.y < bestRect.y || (free.y === bestRect.y && free.x < bestRect.x)));

        if (bestRect === undefined || isBetter) {
          bestRect = free;
          bestShortSide = shortSide;
          bestLongSide = longSide;
        }
      }
    }

    if (bestRect === undefined) {
      return null;
    }

    const placed: FreeRect = {
      x: bestRect.x,
      y: bestRect.y,
      w: item.width,
      h: item.height,
    };
    placements.push({
      id: item.id,
      x: placed.x,
      y: placed.y,
      width: placed.w,
      height: placed.h,
    });

    const nextFree: FreeRect[] = [];
    for (const free of freeRects) {
      if (!rectsIntersect(free, placed)) {
        nextFree.push(free);
        continue;
      }
      if (placed.x > free.x) {
        nextFree.push({ x: free.x, y: free.y, w: placed.x - free.x, h: free.h });
      }
      if (placed.x + placed.w < free.x + free.w) {
        nextFree.push({
          x: placed.x + placed.w,
          y: free.y,
          w: free.x + free.w - (placed.x + placed.w),
          h: free.h,
        });
      }
      if (placed.y > free.y) {
        nextFree.push({ x: free.x, y: free.y, w: free.w, h: placed.y - free.y });
      }
      if (placed.y + placed.h < free.y + free.h) {
        nextFree.push({
          x: free.x,
          y: placed.y + placed.h,
          w: free.w,
          h: free.y + free.h - (placed.y + placed.h),
        });
      }
    }

    // Prune redundant contained free rectangles
    const pruned: FreeRect[] = [];
    for (let i = 0; i < nextFree.length; i++) {
      const candidate = nextFree[i];
      if (candidate === undefined) continue;
      let dominated = false;
      for (let j = 0; j < nextFree.length; j++) {
        if (i === j) continue;
        const other = nextFree[j];
        if (other === undefined) continue;
        if (isContainedIn(candidate, other)) {
          // Break exact equality ties deterministically by index
          if (
            candidate.x === other.x &&
            candidate.y === other.y &&
            candidate.w === other.w &&
            candidate.h === other.h &&
            i < j
          ) {
            continue;
          }
          dominated = true;
          break;
        }
      }
      if (!dominated) {
        pruned.push(candidate);
      }
    }
    freeRects = pruned;
  }

  return placements;
}

/**
 * Deterministic MaxRects (Best Short Side Fit) bin packer that grows candidate
 * near-square bounds up to `maxBinWidth x maxBinHeight` for compact 2D atlases.
 */
export function packMaxRectsBssf(
  items: readonly PackRectInput[],
  maxBinWidth: number,
  maxBinHeight: number,
): PackedRectPlacement[] | null {
  if (items.length === 0) return [];

  const sorted = [...items].sort((a, b) => {
    const areaDiff = b.width * b.height - a.width * a.height;
    if (areaDiff !== 0) return areaDiff;
    const maxSideDiff = Math.max(b.width, b.height) - Math.max(a.width, a.height);
    if (maxSideDiff !== 0) return maxSideDiff;
    return a.id.localeCompare(b.id);
  });

  let maxItemW = 1;
  let maxItemH = 1;
  let totalArea = 0;
  for (const item of sorted) {
    if (item.width > maxBinWidth || item.height > maxBinHeight) {
      return null;
    }
    if (item.width > maxItemW) maxItemW = item.width;
    if (item.height > maxItemH) maxItemH = item.height;
    totalArea += item.width * item.height;
  }

  const idealSide = Math.ceil(Math.sqrt(totalArea * 1.05));
  let candW = Math.min(maxBinWidth, Math.max(maxItemW, idealSide));
  let candH = Math.min(maxBinHeight, Math.max(maxItemH, idealSide));

  for (let step = 0; step < 32; step++) {
    const attempt = tryMaxRectsBssfSingleBin(sorted, candW, candH);
    if (attempt !== null) {
      return attempt;
    }
    if (candW >= maxBinWidth && candH >= maxBinHeight) {
      break;
    }
    candW = Math.min(maxBinWidth, Math.max(candW + 16, Math.ceil(candW * 1.25)));
    candH = Math.min(maxBinHeight, Math.max(candH + 16, Math.ceil(candH * 1.25)));
  }

  return null;
}

interface AlphaBounds {
  x: number;
  y: number;
  w: number;
  h: number;
  empty: boolean;
  trimmed: boolean;
}

function computeAlphaBounds(
  rgba: Uint8Array,
  imgWidth: number,
  regionX: number,
  regionY: number,
  regionW: number,
  regionH: number,
): AlphaBounds {
  let minX = regionW;
  let minY = regionH;
  let maxX = -1;
  let maxY = -1;

  for (let ly = 0; ly < regionH; ly++) {
    const rowBase = (regionY + ly) * imgWidth;
    for (let lx = 0; lx < regionW; lx++) {
      const alpha = rgba[(rowBase + regionX + lx) * 4 + 3] ?? 0;
      if (alpha > 0) {
        if (lx < minX) minX = lx;
        if (ly < minY) minY = ly;
        if (lx > maxX) maxX = lx;
        if (ly > maxY) maxY = ly;
      }
    }
  }

  if (maxX < minX || maxY < minY) {
    return {
      x: 0,
      y: 0,
      w: 1,
      h: 1,
      empty: true,
      trimmed: regionW > 1 || regionH > 1,
    };
  }

  const w = maxX - minX + 1;
  const h = maxY - minY + 1;
  return {
    x: minX,
    y: minY,
    w,
    h,
    empty: false,
    trimmed: minX > 0 || minY > 0 || w < regionW || h < regionH,
  };
}

function inferAnimationGroup(frameName: string, explicitTag: string | undefined): string {
  if (explicitTag !== undefined && explicitTag.trim().length > 0) {
    return explicitTag.trim();
  }
  const match = /^(.+?)[_-]?\d+$/.exec(frameName);
  const prefix = match?.[1]?.trim();
  return prefix !== undefined && prefix.length > 0 ? prefix : 'default';
}

interface GodotSpriteFrameSpec {
  name: string;
  animGroup: string;
  regionX: number;
  regionY: number;
  regionW: number;
  regionH: number;
  trimX: number;
  trimY: number;
  sourceW: number;
  sourceH: number;
  trimmed: boolean;
}

function buildGodotSpriteFramesTres(
  atlasResPath: string,
  frames: readonly GodotSpriteFrameSpec[],
  fps: number,
): string {
  const animGroups = new Map<string, Array<{ subId: string; frame: GodotSpriteFrameSpec }>>();
  const subLines: string[] = [];

  frames.forEach((f, idx) => {
    const subId = `AtlasTexture_${sanitizeIdentifier(f.name, 'frame')}_${idx}`;
    subLines.push(`[sub_resource type="AtlasTexture" id="${subId}"]`);
    subLines.push('atlas = ExtResource("1_atlas")');
    subLines.push(`region = Rect2(${f.regionX}, ${f.regionY}, ${f.regionW}, ${f.regionH})`);
    if (f.trimmed) {
      const marginW = f.sourceW - f.regionW;
      const marginH = f.sourceH - f.regionH;
      subLines.push(`margin = Rect2(${f.trimX}, ${f.trimY}, ${marginW}, ${marginH})`);
    }
    subLines.push('');

    const groupName = f.animGroup;
    const existing = animGroups.get(groupName);
    if (existing !== undefined) {
      existing.push({ subId, frame: f });
    } else {
      animGroups.set(groupName, [{ subId, frame: f }]);
    }
  });

  const sortedAnimNames = [...animGroups.keys()].sort((a, b) => a.localeCompare(b));
  const animBlocks: string[] = [];
  for (const animName of sortedAnimNames) {
    const entries = animGroups.get(animName) ?? [];
    entries.sort((a, b) => a.frame.name.localeCompare(b.frame.name, undefined, { numeric: true }));
    const frameEntries = entries.map(
      (entry) => `{\n"duration": 1.0,\n"texture": SubResource("${entry.subId}")\n}`,
    );
    animBlocks.push(
      `{\n"frames": [${frameEntries.join(', ')}],\n"loop": true,\n"name": &"${escapeGodotString(animName)}",\n"speed": ${fps.toFixed(1)}\n}`,
    );
  }

  const loadSteps = 1 + frames.length;
  const header = [
    `[gd_resource type="SpriteFrames" load_steps=${loadSteps} format=3]`,
    '',
    `[ext_resource type="Texture2D" path="${atlasResPath}" id="1_atlas"]`,
    '',
  ];

  const resourceSection = ['[resource]', `animations = [${animBlocks.join(', ')}]`, ''];
  return [...header, ...subLines, ...resourceSection].join('\n');
}

const nineSliceSchema = z.strictObject({
  left: z.number().int().min(0).max(2048),
  top: z.number().int().min(0).max(2048),
  right: z.number().int().min(0).max(2048),
  bottom: z.number().int().min(0).max(2048),
});

const spriteInputItemSchema = z.strictObject({
  path: z.string().min(1).max(1024),
  name: z.string().min(1).max(128).optional(),
  tag: z.string().min(1).max(128).optional(),
});

const spriteAtlasPackInputSchema = z.strictObject({
  action: z.enum(['pack_atlas', 'slice_sheet']),
  // pack_atlas parameters
  inputs: z.array(spriteInputItemSchema).min(1).max(1024).optional(),
  outputPngPath: z.string().min(1).max(1024).optional(),
  outputJsonPath: z.string().min(1).max(1024).optional(),
  godotTresPath: z.string().min(1).max(1024).optional(),
  padding: z.number().int().min(0).max(64).optional(),
  extrude: z.number().int().min(0).max(32).optional(),
  trimAlpha: z.boolean().optional(),
  maxSize: z.number().int().min(16).max(4096).optional(),
  nineSlice: nineSliceSchema.optional(),
  fps: z.number().min(0.1).max(240).optional(),
  returnPreviewImage: z.boolean().optional(),
  // slice_sheet parameters
  inputPngPath: z.string().min(1).max(1024).optional(),
  frameWidth: z.number().int().min(1).max(4096).optional(),
  frameHeight: z.number().int().min(1).max(4096).optional(),
  outputDir: z.string().min(1).max(1024).optional(),
  prefix: z.string().min(1).max(128).optional(),
});

// ---------------------------------------------------------------------------
// Tool 2: pbr_map_from_image (2.5D Normal, Roughness, Cavity AO, Height + Godot)
// ---------------------------------------------------------------------------

export type PbrMapKind = 'normal' | 'roughness' | 'ao' | 'height';

export interface PbrGeneratedMaps {
  width: number;
  height: number;
  normal?: Uint8Array;
  roughness?: Uint8Array;
  ao?: Uint8Array;
  heightMap?: Uint8Array;
}

export function generatePbrMapsFromRgba(
  width: number,
  height: number,
  rgba: Uint8Array,
  options: {
    strength: number;
    yAxis: 'opengl' | 'directx';
    maps: ReadonlySet<PbrMapKind>;
  },
): PbrGeneratedMaps {
  const pixelCount = width * height;
  const lumField = new Float32Array(pixelCount);
  const alphaMask = new Uint8Array(pixelCount);

  for (let i = 0; i < pixelCount; i++) {
    const p4 = i * 4;
    const r = (rgba[p4] ?? 0) / 255;
    const g = (rgba[p4 + 1] ?? 0) / 255;
    const b = (rgba[p4 + 2] ?? 0) / 255;
    const aByte = rgba[p4 + 3] ?? 0;
    alphaMask[i] = aByte;
    const aNorm = aByte / 255;
    lumField[i] = (0.2126 * r + 0.7152 * g + 0.0722 * b) * aNorm;
  }

  const sampleHeight = (x: number, y: number): number => {
    const cx = x < 0 ? 0 : x >= width ? width - 1 : x;
    const cy = y < 0 ? 0 : y >= height ? height - 1 : y;
    return lumField[cy * width + cx] ?? 0;
  };

  const result: PbrGeneratedMaps = { width, height };

  if (options.maps.has('height')) {
    const heightRgba = new Uint8Array(pixelCount * 4);
    for (let i = 0; i < pixelCount; i++) {
      const hByte = clampByte((lumField[i] ?? 0) * 255);
      const aByte = alphaMask[i] ?? 0;
      const o = i * 4;
      heightRgba[o] = hByte;
      heightRgba[o + 1] = hByte;
      heightRgba[o + 2] = hByte;
      heightRgba[o + 3] = aByte;
    }
    result.heightMap = heightRgba;
  }

  if (options.maps.has('normal')) {
    const normalRgba = new Uint8Array(pixelCount * 4);
    const ySign = options.yAxis === 'directx' ? -1 : 1;
    const strength = options.strength;

    const sobelAtStep = (x: number, y: number, step: number): readonly [number, number] => {
      const tl = sampleHeight(x - step, y - step);
      const tc = sampleHeight(x, y - step);
      const tr = sampleHeight(x + step, y - step);
      const ml = sampleHeight(x - step, y);
      const mr = sampleHeight(x + step, y);
      const bl = sampleHeight(x - step, y + step);
      const bc = sampleHeight(x, y + step);
      const br = sampleHeight(x + step, y + step);

      const gx = (tr + 2 * mr + br - (tl + 2 * ml + bl)) / 8;
      const gy = (bl + 2 * bc + br - (tl + 2 * tc + tr)) / 8;
      return [gx, gy];
    };

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        const outOff = idx * 4;
        const aByte = alphaMask[idx] ?? 0;
        if (aByte === 0) {
          normalRgba[outOff] = 128;
          normalRgba[outOff + 1] = 128;
          normalRgba[outOff + 2] = 255;
          normalRgba[outOff + 3] = 0;
          continue;
        }

        // Scharr 3x3 fine-detail rotational-symmetry gradient
        const tl = sampleHeight(x - 1, y - 1);
        const tc = sampleHeight(x, y - 1);
        const tr = sampleHeight(x + 1, y - 1);
        const ml = sampleHeight(x - 1, y);
        const mr = sampleHeight(x + 1, y);
        const bl = sampleHeight(x - 1, y + 1);
        const bc = sampleHeight(x, y + 1);
        const br = sampleHeight(x + 1, y + 1);

        const scharrX = (3 * tr + 10 * mr + 3 * br - (3 * tl + 10 * ml + 3 * bl)) / 32;
        const scharrY = (3 * bl + 10 * bc + 3 * br - (3 * tl + 10 * tc + 3 * tr)) / 32;

        // Multi-scale Sobel blend for smooth 2.5D bevel volume
        const [s2x, s2y] = sobelAtStep(x, y, 2);
        const [s4x, s4y] = sobelAtStep(x, y, 4);

        const dhdX = 0.65 * scharrX + 0.25 * s2x + 0.1 * s4x;
        const dhdYDown = 0.65 * scharrY + 0.25 * s2y + 0.1 * s4y;

        // Surface normal from heightfield z = h(x, y_down):
        // OpenGL (+X right, +Y up): nx = -dh/dx, ny = +dh/dy_down
        // DirectX (+X right, +Y down): ny = -ny_opengl
        const nx = -dhdX * strength * 2.0;
        const ny = dhdYDown * strength * 2.0 * ySign;
        const nz = 1.0;
        const invLen = 1.0 / Math.hypot(nx, ny, nz);

        normalRgba[outOff] = clampByte((nx * invLen * 0.5 + 0.5) * 255);
        normalRgba[outOff + 1] = clampByte((ny * invLen * 0.5 + 0.5) * 255);
        normalRgba[outOff + 2] = clampByte((nz * invLen * 0.5 + 0.5) * 255);
        normalRgba[outOff + 3] = aByte;
      }
    }
    result.normal = normalRgba;
  }

  if (options.maps.has('roughness') || options.maps.has('ao')) {
    // Build O(W*H) summed-area tables (Float64Array prevents precision loss on variance)
    const satW = width + 1;
    const satH = height + 1;
    const sumTable = new Float64Array(satW * satH);
    const sumSqTable = new Float64Array(satW * satH);

    for (let y = 1; y <= height; y++) {
      let rowSum = 0;
      let rowSumSq = 0;
      for (let x = 1; x <= width; x++) {
        const v = lumField[(y - 1) * width + (x - 1)] ?? 0;
        rowSum += v;
        rowSumSq += v * v;
        const idx = y * satW + x;
        const aboveIdx = (y - 1) * satW + x;
        sumTable[idx] = (sumTable[aboveIdx] ?? 0) + rowSum;
        sumSqTable[idx] = (sumSqTable[aboveIdx] ?? 0) + rowSumSq;
      }
    }

    const boxStats = (
      cx: number,
      cy: number,
      radius: number,
    ): { mean: number; variance: number } => {
      const x0 = Math.max(0, cx - radius);
      const y0 = Math.max(0, cy - radius);
      const x1 = Math.min(width - 1, cx + radius);
      const y1 = Math.min(height - 1, cy + radius);
      const count = (x1 - x0 + 1) * (y1 - y0 + 1);

      const br = (y1 + 1) * satW + (x1 + 1);
      const bl = (y1 + 1) * satW + x0;
      const tr = y0 * satW + (x1 + 1);
      const tl = y0 * satW + x0;

      const s1 =
        (sumTable[br] ?? 0) - (sumTable[bl] ?? 0) - (sumTable[tr] ?? 0) + (sumTable[tl] ?? 0);
      const s2 =
        (sumSqTable[br] ?? 0) -
        (sumSqTable[bl] ?? 0) -
        (sumSqTable[tr] ?? 0) +
        (sumSqTable[tl] ?? 0);

      const mean = s1 / count;
      const variance = Math.max(0, s2 / count - mean * mean);
      return { mean, variance };
    };

    if (options.maps.has('roughness')) {
      const roughRgba = new Uint8Array(pixelCount * 4);
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const idx = y * width + x;
          const o = idx * 4;
          const aByte = alphaMask[idx] ?? 0;
          if (aByte === 0) {
            roughRgba[o] = 128;
            roughRgba[o + 1] = 128;
            roughRgba[o + 2] = 128;
            roughRgba[o + 3] = 0;
            continue;
          }
          const { variance } = boxStats(x, y, 2);
          const stdDev = Math.sqrt(variance);
          const lum = lumField[idx] ?? 0;
          const rough = clamp01(0.24 + Math.min(1, stdDev * 3.2) * 0.72 - lum * 0.08);
          const rByte = clampByte(rough * 255);
          roughRgba[o] = rByte;
          roughRgba[o + 1] = rByte;
          roughRgba[o + 2] = rByte;
          roughRgba[o + 3] = aByte;
        }
      }
      result.roughness = roughRgba;
    }

    if (options.maps.has('ao')) {
      const aoRgba = new Uint8Array(pixelCount * 4);
      const aoScale = Math.min(4.5, 1.4 + options.strength * 0.55);
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const idx = y * width + x;
          const o = idx * 4;
          const aByte = alphaMask[idx] ?? 0;
          if (aByte === 0) {
            aoRgba[o] = 255;
            aoRgba[o + 1] = 255;
            aoRgba[o + 2] = 255;
            aoRgba[o + 3] = 0;
            continue;
          }
          const h = lumField[idx] ?? 0;
          const m1 = boxStats(x, y, 2).mean;
          const m2 = boxStats(x, y, 5).mean;
          const m3 = boxStats(x, y, 10).mean;

          const cav1 = Math.max(0, m1 - h);
          const cav2 = Math.max(0, m2 - h);
          const cav3 = Math.max(0, m3 - h);
          const cavity = 0.5 * cav1 + 0.3 * cav2 + 0.2 * cav3;

          const aoVal = clamp01(1.0 - cavity * aoScale);
          const aoByte = clampByte(aoVal * 255);
          aoRgba[o] = aoByte;
          aoRgba[o + 1] = aoByte;
          aoRgba[o + 2] = aoByte;
          aoRgba[o + 3] = aByte;
        }
      }
      result.ao = aoRgba;
    }
  }

  return result;
}

function buildGodotCanvasTextureTres(paths: {
  diffuseResPath: string;
  normalResPath?: string;
  specularResPath?: string;
}): string {
  const extLines: string[] = [
    `[ext_resource type="Texture2D" path="${paths.diffuseResPath}" id="1_diffuse"]`,
  ];
  const resProps: string[] = ['diffuse_texture = ExtResource("1_diffuse")'];
  let stepCount = 2; // 1 for diffuse + 1 for resource itself

  if (paths.normalResPath !== undefined) {
    extLines.push(`[ext_resource type="Texture2D" path="${paths.normalResPath}" id="2_normal"]`);
    resProps.push('normal_texture = ExtResource("2_normal")');
    stepCount++;
  }
  if (paths.specularResPath !== undefined) {
    extLines.push(
      `[ext_resource type="Texture2D" path="${paths.specularResPath}" id="3_specular"]`,
    );
    resProps.push('specular_texture = ExtResource("3_specular")');
    resProps.push('specular_shininess = 0.5');
    stepCount++;
  }

  return [
    `[gd_resource type="CanvasTexture" load_steps=${stepCount} format=3]`,
    '',
    ...extLines,
    '',
    '[resource]',
    ...resProps,
    '',
  ].join('\n');
}

const pbrMapInputSchema = z.strictObject({
  inputPngPath: z.string().min(1).max(1024),
  outputDir: z.string().min(1).max(1024).optional(),
  strength: z.number().min(0.05).max(32).optional(),
  yAxis: z.enum(['opengl', 'directx']).optional(),
  maps: z.array(z.enum(['normal', 'roughness', 'ao', 'height'])).min(1).max(4).optional(),
  godotCanvasTexturePath: z.string().min(1).max(1024).optional(),
  returnPreviewImage: z.boolean().optional(),
});

// ---------------------------------------------------------------------------
// Tool 3: ldtk_level_edit (LDtk v1.5.3 Inspector, Editor, WFC/BSP/Caves + A*)
// ---------------------------------------------------------------------------

interface LdtkIntGridValueDef {
  value: number;
  identifier: string;
  color: string;
}

interface LdtkLayerDef {
  __type: 'IntGrid' | 'Entities';
  identifier: string;
  type: 'IntGrid' | 'Entities';
  uid: number;
  gridSize: number;
  displayOpacity: number;
  intGridValues: LdtkIntGridValueDef[];
}

interface LdtkEntityDef {
  identifier: string;
  uid: number;
  width: number;
  height: number;
  color: string;
  pivotX: number;
  pivotY: number;
  fieldDefs: unknown[];
}

interface LdtkFieldInstance {
  __identifier: string;
  __type: string;
  __value: string | number | boolean | null;
  defUid: number;
}

interface LdtkEntityInstance {
  __identifier: string;
  __grid: [number, number];
  __pivot: [number, number];
  __tags: string[];
  iid: string;
  width: number;
  height: number;
  defUid: number;
  px: [number, number];
  fieldInstances: LdtkFieldInstance[];
}

interface LdtkLayerInstance {
  __identifier: string;
  __type: 'IntGrid' | 'Entities';
  __cWid: number;
  __cHei: number;
  __gridSize: number;
  __opacity: number;
  __pxTotalOffsetX: number;
  __pxTotalOffsetY: number;
  iid: string;
  levelId: number;
  layerDefUid: number;
  pxOffsetX: number;
  pxOffsetY: number;
  visible: boolean;
  intGridCsv: number[];
  autoLayerTiles: unknown[];
  gridTiles: unknown[];
  entityInstances: LdtkEntityInstance[];
}

interface LdtkLevel {
  identifier: string;
  iid: string;
  uid: number;
  worldX: number;
  worldY: number;
  worldDepth: number;
  pxWid: number;
  pxHei: number;
  __bgColor: string;
  bgColor: string | null;
  fieldInstances: unknown[];
  layerInstances: LdtkLayerInstance[];
  __neighbours: unknown[];
}

interface LdtkProject {
  __header__: {
    fileType: string;
    app: string;
    doc: string;
    schema: string;
    appAuthor: string;
    appVersion: string;
    url: string;
  };
  iid: string;
  jsonVersion: string;
  appBuildId: number;
  nextUid: number;
  identifierStyle: string;
  worldLayout: string;
  worldGridWidth: number;
  worldGridHeight: number;
  defaultGridSize: number;
  defaultLevelBgColor: string;
  bgColor: string;
  defs: {
    layers: LdtkLayerDef[];
    entities: LdtkEntityDef[];
    tilesets: unknown[];
    enums: unknown[];
    externalEnums: unknown[];
    levelFields: unknown[];
  };
  levels: LdtkLevel[];
  worlds: unknown[];
}

const UUID_V4_LIKE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function deterministicUuid(namespaceKey: string): string {
  const hash = createHash('sha256').update(namespaceKey).digest();
  const b = Buffer.from(hash.subarray(0, 16));
  b[6] = ((b[6] ?? 0) & 0x0f) | 0x40; // version 4
  b[8] = ((b[8] ?? 0) & 0x3f) | 0x80; // RFC 4122 variant
  const hex = b.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function hashSeedToUint32(seed: number | string): number {
  if (typeof seed === 'number' && Number.isFinite(seed)) {
    return (Math.trunc(seed) >>> 0) || 0x9e3779b9;
  }
  const digest = createHash('sha256').update(String(seed)).digest();
  return digest.readUInt32LE(0) || 0x9e3779b9;
}

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function createDefaultLdtkProject(gridSize: number, projectSeedKey: string): LdtkProject {
  return {
    __header__: {
      fileType: 'LDtk Project JSON',
      app: 'LDtk',
      doc: 'https://ldtk.io/json',
      schema: 'https://ldtk.io/files/JSON_SCHEMA.json',
      appAuthor: 'Sebastien "deepnight" Benard',
      appVersion: '1.5.3',
      url: 'https://ldtk.io',
    },
    iid: deterministicUuid(`ldtk-project:${projectSeedKey}`),
    jsonVersion: '1.5.3',
    appBuildId: 473703,
    nextUid: 20,
    identifierStyle: 'Capitalize',
    worldLayout: 'Free',
    worldGridWidth: 32 * gridSize,
    worldGridHeight: 20 * gridSize,
    defaultGridSize: gridSize,
    defaultLevelBgColor: '#1E2229',
    bgColor: '#1E2229',
    defs: {
      layers: [
        {
          __type: 'Entities',
          identifier: 'Entities',
          type: 'Entities',
          uid: 2,
          gridSize,
          displayOpacity: 1,
          intGridValues: [],
        },
        {
          __type: 'IntGrid',
          identifier: 'Collisions',
          type: 'IntGrid',
          uid: 1,
          gridSize,
          displayOpacity: 1,
          intGridValues: [
            { value: 1, identifier: 'wall', color: '#4A5568' },
            { value: 2, identifier: 'water', color: '#3182CE' },
            { value: 3, identifier: 'platform', color: '#D69E2E' },
          ],
        },
      ],
      entities: [
        {
          identifier: 'PlayerSpawn',
          uid: 10,
          width: gridSize,
          height: gridSize,
          color: '#38A169',
          pivotX: 0.5,
          pivotY: 1,
          fieldDefs: [],
        },
        {
          identifier: 'LevelExit',
          uid: 11,
          width: gridSize,
          height: gridSize,
          color: '#00B5D8',
          pivotX: 0.5,
          pivotY: 1,
          fieldDefs: [],
        },
        {
          identifier: 'Enemy',
          uid: 12,
          width: gridSize,
          height: gridSize,
          color: '#E53E3E',
          pivotX: 0.5,
          pivotY: 1,
          fieldDefs: [],
        },
        {
          identifier: 'Chest',
          uid: 13,
          width: gridSize,
          height: gridSize,
          color: '#ECC94B',
          pivotX: 0.5,
          pivotY: 1,
          fieldDefs: [],
        },
      ],
      tilesets: [],
      enums: [],
      externalEnums: [],
      levelFields: [],
    },
    levels: [],
    worlds: [],
  };
}

function ensureEntityDef(project: LdtkProject, identifier: string, gridSize: number): number {
  const existing = project.defs.entities.find((e) => e.identifier === identifier);
  if (existing !== undefined) {
    return existing.uid;
  }
  const uid = project.nextUid++;
  project.defs.entities.push({
    identifier,
    uid,
    width: gridSize,
    height: gridSize,
    color: '#9F7AEA',
    pivotX: 0.5,
    pivotY: 1,
    fieldDefs: [],
  });
  return uid;
}

function inferLdtkFieldType(val: string | number | boolean | null): string {
  if (typeof val === 'boolean') return 'Bool';
  if (typeof val === 'number') return Number.isInteger(val) ? 'Int' : 'Float';
  return 'String';
}

export interface GridPoint {
  x: number;
  y: number;
}

export interface PlayabilityResult {
  reachable: boolean;
  shortestPathSteps: number;
  path: GridPoint[];
}

function isWalkableCell(intGrid: readonly number[], cols: number, rows: number, x: number, y: number): boolean {
  if (x < 0 || y < 0 || x >= cols || y >= rows) return false;
  const val = intGrid[y * cols + x] ?? 1;
  return val === 0 || val === 3;
}

/**
 * Exact 4-neighbor A* / BFS shortest-path solver on an LDtk `Collisions` IntGrid
 * (`0` = empty floor, `3` = platform are walkable; `1` = wall, `2` = water are impassable).
 */
export function validateDungeonPlayabilityAStar(
  intGrid: readonly number[],
  cols: number,
  rows: number,
  start: GridPoint,
  goal: GridPoint,
): PlayabilityResult {
  if (
    !isWalkableCell(intGrid, cols, rows, start.x, start.y) ||
    !isWalkableCell(intGrid, cols, rows, goal.x, goal.y)
  ) {
    return { reachable: false, shortestPathSteps: 0, path: [] };
  }

  const total = cols * rows;
  const gScore = new Int32Array(total).fill(0x3fffffff);
  const parent = new Int32Array(total).fill(-1);
  const closed = new Uint8Array(total);

  const startIdx = start.y * cols + start.x;
  const goalIdx = goal.y * cols + goal.x;
  gScore[startIdx] = 0;

  // Binary min-heap keyed by f = g + Manhattan(curr, goal)
  const heapNodes: number[] = [startIdx];
  const heapF: number[] = [Math.abs(start.x - goal.x) + Math.abs(start.y - goal.y)];

  const heapPush = (node: number, fVal: number): void => {
    let i = heapNodes.length;
    heapNodes.push(node);
    heapF.push(fVal);
    while (i > 0) {
      const p = (i - 1) >>> 1;
      if ((heapF[p] ?? 0) <= fVal) break;
      heapNodes[i] = heapNodes[p] ?? 0;
      heapF[i] = heapF[p] ?? 0;
      i = p;
    }
    heapNodes[i] = node;
    heapF[i] = fVal;
  };

  const heapPop = (): number | undefined => {
    if (heapNodes.length === 0) return undefined;
    const top = heapNodes[0];
    const lastNode = heapNodes.pop() ?? 0;
    const lastF = heapF.pop() ?? 0;
    if (heapNodes.length > 0) {
      let i = 0;
      const n = heapNodes.length;
      while (true) {
        const l = i * 2 + 1;
        const r = l + 1;
        let smallest = i;
        let smallestF = lastF;
        if (l < n && (heapF[l] ?? 0) < smallestF) {
          smallest = l;
          smallestF = heapF[l] ?? 0;
        }
        if (r < n && (heapF[r] ?? 0) < smallestF) {
          smallest = r;
        }
        if (smallest === i) break;
        heapNodes[i] = heapNodes[smallest] ?? 0;
        heapF[i] = heapF[smallest] ?? 0;
        i = smallest;
      }
      heapNodes[i] = lastNode;
      heapF[i] = lastF;
    }
    return top;
  };

  const dirs = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ] as const;

  while (heapNodes.length > 0) {
    const cur = heapPop();
    if (cur === undefined) break;
    if ((closed[cur] ?? 0) === 1) continue;
    closed[cur] = 1;

    if (cur === goalIdx) {
      const revPath: GridPoint[] = [];
      let trace = goalIdx;
      while (trace !== -1) {
        revPath.push({ x: trace % cols, y: Math.floor(trace / cols) });
        if (trace === startIdx) break;
        trace = parent[trace] ?? -1;
      }
      revPath.reverse();
      return {
        reachable: true,
        shortestPathSteps: Math.max(0, revPath.length - 1),
        path: revPath,
      };
    }

    const cx = cur % cols;
    const cy = Math.floor(cur / cols);
    const nextG = (gScore[cur] ?? 0) + 1;

    for (const [dx, dy] of dirs) {
      const nx = cx + dx;
      const ny = cy + dy;
      if (!isWalkableCell(intGrid, cols, rows, nx, ny)) continue;
      const nIdx = ny * cols + nx;
      if ((closed[nIdx] ?? 0) === 1) continue;
      if (nextG < (gScore[nIdx] ?? 0x3fffffff)) {
        gScore[nIdx] = nextG;
        parent[nIdx] = cur;
        const h = Math.abs(nx - goal.x) + Math.abs(ny - goal.y);
        heapPush(nIdx, nextG + h);
      }
    }
  }

  return { reachable: false, shortestPathSteps: 0, path: [] };
}

function carveWalkableCorridor(
  grid: number[],
  cols: number,
  rows: number,
  from: GridPoint,
  to: GridPoint,
): void {
  const stepTile = (x: number, y: number): void => {
    if (x < 1 || y < 1 || x >= cols - 1 || y >= rows - 1) return;
    const idx = y * cols + x;
    const cur = grid[idx] ?? 1;
    if (cur === 2) {
      grid[idx] = 3; // Place walkable bridge/platform across water!
    } else if (cur !== 3) {
      grid[idx] = 0;
    }
  };

  let cx = from.x;
  let cy = from.y;
  stepTile(cx, cy);
  while (cx !== to.x) {
    cx += cx < to.x ? 1 : -1;
    stepTile(cx, cy);
  }
  while (cy !== to.y) {
    cy += cy < to.y ? 1 : -1;
    stepTile(cx, cy);
  }
}

interface BspLeaf {
  x: number;
  y: number;
  w: number;
  h: number;
  room?: { x: number; y: number; w: number; h: number };
}

function generateBspRoomsGrid(cols: number, rows: number, rng: () => number): number[] {
  const grid = new Array<number>(cols * rows).fill(1);

  const splitLeaf = (leaf: BspLeaf, depth: number): BspLeaf[] => {
    if (depth >= 4 || (leaf.w < 12 && leaf.h < 12)) {
      return [leaf];
    }
    const splitHoriz =
      leaf.w > leaf.h * 1.25 ? false : leaf.h > leaf.w * 1.25 ? true : rng() < 0.5;
    const maxDim = splitHoriz ? leaf.h : leaf.w;
    if (maxDim < 12) return [leaf];

    const minSplit = 5;
    const splitOffset = minSplit + Math.floor(rng() * (maxDim - minSplit * 2 + 1));
    if (splitHoriz) {
      return [
        ...splitLeaf({ x: leaf.x, y: leaf.y, w: leaf.w, h: splitOffset }, depth + 1),
        ...splitLeaf(
          { x: leaf.x, y: leaf.y + splitOffset, w: leaf.w, h: leaf.h - splitOffset },
          depth + 1,
        ),
      ];
    }
    return [
      ...splitLeaf({ x: leaf.x, y: leaf.y, w: splitOffset, h: leaf.h }, depth + 1),
      ...splitLeaf(
        { x: leaf.x + splitOffset, y: leaf.y, w: leaf.w - splitOffset, h: leaf.h },
        depth + 1,
      ),
    ];
  };

  const leaves = splitLeaf({ x: 1, y: 1, w: cols - 2, h: rows - 2 }, 0);
  const centers: GridPoint[] = [];

  for (const leaf of leaves) {
    const rw = Math.max(3, Math.min(leaf.w - 2, 3 + Math.floor(rng() * Math.max(1, leaf.w - 4))));
    const rh = Math.max(3, Math.min(leaf.h - 2, 3 + Math.floor(rng() * Math.max(1, leaf.h - 4))));
    const rx = leaf.x + 1 + Math.floor(rng() * Math.max(1, leaf.w - rw - 1));
    const ry = leaf.y + 1 + Math.floor(rng() * Math.max(1, leaf.h - rh - 1));
    leaf.room = { x: rx, y: ry, w: rw, h: rh };

    for (let y = ry; y < ry + rh; y++) {
      for (let x = rx; x < rx + rw; x++) {
        if (x >= 1 && x < cols - 1 && y >= 1 && y < rows - 1) {
          grid[y * cols + x] = 0;
        }
      }
    }

    // Optional decorative water moat + platform bridge inside large rooms
    if (rw >= 6 && rh >= 6 && rng() < 0.45) {
      const wx = rx + 2;
      const wy = ry + Math.floor(rh / 2);
      grid[wy * cols + wx] = 2;
      grid[wy * cols + wx + 1] = 3;
    }

    centers.push({
      x: Math.min(cols - 2, Math.max(1, Math.floor(rx + rw / 2))),
      y: Math.min(rows - 2, Math.max(1, Math.floor(ry + rh / 2))),
    });
  }

  for (let i = 1; i < centers.length; i++) {
    const prev = centers[i - 1];
    const curr = centers[i];
    if (prev !== undefined && curr !== undefined) {
      carveWalkableCorridor(grid, cols, rows, prev, curr);
    }
  }

  return grid;
}

function generateCellularCavesGrid(cols: number, rows: number, rng: () => number): number[] {
  let grid = new Array<number>(cols * rows).fill(1);

  for (let y = 1; y < rows - 1; y++) {
    for (let x = 1; x < cols - 1; x++) {
      grid[y * cols + x] = rng() < 0.43 ? 1 : 0;
    }
  }

  for (let step = 0; step < 5; step++) {
    const next = new Array<number>(cols * rows).fill(1);
    for (let y = 1; y < rows - 1; y++) {
      for (let x = 1; x < cols - 1; x++) {
        let walls = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            if ((grid[(y + dy) * cols + (x + dx)] ?? 1) === 1) {
              walls++;
            }
          }
        }
        const cur = grid[y * cols + x] ?? 1;
        next[y * cols + x] = cur === 1 ? (walls >= 4 ? 1 : 0) : walls >= 5 ? 1 : 0;
      }
    }
    grid = next;
  }

  // Ensure central cavern exists if high-wall smooth collapsed tiny maps
  const midX = Math.floor(cols / 2);
  const midY = Math.floor(rows / 2);
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      const gx = Math.min(cols - 2, Math.max(1, midX + dx));
      const gy = Math.min(rows - 2, Math.max(1, midY + dy));
      grid[gy * cols + gx] = 0;
    }
  }

  // Connect disjoint floor components via flood-fill + corridors
  const compId = new Int32Array(cols * rows).fill(-1);
  const compReps: GridPoint[] = [];
  for (let y = 1; y < rows - 1; y++) {
    for (let x = 1; x < cols - 1; x++) {
      const startIdx = y * cols + x;
      if ((grid[startIdx] ?? 1) !== 0 || (compId[startIdx] ?? -1) !== -1) continue;
      const cid = compReps.length;
      compReps.push({ x, y });
      const stack: number[] = [startIdx];
      compId[startIdx] = cid;
      while (stack.length > 0) {
        const cur = stack.pop();
        if (cur === undefined) break;
        const cx = cur % cols;
        const cy = Math.floor(cur / cols);
        for (const [dx, dy] of [
          [1, 0],
          [-1, 0],
          [0, 1],
          [0, -1],
        ] as const) {
          const nx = cx + dx;
          const ny = cy + dy;
          if (nx < 1 || ny < 1 || nx >= cols - 1 || ny >= rows - 1) continue;
          const nIdx = ny * cols + nx;
          if ((grid[nIdx] ?? 1) === 0 && (compId[nIdx] ?? -1) === -1) {
            compId[nIdx] = cid;
            stack.push(nIdx);
          }
        }
      }
    }
  }

  for (let i = 1; i < compReps.length; i++) {
    const a = compReps[i - 1];
    const b = compReps[i];
    if (a !== undefined && b !== undefined) {
      carveWalkableCorridor(grid, cols, rows, a, b);
    }
  }

  // Add subtle cavern pools along wall alcoves
  for (let y = 2; y < rows - 2; y++) {
    for (let x = 2; x < cols - 2; x++) {
      const idx = y * cols + x;
      if ((grid[idx] ?? 1) === 1 && (grid[idx - cols] ?? 1) === 0 && rng() < 0.06) {
        grid[idx] = 2;
      }
    }
  }

  return grid;
}

interface WfcMacroTile {
  n: 0 | 1;
  e: 0 | 1;
  s: 0 | 1;
  w: 0 | 1;
  weight: number;
  cells: readonly [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
}

const WFC_COMPLETE_TILESET: readonly WfcMacroTile[] = (() => {
  // Complete 2^4 = 16 socket bitmasks (plus chamber & water-bridge variants)
  // guaranteeing zero domain contradictions during AC-3 propagation.
  const list: WfcMacroTile[] = [];
  for (let mask = 0; mask < 16; mask++) {
    const n = ((mask >> 3) & 1) as 0 | 1;
    const e = ((mask >> 2) & 1) as 0 | 1;
    const s = ((mask >> 1) & 1) as 0 | 1;
    const w = (mask & 1) as 0 | 1;
    const openCount = n + e + s + w;
    const center = openCount > 0 ? 0 : 1;
    const weight =
      openCount === 0 ? 0.35 : openCount === 1 ? 0.7 : openCount === 2 ? 2.4 : openCount === 3 ? 2.8 : 2.2;

    list.push({
      n,
      e,
      s,
      w,
      weight,
      cells: [
        1,
        n === 1 ? 0 : 1,
        1,
        w === 1 ? 0 : 1,
        center,
        e === 1 ? 0 : 1,
        1,
        s === 1 ? 0 : 1,
        1,
      ],
    });
  }
  // Spacious open room variant for 4-way open socket
  list.push({
    n: 1,
    e: 1,
    s: 1,
    w: 1,
    weight: 2.0,
    cells: [0, 0, 0, 0, 0, 0, 0, 0, 0],
  });
  // Horizontal wooden platform bridge over water channel
  list.push({
    n: 0,
    e: 1,
    s: 0,
    w: 1,
    weight: 0.9,
    cells: [1, 2, 1, 3, 3, 3, 1, 2, 1],
  });
  return list;
})();

function generateWfcCorridorsGrid(cols: number, rows: number, rng: () => number): number[] {
  const grid = new Array<number>(cols * rows).fill(1);
  const macroCols = Math.max(2, Math.floor((cols - 2) / 3));
  const macroRows = Math.max(2, Math.floor((rows - 2) / 3));
  const macroTotal = macroCols * macroRows;
  const numTiles = WFC_COMPLETE_TILESET.length;

  const domains: boolean[][] = [];
  for (let my = 0; my < macroRows; my++) {
    for (let mx = 0; mx < macroCols; mx++) {
      const dom = new Array<boolean>(numTiles).fill(true);
      for (let t = 0; t < numTiles; t++) {
        const tile = WFC_COMPLETE_TILESET[t];
        if (tile === undefined) continue;
        if (my === 0 && tile.n === 1) dom[t] = false;
        if (my === macroRows - 1 && tile.s === 1) dom[t] = false;
        if (mx === 0 && tile.w === 1) dom[t] = false;
        if (mx === macroCols - 1 && tile.e === 1) dom[t] = false;
      }
      domains.push(dom);
    }
  }

  const countDomain = (dom: readonly boolean[]): number => {
    let c = 0;
    for (let i = 0; i < dom.length; i++) {
      if (dom[i]) c++;
    }
    return c;
  };

  const propagate = (seedCell: number): void => {
    const queue: number[] = [seedCell];
    while (queue.length > 0) {
      const cur = queue.shift();
      if (cur === undefined) break;
      const curDom = domains[cur];
      if (curDom === undefined) continue;

      const cx = cur % macroCols;
      const cy = Math.floor(cur / macroCols);

      let allowN0 = false;
      let allowN1 = false;
      let allowE0 = false;
      let allowE1 = false;
      let allowS0 = false;
      let allowS1 = false;
      let allowW0 = false;
      let allowW1 = false;

      for (let t = 0; t < numTiles; t++) {
        if (!curDom[t]) continue;
        const tile = WFC_COMPLETE_TILESET[t];
        if (tile === undefined) continue;
        if (tile.n === 0) allowN0 = true;
        else allowN1 = true;
        if (tile.e === 0) allowE0 = true;
        else allowE1 = true;
        if (tile.s === 0) allowS0 = true;
        else allowS1 = true;
        if (tile.w === 0) allowW0 = true;
        else allowW1 = true;
      }

      const constrainNeighbor = (
        nx: number,
        ny: number,
        allow0: boolean,
        allow1: boolean,
        side: 'n' | 'e' | 's' | 'w',
      ): void => {
        if (nx < 0 || ny < 0 || nx >= macroCols || ny >= macroRows) return;
        const nIdx = ny * macroCols + nx;
        const nDom = domains[nIdx];
        if (nDom === undefined) return;
        let changed = false;
        for (let t = 0; t < numTiles; t++) {
          if (!nDom[t]) continue;
          const tile = WFC_COMPLETE_TILESET[t];
          if (tile === undefined) continue;
          const sock = tile[side];
          if ((sock === 0 && !allow0) || (sock === 1 && !allow1)) {
            nDom[t] = false;
            changed = true;
          }
        }
        if (changed && !queue.includes(nIdx)) {
          queue.push(nIdx);
        }
      };

      constrainNeighbor(cx, cy - 1, allowN0, allowN1, 's');
      constrainNeighbor(cx + 1, cy, allowE0, allowE1, 'w');
      constrainNeighbor(cx, cy + 1, allowS0, allowS1, 'n');
      constrainNeighbor(cx - 1, cy, allowW0, allowW1, 'e');
    }
  };

  for (let i = 0; i < macroTotal; i++) {
    propagate(i);
  }

  // Minimum-entropy WFC collapse loop
  for (let step = 0; step < macroTotal; step++) {
    let bestIdx = -1;
    let bestEntropy = Number.POSITIVE_INFINITY;
    for (let i = 0; i < macroTotal; i++) {
      const dom = domains[i];
      if (dom === undefined) continue;
      const cnt = countDomain(dom);
      if (cnt > 1) {
        const jitter = cnt + rng() * 0.25;
        if (jitter < bestEntropy) {
          bestEntropy = jitter;
          bestIdx = i;
        }
      }
    }
    if (bestIdx === -1) break;

    const targetDom = domains[bestIdx];
    if (targetDom === undefined) break;

    let totalWeight = 0;
    for (let t = 0; t < numTiles; t++) {
      if (targetDom[t]) {
        totalWeight += WFC_COMPLETE_TILESET[t]?.weight ?? 1;
      }
    }

    let pick = rng() * totalWeight;
    let chosenTile = 0;
    for (let t = 0; t < numTiles; t++) {
      if (!targetDom[t]) continue;
      chosenTile = t;
      pick -= WFC_COMPLETE_TILESET[t]?.weight ?? 1;
      if (pick <= 0) break;
    }

    for (let t = 0; t < numTiles; t++) {
      targetDom[t] = t === chosenTile;
    }
    propagate(bestIdx);
  }

  // Stamp collapsed 3x3 macro-tiles onto the fine IntGrid
  for (let my = 0; my < macroRows; my++) {
    for (let mx = 0; mx < macroCols; mx++) {
      const dom = domains[my * macroCols + mx];
      let tileIdx = 0;
      if (dom !== undefined) {
        for (let t = 0; t < numTiles; t++) {
          if (dom[t]) {
            tileIdx = t;
            break;
          }
        }
      }
      const tile = WFC_COMPLETE_TILESET[tileIdx] ?? WFC_COMPLETE_TILESET[0];
      if (tile === undefined) continue;
      for (let sy = 0; sy < 3; sy++) {
        for (let sx = 0; sx < 3; sx++) {
          const gx = 1 + mx * 3 + sx;
          const gy = 1 + my * 3 + sy;
          if (gx < cols - 1 && gy < rows - 1) {
            grid[gy * cols + gx] = tile.cells[sy * 3 + sx] ?? 1;
          }
        }
      }
    }
  }

  return grid;
}

export interface GeneratedDungeonResult {
  cols: number;
  rows: number;
  intGrid: number[];
  playerSpawn: GridPoint;
  levelExit: GridPoint;
  enemies: GridPoint[];
  chests: GridPoint[];
  playability: PlayabilityResult;
}

export function generateProceduralDungeon(options: {
  algorithm: 'bsp_rooms' | 'cellular_caves' | 'wfc_corridors';
  cols: number;
  rows: number;
  seed: number | string;
  enemyCount: number;
  chestCount: number;
}): GeneratedDungeonResult {
  const { algorithm, cols, rows, enemyCount, chestCount } = options;
  const rng = createMulberry32(hashSeedToUint32(options.seed));

  const intGrid =
    algorithm === 'bsp_rooms'
      ? generateBspRoomsGrid(cols, rows, rng)
      : algorithm === 'cellular_caves'
        ? generateCellularCavesGrid(cols, rows, rng)
        : generateWfcCorridorsGrid(cols, rows, rng);

  // Enforce solid 1-tile outer perimeter wall
  for (let x = 0; x < cols; x++) {
    intGrid[x] = 1;
    intGrid[(rows - 1) * cols + x] = 1;
  }
  for (let y = 0; y < rows; y++) {
    intGrid[y * cols] = 1;
    intGrid[y * cols + (cols - 1)] = 1;
  }

  const collectWalkable = (): GridPoint[] => {
    const pts: GridPoint[] = [];
    for (let y = 1; y < rows - 1; y++) {
      for (let x = 1; x < cols - 1; x++) {
        if (isWalkableCell(intGrid, cols, rows, x, y)) {
          pts.push({ x, y });
        }
      }
    }
    return pts;
  };

  let walkable = collectWalkable();
  if (walkable.length < 2) {
    const startFallback = { x: 2, y: 2 };
    const exitFallback = { x: cols - 3, y: rows - 3 };
    carveWalkableCorridor(intGrid, cols, rows, startFallback, exitFallback);
    walkable = collectWalkable();
  }

  // Pick PlayerSpawn near top-left walkable tile
  walkable.sort((a, b) => a.x + a.y - (b.x + b.y));
  const playerSpawn = walkable[0] ?? { x: 2, y: 2 };
  intGrid[playerSpawn.y * cols + playerSpawn.x] = 0;

  // Run BFS distances from PlayerSpawn to pick the farthest reachable LevelExit
  const distMap = new Int32Array(cols * rows).fill(-1);
  const bfsQueue: GridPoint[] = [playerSpawn];
  distMap[playerSpawn.y * cols + playerSpawn.x] = 0;
  let farthest: GridPoint = playerSpawn;
  let maxDist = 0;

  while (bfsQueue.length > 0) {
    const cur = bfsQueue.shift();
    if (cur === undefined) break;
    const curD = distMap[cur.y * cols + cur.x] ?? 0;
    if (curD > maxDist) {
      maxDist = curD;
      farthest = cur;
    }
    for (const [dx, dy] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ] as const) {
      const nx = cur.x + dx;
      const ny = cur.y + dy;
      if (isWalkableCell(intGrid, cols, rows, nx, ny) && (distMap[ny * cols + nx] ?? -1) === -1) {
        distMap[ny * cols + nx] = curD + 1;
        bfsQueue.push({ x: nx, y: ny });
      }
    }
  }

  let levelExit: GridPoint = farthest;
  if (maxDist < Math.floor((cols + rows) / 4)) {
    // Carve guaranteed long-span corridor to opposite corner so level is genuinely playable!
    levelExit = { x: cols - 3, y: rows - 3 };
    if (levelExit.x === playerSpawn.x && levelExit.y === playerSpawn.y) {
      levelExit = { x: cols - 2, y: rows - 2 };
    }
    carveWalkableCorridor(intGrid, cols, rows, playerSpawn, levelExit);
  }

  // Mandatory A* Playability Gate (with guaranteed corridor fallback)
  let playability = validateDungeonPlayabilityAStar(intGrid, cols, rows, playerSpawn, levelExit);
  if (!playability.reachable || playability.shortestPathSteps < 1) {
    levelExit =
      playerSpawn.x === cols - 3 && playerSpawn.y === rows - 3
        ? { x: 2, y: 2 }
        : { x: cols - 3, y: rows - 3 };
    carveWalkableCorridor(intGrid, cols, rows, playerSpawn, levelExit);
    playability = validateDungeonPlayabilityAStar(intGrid, cols, rows, playerSpawn, levelExit);
  }

  // Collect reachable candidate tiles for Chests and Enemies
  const occupied = new Set<string>([
    `${playerSpawn.x},${playerSpawn.y}`,
    `${levelExit.x},${levelExit.y}`,
  ]);

  const reachableCandidates: GridPoint[] = [];
  for (let y = 1; y < rows - 1; y++) {
    for (let x = 1; x < cols - 1; x++) {
      if (!isWalkableCell(intGrid, cols, rows, x, y)) continue;
      if (occupied.has(`${x},${y}`)) continue;
      const check = validateDungeonPlayabilityAStar(intGrid, cols, rows, playerSpawn, { x, y });
      if (check.reachable) {
        reachableCandidates.push({ x, y });
      }
    }
  }

  // Deterministic Fisher-Yates shuffle on reachable candidates
  for (let i = reachableCandidates.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = reachableCandidates[i];
    const other = reachableCandidates[j];
    if (tmp !== undefined && other !== undefined) {
      reachableCandidates[i] = other;
      reachableCandidates[j] = tmp;
    }
  }

  const enemies: GridPoint[] = [];
  const chests: GridPoint[] = [];

  for (const pt of reachableCandidates) {
    if (enemies.length >= enemyCount) break;
    const distFromSpawn = Math.abs(pt.x - playerSpawn.x) + Math.abs(pt.y - playerSpawn.y);
    if (distFromSpawn >= 3 && !occupied.has(`${pt.x},${pt.y}`)) {
      occupied.add(`${pt.x},${pt.y}`);
      enemies.push(pt);
    }
  }

  for (const pt of reachableCandidates) {
    if (chests.length >= chestCount) break;
    if (!occupied.has(`${pt.x},${pt.y}`)) {
      occupied.add(`${pt.x},${pt.y}`);
      chests.push(pt);
    }
  }

  return {
    cols,
    rows,
    intGrid,
    playerSpawn,
    levelExit,
    enemies,
    chests,
    playability,
  };
}

function renderMinimapPng(
  cols: number,
  rows: number,
  intGrid: readonly number[],
  entities: readonly LdtkEntityInstance[],
  shortestPath: readonly GridPoint[],
): Buffer {
  const scale = Math.max(4, Math.min(10, Math.floor(480 / Math.max(cols, rows))));
  const imgW = cols * scale;
  const imgH = rows * scale;
  const rgba = new Uint8Array(imgW * imgH * 4);

  const pathSet = new Set<string>();
  for (const p of shortestPath) {
    pathSet.add(`${p.x},${p.y}`);
  }

  const entityColorByCell = new Map<string, readonly [number, number, number]>();
  for (const ent of entities) {
    const key = `${ent.__grid[0]},${ent.__grid[1]}`;
    if (ent.__identifier === 'PlayerSpawn') {
      entityColorByCell.set(key, [56, 224, 112]); // Emerald green
    } else if (ent.__identifier === 'LevelExit') {
      entityColorByCell.set(key, [0, 212, 255]); // Bright cyan
    } else if (ent.__identifier === 'Enemy') {
      entityColorByCell.set(key, [239, 68, 68]); // Crimson red
    } else if (ent.__identifier === 'Chest') {
      entityColorByCell.set(key, [250, 204, 21]); // Gold yellow
    } else {
      entityColorByCell.set(key, [192, 132, 252]); // Violet
    }
  }

  for (let gy = 0; gy < rows; gy++) {
    for (let gx = 0; gx < cols; gx++) {
      const cellVal = intGrid[gy * cols + gx] ?? 1;
      const cellKey = `${gx},${gy}`;
      let baseColor: readonly [number, number, number];
      if (cellVal === 1) {
        baseColor = [42, 48, 62]; // Wall slate
      } else if (cellVal === 2) {
        baseColor = [37, 99, 235]; // Water blue
      } else if (cellVal === 3) {
        baseColor = [180, 130, 52]; // Platform amber
      } else if (pathSet.has(cellKey)) {
        baseColor = [34, 62, 68]; // Subtle A* shortest-path floor highlight
      } else {
        baseColor = [20, 24, 33]; // Dark walkable floor
      }

      const entColor = entityColorByCell.get(cellKey);

      for (let py = 0; py < scale; py++) {
        for (let px = 0; px < scale; px++) {
          const isGridBorder = px === scale - 1 || py === scale - 1;
          const isEntityCore =
            entColor !== undefined && px >= 1 && px < scale - 1 && py >= 1 && py < scale - 1;
          const chosen = isEntityCore ? entColor : baseColor;
          const shade = !isEntityCore && isGridBorder ? 0.86 : 1.0;

          const outIdx = ((gy * scale + py) * imgW + (gx * scale + px)) * 4;
          rgba[outIdx] = clampByte(chosen[0] * shade);
          rgba[outIdx + 1] = clampByte(chosen[1] * shade);
          rgba[outIdx + 2] = clampByte(chosen[2] * shade);
          rgba[outIdx + 3] = 255;
        }
      }
    }
  }

  return encodeRgbaPng(imgW, imgH, rgba);
}

const ldtkRectSchema = z.strictObject({
  x: z.number().int().min(0).max(512),
  y: z.number().int().min(0).max(512),
  w: z.number().int().min(1).max(512),
  h: z.number().int().min(1).max(512),
  value: z.number().int().min(0).max(16),
});

const ldtkCellSchema = z.strictObject({
  x: z.number().int().min(0).max(512),
  y: z.number().int().min(0).max(512),
  value: z.number().int().min(0).max(16),
});

const ldtkEntityInputSchema = z.strictObject({
  id: z.string().min(1).max(128),
  gridX: z.number().int().min(0).max(512),
  gridY: z.number().int().min(0).max(512),
  iid: z.string().min(1).max(64).optional(),
  fields: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
    .optional(),
});

const ldtkLevelEditInputSchema = z.strictObject({
  action: z.enum(['inspect', 'upsert_level', 'generate_dungeon']),
  ldtkPath: z.string().min(1).max(1024),
  levelIdentifier: z.string().min(1).max(128).optional(),
  cols: z.number().int().min(4).max(256).optional(),
  rows: z.number().int().min(4).max(256).optional(),
  gridSize: z.number().int().min(4).max(256).optional(),
  clearIntGrid: z.boolean().optional(),
  clearEntities: z.boolean().optional(),
  rects: z.array(ldtkRectSchema).max(2048).optional(),
  cells: z.array(ldtkCellSchema).max(16384).optional(),
  entities: z.array(ldtkEntityInputSchema).max(1024).optional(),
  algorithm: z.enum(['bsp_rooms', 'cellular_caves', 'wfc_corridors']).optional(),
  seed: z.union([z.number(), z.string().min(1).max(256)]).optional(),
  enemyCount: z.number().int().min(0).max(64).optional(),
  chestCount: z.number().int().min(0).max(64).optional(),
  minimapPngPath: z.string().min(1).max(1024).optional(),
  returnPreviewImage: z.boolean().optional(),
});

function loadOrCreateLdtkProject(
  safePath: string,
  displayPath: string,
  defaultGridSize: number,
  mustExist: boolean,
): LdtkProject {
  if (!existsSync(safePath)) {
    if (mustExist) {
      throw new Error(`LDtk file does not exist: ${displayPath}`);
    }
    return createDefaultLdtkProject(defaultGridSize, displayPath);
  }
  if (!statSync(safePath).isFile()) {
    throw new Error(`LDtk path is not a regular file: ${displayPath}`);
  }
  const raw = readFileSync(safePath, 'utf8');
  const parsed = JSON.parse(raw) as Partial<LdtkProject>;
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.levels) || !parsed.defs) {
    throw new Error(`Invalid LDtk JSON structure in ${displayPath}`);
  }
  return parsed as LdtkProject;
}

function buildOrUpdateLevel(
  project: LdtkProject,
  levelIdentifier: string,
  cols: number,
  rows: number,
  gridSize: number,
  options: {
    clearIntGrid: boolean;
    clearEntities: boolean;
  },
): {
  level: LdtkLevel;
  collisionsLayer: LdtkLayerInstance;
  entitiesLayer: LdtkLayerInstance;
} {
  let level = project.levels.find((l) => l.identifier === levelIdentifier);
  const pxWid = cols * gridSize;
  const pxHei = rows * gridSize;

  const collisionsDefUid =
    project.defs.layers.find((l) => l.identifier === 'Collisions')?.uid ?? 1;
  const entitiesDefUid =
    project.defs.layers.find((l) => l.identifier === 'Entities')?.uid ?? 2;

  if (level === undefined) {
    const levelUid = project.nextUid++;
    const worldX = project.levels.length * (pxWid + gridSize * 4);
    const entitiesLayer: LdtkLayerInstance = {
      __identifier: 'Entities',
      __type: 'Entities',
      __cWid: cols,
      __cHei: rows,
      __gridSize: gridSize,
      __opacity: 1,
      __pxTotalOffsetX: 0,
      __pxTotalOffsetY: 0,
      iid: deterministicUuid(`layer:entities:${project.iid}:${levelIdentifier}`),
      levelId: levelUid,
      layerDefUid: entitiesDefUid,
      pxOffsetX: 0,
      pxOffsetY: 0,
      visible: true,
      intGridCsv: [],
      autoLayerTiles: [],
      gridTiles: [],
      entityInstances: [],
    };
    const collisionsLayer: LdtkLayerInstance = {
      __identifier: 'Collisions',
      __type: 'IntGrid',
      __cWid: cols,
      __cHei: rows,
      __gridSize: gridSize,
      __opacity: 1,
      __pxTotalOffsetX: 0,
      __pxTotalOffsetY: 0,
      iid: deterministicUuid(`layer:collisions:${project.iid}:${levelIdentifier}`),
      levelId: levelUid,
      layerDefUid: collisionsDefUid,
      pxOffsetX: 0,
      pxOffsetY: 0,
      visible: true,
      intGridCsv: new Array<number>(cols * rows).fill(0),
      autoLayerTiles: [],
      gridTiles: [],
      entityInstances: [],
    };
    level = {
      identifier: levelIdentifier,
      iid: deterministicUuid(`level:${project.iid}:${levelIdentifier}`),
      uid: levelUid,
      worldX,
      worldY: 0,
      worldDepth: 0,
      pxWid,
      pxHei,
      __bgColor: '#1E2229',
      bgColor: null,
      fieldInstances: [],
      layerInstances: [entitiesLayer, collisionsLayer],
      __neighbours: [],
    };
    project.levels.push(level);
    return { level, collisionsLayer, entitiesLayer };
  }

  level.pxWid = pxWid;
  level.pxHei = pxHei;

  let collisionsLayer = level.layerInstances.find((l) => l.__identifier === 'Collisions');
  if (collisionsLayer === undefined) {
    collisionsLayer = {
      __identifier: 'Collisions',
      __type: 'IntGrid',
      __cWid: cols,
      __cHei: rows,
      __gridSize: gridSize,
      __opacity: 1,
      __pxTotalOffsetX: 0,
      __pxTotalOffsetY: 0,
      iid: deterministicUuid(`layer:collisions:${project.iid}:${levelIdentifier}`),
      levelId: level.uid,
      layerDefUid: collisionsDefUid,
      pxOffsetX: 0,
      pxOffsetY: 0,
      visible: true,
      intGridCsv: new Array<number>(cols * rows).fill(0),
      autoLayerTiles: [],
      gridTiles: [],
      entityInstances: [],
    };
    level.layerInstances.push(collisionsLayer);
  } else if (
    options.clearIntGrid ||
    collisionsLayer.__cWid !== cols ||
    collisionsLayer.__cHei !== rows ||
    collisionsLayer.intGridCsv.length !== cols * rows
  ) {
    const resized = new Array<number>(cols * rows).fill(0);
    if (!options.clearIntGrid) {
      const copyW = Math.min(cols, collisionsLayer.__cWid);
      const copyH = Math.min(rows, collisionsLayer.__cHei);
      for (let y = 0; y < copyH; y++) {
        for (let x = 0; x < copyW; x++) {
          resized[y * cols + x] = collisionsLayer.intGridCsv[y * collisionsLayer.__cWid + x] ?? 0;
        }
      }
    }
    collisionsLayer.__cWid = cols;
    collisionsLayer.__cHei = rows;
    collisionsLayer.__gridSize = gridSize;
    collisionsLayer.intGridCsv = resized;
  }

  let entitiesLayer = level.layerInstances.find((l) => l.__identifier === 'Entities');
  if (entitiesLayer === undefined) {
    entitiesLayer = {
      __identifier: 'Entities',
      __type: 'Entities',
      __cWid: cols,
      __cHei: rows,
      __gridSize: gridSize,
      __opacity: 1,
      __pxTotalOffsetX: 0,
      __pxTotalOffsetY: 0,
      iid: deterministicUuid(`layer:entities:${project.iid}:${levelIdentifier}`),
      levelId: level.uid,
      layerDefUid: entitiesDefUid,
      pxOffsetX: 0,
      pxOffsetY: 0,
      visible: true,
      intGridCsv: [],
      autoLayerTiles: [],
      gridTiles: [],
      entityInstances: [],
    };
    level.layerInstances.unshift(entitiesLayer);
  } else {
    entitiesLayer.__cWid = cols;
    entitiesLayer.__cHei = rows;
    entitiesLayer.__gridSize = gridSize;
    if (options.clearEntities) {
      entitiesLayer.entityInstances = [];
    }
  }

  return { level, collisionsLayer, entitiesLayer };
}

// ---------------------------------------------------------------------------
// Exported FolderForge Tool Definitions
// ---------------------------------------------------------------------------

export function creativeGame2dTools(): ToolDefinition[] {
  return [
    defineTool({
      name: 'sprite_atlas_pack',
      description:
        'Pack 2D sprite PNGs into a deterministic MaxRects (Best Short Side Fit) texture atlas with alpha trimming, edge extrusion, TexturePacker/Phaser/PixiJS JSON manifest, and optional Godot 4 SpriteFrames .tres, or slice a grid sprite sheet while skipping transparent cells.',
      group: 'creative',
      mutates: true,
      risk: 'MEDIUM',
      inputSchema: z.toJSONSchema(spriteAtlasPackInputSchema, { target: 'draft-7' }),
      handler: async (args, ctx: ToolContext) => {
        const parsed = spriteAtlasPackInputSchema.safeParse(args);
        if (!parsed.success) {
          return { ok: false, error: `Invalid sprite_atlas_pack input: ${parsed.error.message}` };
        }
        try {
          const data = parsed.data;
          const fps = data.fps ?? 10;
          const trimAlpha = data.trimAlpha ?? true;
          const returnPreviewImage = data.returnPreviewImage ?? true;

          if (data.action === 'pack_atlas') {
            if (!data.inputs || data.inputs.length === 0) {
              return { ok: false, error: 'pack_atlas requires a non-empty inputs array.' };
            }
            if (!data.outputPngPath || !data.outputPngPath.toLowerCase().endsWith('.png')) {
              return { ok: false, error: 'pack_atlas requires outputPngPath ending with .png.' };
            }

            const padding = data.padding ?? 2;
            const extrude = data.extrude ?? 1;
            const maxSize = data.maxSize ?? 2048;

            const safeOutputPng = resolveSafePath(data.outputPngPath, ctx);
            const rawJsonPath =
              data.outputJsonPath ?? `${data.outputPngPath.slice(0, -4)}.json`;
            const safeOutputJson = resolveSafePath(rawJsonPath, ctx);
            const safeGodotTres =
              data.godotTresPath !== undefined
                ? resolveSafePath(data.godotTresPath, ctx)
                : undefined;

            interface PreparedSprite {
              name: string;
              animGroup: string;
              decoded: DecodedPng;
              trimX: number;
              trimY: number;
              trimW: number;
              trimH: number;
              trimmed: boolean;
              cellW: number;
              cellH: number;
            }

            const prepared: PreparedSprite[] = [];
            const seenNames = new Set<string>();

            for (const item of data.inputs) {
              const safeIn = resolveSafePath(item.path, ctx);
              const decoded = readWorkspacePng(safeIn, item.path);
              const frameName =
                item.name ?? basename(item.path, extname(item.path));
              if (seenNames.has(frameName)) {
                return { ok: false, error: `Duplicate sprite frame name "${frameName}".` };
              }
              seenNames.add(frameName);

              const bounds = trimAlpha
                ? computeAlphaBounds(decoded.rgba, decoded.width, 0, 0, decoded.width, decoded.height)
                : {
                    x: 0,
                    y: 0,
                    w: decoded.width,
                    h: decoded.height,
                    empty: false,
                    trimmed: false,
                  };

              prepared.push({
                name: frameName,
                animGroup: inferAnimationGroup(frameName, item.tag),
                decoded,
                trimX: bounds.x,
                trimY: bounds.y,
                trimW: bounds.w,
                trimH: bounds.h,
                trimmed: bounds.trimmed,
                cellW: bounds.w + extrude * 2 + padding,
                cellH: bounds.h + extrude * 2 + padding,
              });
            }

            const placements = packMaxRectsBssf(
              prepared.map((s) => ({ id: s.name, width: s.cellW, height: s.cellH })),
              maxSize + padding,
              maxSize + padding,
            );
            if (placements === null) {
              return {
                ok: false,
                error: `Sprites do not fit within maxSize=${maxSize}x${maxSize} (padding=${padding}, extrude=${extrude}).`,
              };
            }

            const placementByName = new Map<string, PackedRectPlacement>();
            let atlasWidth = 1;
            let atlasHeight = 1;
            for (const p of placements) {
              placementByName.set(p.id, p);
              const spr = prepared.find((s) => s.name === p.id);
              if (spr !== undefined) {
                const rightEdge = p.x + extrude * 2 + spr.trimW;
                const bottomEdge = p.y + extrude * 2 + spr.trimH;
                if (rightEdge > atlasWidth) atlasWidth = rightEdge;
                if (bottomEdge > atlasHeight) atlasHeight = bottomEdge;
              }
            }

            const atlasRgba = new Uint8Array(atlasWidth * atlasHeight * 4);
            const framesJson: Record<string, unknown> = {};
            const animationsJson: Record<string, string[]> = {};
            const godotSpecs: GodotSpriteFrameSpec[] = [];

            for (const spr of prepared) {
              const placed = placementByName.get(spr.name);
              if (placed === undefined) continue;

              const fx = placed.x + extrude;
              const fy = placed.y + extrude;
              const fw = spr.trimW;
              const fh = spr.trimH;

              // Copy trimmed sprite core pixels
              for (let row = 0; row < fh; row++) {
                const srcY = spr.trimY + row;
                const dstY = fy + row;
                for (let col = 0; col < fw; col++) {
                  const srcX = spr.trimX + col;
                  const dstX = fx + col;
                  const sOff = (srcY * spr.decoded.width + srcX) * 4;
                  const dOff = (dstY * atlasWidth + dstX) * 4;
                  atlasRgba[dOff] = spr.decoded.rgba[sOff] ?? 0;
                  atlasRgba[dOff + 1] = spr.decoded.rgba[sOff + 1] ?? 0;
                  atlasRgba[dOff + 2] = spr.decoded.rgba[sOff + 2] ?? 0;
                  atlasRgba[dOff + 3] = spr.decoded.rgba[sOff + 3] ?? 0;
                }

                // Extrude left and right outer columns
                if (extrude > 0) {
                  const leftSrcOff = (dstY * atlasWidth + fx) * 4;
                  const rightSrcOff = (dstY * atlasWidth + (fx + fw - 1)) * 4;
                  for (let e = 1; e <= extrude; e++) {
                    const lDst = (dstY * atlasWidth + (fx - e)) * 4;
                    atlasRgba[lDst] = atlasRgba[leftSrcOff] ?? 0;
                    atlasRgba[lDst + 1] = atlasRgba[leftSrcOff + 1] ?? 0;
                    atlasRgba[lDst + 2] = atlasRgba[leftSrcOff + 2] ?? 0;
                    atlasRgba[lDst + 3] = atlasRgba[leftSrcOff + 3] ?? 0;

                    const rDst = (dstY * atlasWidth + (fx + fw - 1 + e)) * 4;
                    atlasRgba[rDst] = atlasRgba[rightSrcOff] ?? 0;
                    atlasRgba[rDst + 1] = atlasRgba[rightSrcOff + 1] ?? 0;
                    atlasRgba[rDst + 2] = atlasRgba[rightSrcOff + 2] ?? 0;
                    atlasRgba[rDst + 3] = atlasRgba[rightSrcOff + 3] ?? 0;
                  }
                }
              }

              // Extrude top and bottom outer rows (including extruded corners!)
              if (extrude > 0) {
                const spanStart = fx - extrude;
                const spanEnd = fx + fw - 1 + extrude;
                for (let e = 1; e <= extrude; e++) {
                  const topDstY = fy - e;
                  const botDstY = fy + fh - 1 + e;
                  for (let ax = spanStart; ax <= spanEnd; ax++) {
                    const topSrcOff = (fy * atlasWidth + ax) * 4;
                    const topDstOff = (topDstY * atlasWidth + ax) * 4;
                    atlasRgba[topDstOff] = atlasRgba[topSrcOff] ?? 0;
                    atlasRgba[topDstOff + 1] = atlasRgba[topSrcOff + 1] ?? 0;
                    atlasRgba[topDstOff + 2] = atlasRgba[topSrcOff + 2] ?? 0;
                    atlasRgba[topDstOff + 3] = atlasRgba[topSrcOff + 3] ?? 0;

                    const botSrcOff = ((fy + fh - 1) * atlasWidth + ax) * 4;
                    const botDstOff = (botDstY * atlasWidth + ax) * 4;
                    atlasRgba[botDstOff] = atlasRgba[botSrcOff] ?? 0;
                    atlasRgba[botDstOff + 1] = atlasRgba[botSrcOff + 1] ?? 0;
                    atlasRgba[botDstOff + 2] = atlasRgba[botSrcOff + 2] ?? 0;
                    atlasRgba[botDstOff + 3] = atlasRgba[botSrcOff + 3] ?? 0;
                  }
                }
              }

              framesJson[spr.name] = {
                frame: { x: fx, y: fy, w: fw, h: fh },
                rotated: false,
                trimmed: spr.trimmed,
                spriteSourceSize: { x: spr.trimX, y: spr.trimY, w: fw, h: fh },
                sourceSize: { w: spr.decoded.width, h: spr.decoded.height },
                pivot: { x: 0.5, y: 1 },
                ...(data.nineSlice !== undefined ? { borders: data.nineSlice } : {}),
              };

              const animList = animationsJson[spr.animGroup];
              if (animList !== undefined) {
                animList.push(spr.name);
              } else {
                animationsJson[spr.animGroup] = [spr.name];
              }

              godotSpecs.push({
                name: spr.name,
                animGroup: spr.animGroup,
                regionX: fx,
                regionY: fy,
                regionW: fw,
                regionH: fh,
                trimX: spr.trimX,
                trimY: spr.trimY,
                sourceW: spr.decoded.width,
                sourceH: spr.decoded.height,
                trimmed: spr.trimmed,
              });
            }

            for (const animKey of Object.keys(animationsJson)) {
              animationsJson[animKey]?.sort((a, b) =>
                a.localeCompare(b, undefined, { numeric: true }),
              );
            }

            const packedPngBuffer = encodeRgbaPng(atlasWidth, atlasHeight, atlasRgba);
            writeFileAtomic(safeOutputPng, packedPngBuffer);

            const relPng = toPosixRelative(safeOutputPng, ctx.projectRoot);
            const relJson = toPosixRelative(safeOutputJson, ctx.projectRoot);

            const manifest = {
              frames: framesJson,
              animations: animationsJson,
              meta: {
                app: 'FolderForge-SpriteAtlasPack',
                version: '1.0',
                image: basename(safeOutputPng),
                imagePath: relPng,
                format: 'RGBA8888',
                size: { w: atlasWidth, h: atlasHeight },
                scale: '1',
                padding,
                extrude,
                fps,
                ...(data.nineSlice !== undefined ? { nineSlice: data.nineSlice } : {}),
              },
            };
            writeFileAtomic(safeOutputJson, `${JSON.stringify(manifest, null, 2)}\n`);

            let relTres: string | undefined;
            if (safeGodotTres !== undefined) {
              const tresText = buildGodotSpriteFramesTres(
                toGodotResPath(safeOutputPng, ctx.projectRoot),
                godotSpecs,
                fps,
              );
              writeFileAtomic(safeGodotTres, tresText);
              relTres = toPosixRelative(safeGodotTres, ctx.projectRoot);
            }

            const artifact = tryStorePngArtifact(ctx, packedPngBuffer, 'sprite_atlas_pack', relPng);
            const content: ToolContentBlock[] = [];
            if (returnPreviewImage && packedPngBuffer.byteLength <= PREVIEW_MAX_BYTES) {
              content.push({
                kind: 'image',
                mimeType: 'image/png',
                data: packedPngBuffer.toString('base64'),
              });
            }

            return {
              ok: true,
              data: {
                action: 'pack_atlas',
                outputPngPath: relPng,
                outputJsonPath: relJson,
                ...(relTres !== undefined ? { godotTresPath: relTres } : {}),
                atlasWidth,
                atlasHeight,
                frameCount: prepared.length,
                animations: animationsJson,
                bytes: packedPngBuffer.byteLength,
                ...(artifact !== undefined ? { artifact } : {}),
              },
              ...(content.length > 0 ? { content } : {}),
            };
          }

          // action === 'slice_sheet'
          if (!data.inputPngPath || !data.outputDir || !data.frameWidth || !data.frameHeight) {
            return {
              ok: false,
              error:
                'slice_sheet requires inputPngPath, frameWidth, frameHeight, and outputDir.',
            };
          }

          const safeSheetPath = resolveSafePath(data.inputPngPath, ctx);
          const safeOutDir = resolveSafePath(data.outputDir, ctx);
          const safeGodotTres =
            data.godotTresPath !== undefined
              ? resolveSafePath(data.godotTresPath, ctx)
              : undefined;

          const sheet = readWorkspacePng(safeSheetPath, data.inputPngPath);
          const fw = data.frameWidth;
          const fh = data.frameHeight;
          const gridCols = Math.floor(sheet.width / fw);
          const gridRows = Math.floor(sheet.height / fh);
          if (gridCols < 1 || gridRows < 1) {
            return {
              ok: false,
              error: `Sprite sheet (${sheet.width}x${sheet.height}) is smaller than frame size (${fw}x${fh}).`,
            };
          }

          const prefix = sanitizeIdentifier(
            data.prefix ?? basename(data.inputPngPath, extname(data.inputPngPath)),
            'frame',
          );
          mkdirSync(safeOutDir, { recursive: true });

          const exportedFrames: Array<{
            name: string;
            path: string;
            col: number;
            row: number;
            width: number;
            height: number;
            trimmed: boolean;
            spriteSourceSize: { x: number; y: number; w: number; h: number };
            sourceSize: { w: number; h: number };
            pivot: { x: number; y: number };
          }> = [];
          const godotSpecs: GodotSpriteFrameSpec[] = [];
          let skippedEmptyCells = 0;
          let firstFramePng: Buffer | undefined;

          for (let r = 0; r < gridRows; r++) {
            for (let c = 0; c < gridCols; c++) {
              const cellX = c * fw;
              const cellY = r * fh;
              const alphaBounds = computeAlphaBounds(sheet.rgba, sheet.width, cellX, cellY, fw, fh);
              if (alphaBounds.empty) {
                skippedEmptyCells++;
                continue;
              }

              const bounds = trimAlpha
                ? alphaBounds
                : { x: 0, y: 0, w: fw, h: fh, empty: false, trimmed: false };

              const idxStr = String(exportedFrames.length).padStart(3, '0');
              const frameName = `${prefix}_${idxStr}`;
              const framePngAbs = join(safeOutDir, `${frameName}.png`);

              const frameRgba = new Uint8Array(bounds.w * bounds.h * 4);
              for (let ly = 0; ly < bounds.h; ly++) {
                const srcY = cellY + bounds.y + ly;
                for (let lx = 0; lx < bounds.w; lx++) {
                  const srcX = cellX + bounds.x + lx;
                  const sOff = (srcY * sheet.width + srcX) * 4;
                  const dOff = (ly * bounds.w + lx) * 4;
                  frameRgba[dOff] = sheet.rgba[sOff] ?? 0;
                  frameRgba[dOff + 1] = sheet.rgba[sOff + 1] ?? 0;
                  frameRgba[dOff + 2] = sheet.rgba[sOff + 2] ?? 0;
                  frameRgba[dOff + 3] = sheet.rgba[sOff + 3] ?? 0;
                }
              }

              const framePngBuf = encodeRgbaPng(bounds.w, bounds.h, frameRgba);
              writeFileAtomic(framePngAbs, framePngBuf);
              if (firstFramePng === undefined) {
                firstFramePng = framePngBuf;
              }

              exportedFrames.push({
                name: frameName,
                path: toPosixRelative(framePngAbs, ctx.projectRoot),
                col: c,
                row: r,
                width: bounds.w,
                height: bounds.h,
                trimmed: bounds.trimmed,
                spriteSourceSize: { x: bounds.x, y: bounds.y, w: bounds.w, h: bounds.h },
                sourceSize: { w: fw, h: fh },
                pivot: { x: 0.5, y: 1 },
              });

              godotSpecs.push({
                name: frameName,
                animGroup: prefix,
                regionX: cellX + bounds.x,
                regionY: cellY + bounds.y,
                regionW: bounds.w,
                regionH: bounds.h,
                trimX: bounds.x,
                trimY: bounds.y,
                sourceW: fw,
                sourceH: fh,
                trimmed: bounds.trimmed,
              });
            }
          }

          const manifestAbs =
            data.outputJsonPath !== undefined
              ? resolveSafePath(data.outputJsonPath, ctx)
              : join(safeOutDir, `${prefix}_manifest.json`);
          const relManifest = toPosixRelative(manifestAbs, ctx.projectRoot);
          writeFileAtomic(
            manifestAbs,
            `${JSON.stringify(
              {
                inputPngPath: toPosixRelative(safeSheetPath, ctx.projectRoot),
                gridCols,
                gridRows,
                frameWidth: fw,
                frameHeight: fh,
                skippedEmptyCells,
                frames: exportedFrames,
              },
              null,
              2,
            )}\n`,
          );

          let relTres: string | undefined;
          if (safeGodotTres !== undefined) {
            const tresText = buildGodotSpriteFramesTres(
              toGodotResPath(safeSheetPath, ctx.projectRoot),
              godotSpecs,
              fps,
            );
            writeFileAtomic(safeGodotTres, tresText);
            relTres = toPosixRelative(safeGodotTres, ctx.projectRoot);
          }

          const content: ToolContentBlock[] = [];
          if (
            returnPreviewImage &&
            firstFramePng !== undefined &&
            firstFramePng.byteLength <= PREVIEW_MAX_BYTES
          ) {
            content.push({
              kind: 'image',
              mimeType: 'image/png',
              data: firstFramePng.toString('base64'),
            });
          }

          return {
            ok: true,
            data: {
              action: 'slice_sheet',
              outputDir: toPosixRelative(safeOutDir, ctx.projectRoot),
              manifestPath: relManifest,
              ...(relTres !== undefined ? { godotTresPath: relTres } : {}),
              frameCount: exportedFrames.length,
              skippedEmptyCells,
              frames: exportedFrames,
            },
            ...(content.length > 0 ? { content } : {}),
          };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
    }),

    defineTool({
      name: 'pbr_map_from_image',
      description:
        'Generate 2.5D PBR lighting maps (Scharr 3x3 + multi-scale Sobel normal map with OpenGL/DirectX Y-axis control, sliding-window variance roughness, multi-radius cavity AO, and perceptual luminance height) from a 2D diffuse PNG, plus optional Godot 4 CanvasTexture .tres.',
      group: 'creative',
      mutates: true,
      risk: 'MEDIUM',
      inputSchema: z.toJSONSchema(pbrMapInputSchema, { target: 'draft-7' }),
      handler: async (args, ctx: ToolContext) => {
        const parsed = pbrMapInputSchema.safeParse(args);
        if (!parsed.success) {
          return { ok: false, error: `Invalid pbr_map_from_image input: ${parsed.error.message}` };
        }
        try {
          const data = parsed.data;
          const safeInput = resolveSafePath(data.inputPngPath, ctx);
          const safeOutDir =
            data.outputDir !== undefined
              ? resolveSafePath(data.outputDir, ctx)
              : dirname(safeInput);
          const safeCanvasTres =
            data.godotCanvasTexturePath !== undefined
              ? resolveSafePath(data.godotCanvasTexturePath, ctx)
              : undefined;

          const strength = data.strength ?? 2.5;
          const yAxis = data.yAxis ?? 'opengl';
          const requestedMaps: PbrMapKind[] = data.maps
            ? [...new Set(data.maps)]
            : ['normal', 'roughness', 'ao', 'height'];
          const returnPreviewImage = data.returnPreviewImage ?? true;

          const decoded = readWorkspacePng(safeInput, data.inputPngPath);
          const generated = generatePbrMapsFromRgba(decoded.width, decoded.height, decoded.rgba, {
            strength,
            yAxis,
            maps: new Set(requestedMaps),
          });

          mkdirSync(safeOutDir, { recursive: true });
          const stem = basename(safeInput, extname(safeInput));
          const outputs: Record<string, string> = {};
          const absOutputs: Partial<Record<PbrMapKind, string>> = {};
          let previewBuffer: Buffer | undefined;

          const writeMap = (kind: PbrMapKind, pixels: Uint8Array | undefined): void => {
            if (pixels === undefined) return;
            const outAbs = join(safeOutDir, `${stem}_${kind}.png`);
            const pngBuf = encodeRgbaPng(generated.width, generated.height, pixels);
            writeFileAtomic(outAbs, pngBuf);
            const rel = toPosixRelative(outAbs, ctx.projectRoot);
            outputs[kind] = rel;
            absOutputs[kind] = outAbs;
            tryStorePngArtifact(ctx, pngBuf, 'pbr_map_from_image', rel);
            if (previewBuffer === undefined || kind === 'normal') {
              previewBuffer = pngBuf;
            }
          };

          writeMap('normal', generated.normal);
          writeMap('roughness', generated.roughness);
          writeMap('ao', generated.ao);
          writeMap('height', generated.heightMap);

          let relCanvasTres: string | undefined;
          if (safeCanvasTres !== undefined) {
            const normalAbs = absOutputs.normal;
            const specAbs = absOutputs.roughness ?? absOutputs.ao ?? absOutputs.height;
            const tresContent = buildGodotCanvasTextureTres({
              diffuseResPath: toGodotResPath(safeInput, ctx.projectRoot),
              ...(normalAbs !== undefined
                ? { normalResPath: toGodotResPath(normalAbs, ctx.projectRoot) }
                : {}),
              ...(specAbs !== undefined
                ? { specularResPath: toGodotResPath(specAbs, ctx.projectRoot) }
                : {}),
            });
            writeFileAtomic(safeCanvasTres, tresContent);
            relCanvasTres = toPosixRelative(safeCanvasTres, ctx.projectRoot);
          }

          const content: ToolContentBlock[] = [];
          if (
            returnPreviewImage &&
            previewBuffer !== undefined &&
            previewBuffer.byteLength <= PREVIEW_MAX_BYTES
          ) {
            content.push({
              kind: 'image',
              mimeType: 'image/png',
              data: previewBuffer.toString('base64'),
            });
          }

          return {
            ok: true,
            data: {
              inputPngPath: toPosixRelative(safeInput, ctx.projectRoot),
              width: generated.width,
              height: generated.height,
              strength,
              yAxis,
              outputs,
              ...(relCanvasTres !== undefined ? { godotCanvasTexturePath: relCanvasTres } : {}),
            },
            ...(content.length > 0 ? { content } : {}),
          };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
    }),

    defineTool({
      name: 'ldtk_level_edit',
      description:
        'Inspect, create/upsert, or procedurally generate playable 2D LDtk v1.5.3 (.ldtk) levels with IntGrid collisions (1=wall, 2=water, 3=platform), UUID entities, exact A*/BFS playability verification, and optional color-coded minimap PNG preview.',
      group: 'creative',
      mutates: true,
      risk: 'MEDIUM',
      inputSchema: z.toJSONSchema(ldtkLevelEditInputSchema, { target: 'draft-7' }),
      handler: async (args, ctx: ToolContext) => {
        const parsed = ldtkLevelEditInputSchema.safeParse(args);
        if (!parsed.success) {
          return { ok: false, error: `Invalid ldtk_level_edit input: ${parsed.error.message}` };
        }
        try {
          const data = parsed.data;
          if (!data.ldtkPath.toLowerCase().endsWith('.ldtk')) {
            return { ok: false, error: `ldtkPath must end with .ldtk: ${data.ldtkPath}` };
          }
          const safeLdtkPath = resolveSafePath(data.ldtkPath, ctx);
          const relLdtkPath = toPosixRelative(safeLdtkPath, ctx.projectRoot);

          if (data.action === 'inspect') {
            const project = loadOrCreateLdtkProject(safeLdtkPath, data.ldtkPath, 16, true);
            const intGridLegend: Record<string, string> = { '0': 'empty' };
            for (const layerDef of project.defs.layers) {
              if (layerDef.__type === 'IntGrid' || layerDef.type === 'IntGrid') {
                for (const v of layerDef.intGridValues) {
                  intGridLegend[String(v.value)] = v.identifier;
                }
              }
            }

            const levelsSummary = project.levels.map((lvl) => {
              const colLayer = lvl.layerInstances.find((l) => l.__identifier === 'Collisions');
              const entLayer = lvl.layerInstances.find((l) => l.__identifier === 'Entities');
              const gridSize = colLayer?.__gridSize ?? project.defaultGridSize;
              const cols = colLayer?.__cWid ?? Math.round(lvl.pxWid / gridSize);
              const rows = colLayer?.__cHei ?? Math.round(lvl.pxHei / gridSize);

              const intGridCounts: Record<string, number> = {};
              for (const cellVal of colLayer?.intGridCsv ?? []) {
                const k = String(cellVal);
                intGridCounts[k] = (intGridCounts[k] ?? 0) + 1;
              }

              const entityCounts: Record<string, number> = {};
              let totalEntities = 0;
              for (const ent of entLayer?.entityInstances ?? []) {
                entityCounts[ent.__identifier] = (entityCounts[ent.__identifier] ?? 0) + 1;
                totalEntities++;
              }

              return {
                identifier: lvl.identifier,
                iid: lvl.iid,
                pxWid: lvl.pxWid,
                pxHei: lvl.pxHei,
                cols,
                rows,
                gridSize,
                intGridCounts,
                entityCounts,
                totalEntities,
              };
            });

            return {
              ok: true,
              data: {
                action: 'inspect',
                ldtkPath: relLdtkPath,
                jsonVersion: project.jsonVersion,
                defaultGridSize: project.defaultGridSize,
                levelCount: project.levels.length,
                intGridLegend,
                levels: levelsSummary,
              },
            };
          }

          if (data.action === 'upsert_level') {
            const gridSize = data.gridSize ?? 16;
            const cols = data.cols ?? 32;
            const rows = data.rows ?? 20;
            const levelId = sanitizeIdentifier(data.levelIdentifier ?? 'Level_0', 'Level_0');

            const project = loadOrCreateLdtkProject(safeLdtkPath, relLdtkPath, gridSize, false);
            const { level, collisionsLayer, entitiesLayer } = buildOrUpdateLevel(
              project,
              levelId,
              cols,
              rows,
              gridSize,
              {
                clearIntGrid: data.clearIntGrid ?? false,
                clearEntities: data.clearEntities ?? false,
              },
            );

            for (const rect of data.rects ?? []) {
              const xEnd = Math.min(cols, rect.x + rect.w);
              const yEnd = Math.min(rows, rect.y + rect.h);
              for (let y = Math.max(0, rect.y); y < yEnd; y++) {
                for (let x = Math.max(0, rect.x); x < xEnd; x++) {
                  collisionsLayer.intGridCsv[y * cols + x] = rect.value;
                }
              }
            }

            for (const cell of data.cells ?? []) {
              if (cell.x >= 0 && cell.x < cols && cell.y >= 0 && cell.y < rows) {
                collisionsLayer.intGridCsv[cell.y * cols + cell.x] = cell.value;
              }
            }

            if (data.entities !== undefined) {
              data.entities.forEach((entSpec, idx) => {
                if (entSpec.gridX < 0 || entSpec.gridX >= cols || entSpec.gridY < 0 || entSpec.gridY >= rows) {
                  throw new Error(
                    `Entity "${entSpec.id}" at (${entSpec.gridX}, ${entSpec.gridY}) falls outside level bounds (${cols}x${rows}).`,
                  );
                }
                const defUid = ensureEntityDef(project, entSpec.id, gridSize);
                const resolvedIid =
                  entSpec.iid !== undefined && UUID_V4_LIKE_RE.test(entSpec.iid)
                    ? entSpec.iid.toLowerCase()
                    : deterministicUuid(
                        `entity:${level.iid}:${entSpec.id}:${entSpec.gridX}:${entSpec.gridY}:${idx}`,
                      );

                const fieldInstances: LdtkFieldInstance[] = [];
                if (entSpec.fields !== undefined) {
                  let fieldIdx = 0;
                  for (const [fKey, fVal] of Object.entries(entSpec.fields)) {
                    fieldInstances.push({
                      __identifier: fKey,
                      __type: inferLdtkFieldType(fVal),
                      __value: fVal,
                      defUid: 1000 + fieldIdx++,
                    });
                  }
                }

                const instance: LdtkEntityInstance = {
                  __identifier: entSpec.id,
                  __grid: [entSpec.gridX, entSpec.gridY],
                  __pivot: [0.5, 1],
                  __tags: [],
                  iid: resolvedIid,
                  width: gridSize,
                  height: gridSize,
                  defUid,
                  px: [Math.round((entSpec.gridX + 0.5) * gridSize), (entSpec.gridY + 1) * gridSize],
                  fieldInstances,
                };

                const existingIdx = entitiesLayer.entityInstances.findIndex(
                  (e) => e.iid === resolvedIid,
                );
                if (existingIdx >= 0) {
                  entitiesLayer.entityInstances[existingIdx] = instance;
                } else {
                  entitiesLayer.entityInstances.push(instance);
                }
              });
            }

            writeFileAtomic(safeLdtkPath, `${JSON.stringify(project, null, 2)}\n`);

            let relMinimap: string | undefined;
            const content: ToolContentBlock[] = [];
            if (data.minimapPngPath !== undefined) {
              const safeMinimap = resolveSafePath(data.minimapPngPath, ctx);
              const minimapBuf = renderMinimapPng(
                cols,
                rows,
                collisionsLayer.intGridCsv,
                entitiesLayer.entityInstances,
                [],
              );
              writeFileAtomic(safeMinimap, minimapBuf);
              relMinimap = toPosixRelative(safeMinimap, ctx.projectRoot);
              tryStorePngArtifact(ctx, minimapBuf, 'ldtk_level_edit', relMinimap);
              if ((data.returnPreviewImage ?? true) && minimapBuf.byteLength <= PREVIEW_MAX_BYTES) {
                content.push({
                  kind: 'image',
                  mimeType: 'image/png',
                  data: minimapBuf.toString('base64'),
                });
              }
            }

            return {
              ok: true,
              data: {
                action: 'upsert_level',
                ldtkPath: relLdtkPath,
                levelIdentifier: level.identifier,
                levelIid: level.iid,
                cols,
                rows,
                gridSize,
                entityCount: entitiesLayer.entityInstances.length,
                ...(relMinimap !== undefined ? { minimapPngPath: relMinimap } : {}),
              },
              ...(content.length > 0 ? { content } : {}),
            };
          }

          // action === 'generate_dungeon'
          const algorithm = data.algorithm ?? 'bsp_rooms';
          const cols = Math.max(12, data.cols ?? 40);
          const rows = Math.max(12, data.rows ?? 28);
          const gridSize = data.gridSize ?? 16;
          const seed = data.seed ?? 42;
          const enemyCount = data.enemyCount ?? 4;
          const chestCount = data.chestCount ?? 3;
          const returnPreviewImage = data.returnPreviewImage ?? true;
          const levelId = sanitizeIdentifier(data.levelIdentifier ?? 'Dungeon_0', 'Dungeon_0');

          const generated = generateProceduralDungeon({
            algorithm,
            cols,
            rows,
            seed,
            enemyCount,
            chestCount,
          });

          const project = loadOrCreateLdtkProject(safeLdtkPath, relLdtkPath, gridSize, false);
          const { level, collisionsLayer, entitiesLayer } = buildOrUpdateLevel(
            project,
            levelId,
            cols,
            rows,
            gridSize,
            { clearIntGrid: true, clearEntities: true },
          );

          collisionsLayer.intGridCsv = [...generated.intGrid];

          const addDungeonEntity = (
            id: string,
            pt: GridPoint,
            idx: number,
            fields?: Record<string, string | number | boolean>,
          ): void => {
            const defUid = ensureEntityDef(project, id, gridSize);
            const fieldInstances: LdtkFieldInstance[] = [];
            if (fields !== undefined) {
              let fIdx = 0;
              for (const [k, v] of Object.entries(fields)) {
                fieldInstances.push({
                  __identifier: k,
                  __type: inferLdtkFieldType(v),
                  __value: v,
                  defUid: 2000 + fIdx++,
                });
              }
            }
            entitiesLayer.entityInstances.push({
              __identifier: id,
              __grid: [pt.x, pt.y],
              __pivot: [0.5, 1],
              __tags: [],
              iid: deterministicUuid(`dungeon:${level.iid}:${seed}:${id}:${idx}:${pt.x}:${pt.y}`),
              width: gridSize,
              height: gridSize,
              defUid,
              px: [Math.round((pt.x + 0.5) * gridSize), (pt.y + 1) * gridSize],
              fieldInstances,
            });
          };

          addDungeonEntity('PlayerSpawn', generated.playerSpawn, 0);
          addDungeonEntity('LevelExit', generated.levelExit, 0);
          generated.enemies.forEach((pt, i) => {
            addDungeonEntity('Enemy', pt, i, { tier: (i % 3) + 1 });
          });
          generated.chests.forEach((pt, i) => {
            addDungeonEntity('Chest', pt, i, { lootGold: (i + 1) * 25 });
          });

          writeFileAtomic(safeLdtkPath, `${JSON.stringify(project, null, 2)}\n`);

          let relMinimap: string | undefined;
          const content: ToolContentBlock[] = [];
          const shouldRenderMinimap = data.minimapPngPath !== undefined || returnPreviewImage;
          if (shouldRenderMinimap) {
            const minimapBuf = renderMinimapPng(
              cols,
              rows,
              collisionsLayer.intGridCsv,
              entitiesLayer.entityInstances,
              generated.playability.path,
            );
            if (data.minimapPngPath !== undefined) {
              const safeMinimap = resolveSafePath(data.minimapPngPath, ctx);
              writeFileAtomic(safeMinimap, minimapBuf);
              relMinimap = toPosixRelative(safeMinimap, ctx.projectRoot);
              tryStorePngArtifact(ctx, minimapBuf, 'ldtk_level_edit', relMinimap);
            }
            if (returnPreviewImage && minimapBuf.byteLength <= PREVIEW_MAX_BYTES) {
              content.push({
                kind: 'image',
                mimeType: 'image/png',
                data: minimapBuf.toString('base64'),
              });
            }
          }

          return {
            ok: true,
            data: {
              action: 'generate_dungeon',
              ldtkPath: relLdtkPath,
              levelIdentifier: level.identifier,
              algorithm,
              seed,
              cols,
              rows,
              gridSize,
              reachable: generated.playability.reachable,
              shortestPathSteps: generated.playability.shortestPathSteps,
              playerSpawn: generated.playerSpawn,
              levelExit: generated.levelExit,
              enemyCount: generated.enemies.length,
              chestCount: generated.chests.length,
              ...(relMinimap !== undefined ? { minimapPngPath: relMinimap } : {}),
            },
            ...(content.length > 0 ? { content } : {}),
          };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
    }),
  ];
}
