/**
 * FolderForge Wave 10 — Pure-TypeScript Aseprite (`.ase`/`.aseprite`), MagicaVoxel (`.vox`)
 * & Game Asset VRAM/PoT/Normal-Map Linter (`universal_asset_linter_and_aseprite`).
 *
 * Zero external C++ or desktop binary dependencies:
 * - `inspect_aseprite` & `extract_aseprite_frames`: Parses binary Aseprite `.ase`/`.aseprite`
 *   files (magic `0xA5E0`, 32-bit RGBA / 16-bit Grayscale / 8-bit Indexed palettes, Layer chunks
 *   `0x2004`, Raw & Zlib-compressed Cel chunks `0x2005`, Linked Cels, and Animation Frame Tags
 *   `0x2018`), exporting per-frame `.png`s, horizontal/grid spritesheets, and JSON metadata!
 * - `inspect_vox` & `render_vox_preview`: Parses binary MagicaVoxel `.vox` v150/v200 models
 *   (`VOX `, `MAIN`, `SIZE`, `XYZI`, `RGBA` + built-in 256-color fallback palette) and renders
 *   a crisp shaded isometric 2D `.png` preview!
 * - `lint_game_assets`: Audits PNG textures and `.glb` models in a file or directory for
 *   Power-of-Two (PoT) mipmap readiness, opaque-alpha VRAM waste, Normal Map Z-hemisphere &
 *   OpenGL/DirectX handedness, and uncompressed GPU VRAM footprint.
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, join, relative, sep } from 'node:path';
import { inflateSync } from 'node:zlib';

import { decodeRgbaPng, encodeRgbaPng } from './creative-game-2d-tools.js';
import { defineTool } from './registry.js';
import type { FrozenTool } from './schema-lock.js';
import type {
  RiskLevel,
  ToolContentBlock,
  ToolContext,
  ToolDefinition,
  ToolResult,
} from '../core/types.js';

export const FROZEN_WAVE10_ASSET_ASEPRITE_TOOLS: readonly FrozenTool[] = [
  { name: 'universal_asset_linter_and_aseprite', mutates: true, risk: 'MEDIUM' },
] as const;

const MAX_BINARY_BYTES = 128 * 1024 * 1024;
const INLINE_PREVIEW_LIMIT = Math.floor(1.5 * 1024 * 1024);

function resolveSafePath(rawPath: string, ctx: ToolContext): string {
  if (!rawPath || rawPath.includes('\0')) {
    throw new Error('Invalid path: empty or NUL-containing paths are forbidden.');
  }
  return ctx.container.policy.path.resolveSafe(rawPath, ctx.projectRoot);
}

function toPosixRel(absPath: string, projectRoot: string): string {
  return relative(projectRoot, absPath).split(sep).join('/').replaceAll('\\', '/');
}

function writeFileAtomic(targetPath: string, payload: Buffer | string): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.tmp-${process.pid}-${randomUUID()}`;
  try {
    writeFileSync(tmp, payload, { mode: 0o644 });
    renameSync(tmp, targetPath);
  } finally {
    if (existsSync(tmp)) {
      rmSync(tmp, { force: true });
    }
  }
}

function clampByte(v: number): number {
  if (v <= 0) return 0;
  if (v >= 255) return 255;
  return Math.round(v);
}

function isPowerOfTwo(n: number): boolean {
  return Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;
}

// ---------------------------------------------------------------------------
// 1. Pure-Node Aseprite (`.ase` / `.aseprite`) Binary Parser & Renderer
// ---------------------------------------------------------------------------

export interface AsepriteLayerInfo {
  readonly index: number;
  readonly name: string;
  readonly visible: boolean;
  readonly isGroup: boolean;
  readonly blendMode: number;
  readonly opacity: number;
}

export interface AsepriteTagInfo {
  readonly name: string;
  readonly fromFrame: number;
  readonly toFrame: number;
  readonly direction: 'forward' | 'reverse' | 'pingpong';
}

interface AsepriteCelPixelData {
  readonly layerIndex: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly opacity: number;
  readonly rgba: Uint8Array;
}

export interface ParsedAsepriteDocument {
  readonly width: number;
  readonly height: number;
  readonly frameCount: number;
  readonly colorDepth: 8 | 16 | 32;
  readonly transparentIndex: number;
  readonly layers: readonly AsepriteLayerInfo[];
  readonly tags: readonly AsepriteTagInfo[];
  readonly frameDurationsMs: readonly number[];
  readonly frameRgbaBuffers: readonly Uint8Array[];
}

function decodeAsepritePixelsToRgba(
  rawPixels: Buffer,
  pixelCount: number,
  colorDepth: 8 | 16 | 32,
  palette: Uint8Array,
  transparentIndex: number,
): Uint8Array {
  const out = new Uint8Array(pixelCount * 4);
  if (colorDepth === 32) {
    const avail = Math.min(pixelCount * 4, rawPixels.length);
    for (let i = 0; i < avail; i++) {
      out[i] = rawPixels[i] ?? 0;
    }
    return out;
  }
  if (colorDepth === 16) {
    for (let p = 0; p < pixelCount; p++) {
      const src = p * 2;
      const gray = rawPixels[src] ?? 0;
      const alpha = rawPixels[src + 1] ?? 0;
      const dst = p * 4;
      out[dst] = gray;
      out[dst + 1] = gray;
      out[dst + 2] = gray;
      out[dst + 3] = alpha;
    }
    return out;
  }
  // 8-bit Indexed
  for (let p = 0; p < pixelCount; p++) {
    const idx = rawPixels[p] ?? 0;
    const dst = p * 4;
    if (idx === transparentIndex) {
      out[dst] = 0;
      out[dst + 1] = 0;
      out[dst + 2] = 0;
      out[dst + 3] = 0;
    } else {
      const palOff = idx * 4;
      out[dst] = palette[palOff] ?? 0;
      out[dst + 1] = palette[palOff + 1] ?? 0;
      out[dst + 2] = palette[palOff + 2] ?? 0;
      out[dst + 3] = palette[palOff + 3] ?? 255;
    }
  }
  return out;
}

export function parseAsepriteBinary(buf: Buffer): ParsedAsepriteDocument {
  if (buf.length < 128) {
    throw new Error('Invalid Aseprite buffer: shorter than 128-byte header.');
  }
  if (buf.length > MAX_BINARY_BYTES) {
    throw new Error(`Aseprite file exceeds maximum allowed size (${MAX_BINARY_BYTES} bytes).`);
  }

  const magic = buf.readUInt16LE(4);
  if (magic !== 0xa5e0) {
    throw new Error(`Invalid Aseprite header magic 0x${magic.toString(16)} (expected 0xa5e0).`);
  }

  const frameCount = buf.readUInt16LE(6);
  const width = buf.readUInt16LE(8);
  const height = buf.readUInt16LE(10);
  const depthRaw = buf.readUInt16LE(12);
  if (depthRaw !== 8 && depthRaw !== 16 && depthRaw !== 32) {
    throw new Error(`Unsupported Aseprite color depth ${depthRaw} (expected 8, 16, or 32 bpp).`);
  }
  const colorDepth: 8 | 16 | 32 = depthRaw;
  const defaultSpeedMs = buf.readUInt16LE(18) || 100;
  const transparentIndex = buf[28] ?? 0;

  if (width < 1 || height < 1 || width > 4096 || height > 4096) {
    throw new Error(`Unsupported Aseprite canvas dimensions: ${width}x${height}.`);
  }
  if (frameCount < 1 || frameCount > 512) {
    throw new Error(`Unsupported Aseprite frame count: ${frameCount}.`);
  }

  // Default 256-entry RGBA palette
  const palette = new Uint8Array(256 * 4);
  for (let i = 0; i < 256; i++) {
    palette[i * 4] = i;
    palette[i * 4 + 1] = i;
    palette[i * 4 + 2] = i;
    palette[i * 4 + 3] = 255;
  }

  const layers: AsepriteLayerInfo[] = [];
  const tags: AsepriteTagInfo[] = [];
  const frameDurationsMs: number[] = [];
  const celsByFrame: Array<Map<number, AsepriteCelPixelData>> = [];

  let cursor = 128;
  for (let f = 0; f < frameCount; f++) {
    if (cursor + 16 > buf.length) {
      throw new Error(`Truncated Aseprite frame header at frame ${f}.`);
    }
    const frameBytes = buf.readUInt32LE(cursor);
    const frameMagic = buf.readUInt16LE(cursor + 4);
    if (frameMagic !== 0xf1fa) {
      throw new Error(`Invalid Aseprite frame magic 0x${frameMagic.toString(16)} at frame ${f}.`);
    }
    const oldChunks = buf.readUInt16LE(cursor + 6);
    const durationMs = buf.readUInt16LE(cursor + 8) || defaultSpeedMs;
    const newChunks = buf.readUInt32LE(cursor + 12);
    const chunkCount = newChunks > 0 ? newChunks : oldChunks;

    frameDurationsMs.push(durationMs);
    const frameCelMap = new Map<number, AsepriteCelPixelData>();
    celsByFrame.push(frameCelMap);

    let chunkPos = cursor + 16;
    const frameEnd = Math.min(buf.length, cursor + Math.max(16, frameBytes));

    for (let c = 0; c < chunkCount && chunkPos + 6 <= frameEnd; c++) {
      const chunkSize = buf.readUInt32LE(chunkPos);
      const chunkType = buf.readUInt16LE(chunkPos + 4);
      if (chunkSize < 6) break;
      const dataStart = chunkPos + 6;
      const dataEnd = Math.min(frameEnd, chunkPos + chunkSize);

      if (chunkType === 0x2004 && dataStart + 18 <= dataEnd) {
        // Layer Chunk
        const flags = buf.readUInt16LE(dataStart);
        const layerType = buf.readUInt16LE(dataStart + 2);
        const blendMode = buf.readUInt16LE(dataStart + 10);
        const opacity = buf[dataStart + 12] ?? 255;
        const nameLen = buf.readUInt16LE(dataStart + 16);
        const nameEnd = Math.min(dataEnd, dataStart + 18 + nameLen);
        const name = buf.subarray(dataStart + 18, nameEnd).toString('utf8') || `Layer_${layers.length}`;
        layers.push({
          index: layers.length,
          name,
          visible: (flags & 1) !== 0,
          isGroup: layerType === 1,
          blendMode,
          opacity,
        });
      } else if (chunkType === 0x2019 && dataStart + 20 <= dataEnd) {
        // Palette Chunk (New 0x2019)
        const firstColor = buf.readUInt32LE(dataStart + 4);
        const lastColor = buf.readUInt32LE(dataStart + 8);
        let pPos = dataStart + 20;
        for (let idx = firstColor; idx <= lastColor && idx < 256 && pPos + 6 <= dataEnd; idx++) {
          const entryFlags = buf.readUInt16LE(pPos);
          const r = buf[pPos + 2] ?? 0;
          const g = buf[pPos + 3] ?? 0;
          const b = buf[pPos + 4] ?? 0;
          const a = buf[pPos + 5] ?? 255;
          palette[idx * 4] = r;
          palette[idx * 4 + 1] = g;
          palette[idx * 4 + 2] = b;
          palette[idx * 4 + 3] = a;
          pPos += 6;
          if ((entryFlags & 1) !== 0 && pPos + 2 <= dataEnd) {
            const colorNameLen = buf.readUInt16LE(pPos);
            pPos += 2 + colorNameLen;
          }
        }
      } else if (chunkType === 0x2018 && dataStart + 10 <= dataEnd) {
        // Frame Tags Chunk (2B from + 2B to + 1B dir + 2B repeat + 6B reserved + 3B RGB + 1B extra + 2B nameLen = 19B header)
        const tagCount = buf.readUInt16LE(dataStart);
        let tPos = dataStart + 10;
        for (let t = 0; t < tagCount && tPos + 19 <= dataEnd; t++) {
          const fromFrame = buf.readUInt16LE(tPos);
          const toFrame = buf.readUInt16LE(tPos + 2);
          const dirCode = buf[tPos + 4] ?? 0;
          const direction: AsepriteTagInfo['direction'] =
            dirCode === 1 ? 'reverse' : dirCode === 2 ? 'pingpong' : 'forward';
          const nameLen = buf.readUInt16LE(tPos + 17);
          const nameStart = tPos + 19;
          const nameEnd = Math.min(dataEnd, nameStart + nameLen);
          const tagName = buf.subarray(nameStart, nameEnd).toString('utf8') || `Tag_${t}`;
          tags.push({ name: tagName, fromFrame, toFrame, direction });
          tPos = nameEnd;
        }
      } else if (chunkType === 0x2005 && dataStart + 16 <= dataEnd) {
        // Cel Chunk
        const layerIndex = buf.readUInt16LE(dataStart);
        const celX = buf.readInt16LE(dataStart + 2);
        const celY = buf.readInt16LE(dataStart + 4);
        const celOpacity = buf[dataStart + 6] ?? 255;
        const celType = buf.readUInt16LE(dataStart + 7);
        const payloadPos = dataStart + 16;

        if (celType === 1 && payloadPos + 2 <= dataEnd) {
          // Linked Cel
          const linkedFrame = buf.readUInt16LE(payloadPos);
          const linkedCel = celsByFrame[linkedFrame]?.get(layerIndex);
          if (linkedCel) {
            frameCelMap.set(layerIndex, {
              ...linkedCel,
              x: celX,
              y: celY,
              opacity: celOpacity,
            });
          }
        } else if ((celType === 0 || celType === 2) && payloadPos + 4 <= dataEnd) {
          const celW = buf.readUInt16LE(payloadPos);
          const celH = buf.readUInt16LE(payloadPos + 2);
          const rawStream = buf.subarray(payloadPos + 4, dataEnd);
          const pixelBytesPerPx = colorDepth / 8;
          const expectedBytes = celW * celH * pixelBytesPerPx;
          if (celW > 0 && celH > 0 && expectedBytes <= 64 * 1024 * 1024) {
            const decompressed =
              celType === 2
                ? inflateSync(rawStream, { maxOutputLength: Math.max(1024, expectedBytes + 64) })
                : Buffer.from(rawStream);
            const rgba = decodeAsepritePixelsToRgba(
              decompressed,
              celW * celH,
              colorDepth,
              palette,
              transparentIndex,
            );
            frameCelMap.set(layerIndex, {
              layerIndex,
              x: celX,
              y: celY,
              width: celW,
              height: celH,
              opacity: celOpacity,
              rgba,
            });
          }
        }
      }

      chunkPos += chunkSize;
    }

    cursor = frameEnd;
  }

  // Composite visible layers bottom-to-top for each frame
  const frameRgbaBuffers: Uint8Array[] = [];
  for (let f = 0; f < frameCount; f++) {
    const canvas = new Uint8Array(width * height * 4);
    const celMap = celsByFrame[f]!;
    const layerCount = Math.max(layers.length, ...[...celMap.keys()].map((k) => k + 1), 0);

    for (let lIdx = 0; lIdx < layerCount; lIdx++) {
      const layerMeta = layers[lIdx];
      if (layerMeta && (!layerMeta.visible || layerMeta.isGroup || layerMeta.opacity === 0)) {
        continue;
      }
      const cel = celMap.get(lIdx);
      if (!cel) continue;

      const combinedOpacity = ((layerMeta?.opacity ?? 255) / 255) * (cel.opacity / 255);
      if (combinedOpacity <= 0) continue;

      for (let py = 0; py < cel.height; py++) {
        const dy = cel.y + py;
        if (dy < 0 || dy >= height) continue;
        for (let px = 0; px < cel.width; px++) {
          const dx = cel.x + px;
          if (dx < 0 || dx >= width) continue;

          const sOff = (py * cel.width + px) * 4;
          const srcA = ((cel.rgba[sOff + 3] ?? 0) / 255) * combinedOpacity;
          if (srcA <= 0) continue;

          const dOff = (dy * width + dx) * 4;
          const dstA = (canvas[dOff + 3] ?? 0) / 255;
          const outA = srcA + dstA * (1 - srcA);
          if (outA <= 0) continue;

          canvas[dOff] = clampByte(
            ((cel.rgba[sOff] ?? 0) * srcA + (canvas[dOff] ?? 0) * dstA * (1 - srcA)) / outA,
          );
          canvas[dOff + 1] = clampByte(
            ((cel.rgba[sOff + 1] ?? 0) * srcA + (canvas[dOff + 1] ?? 0) * dstA * (1 - srcA)) / outA,
          );
          canvas[dOff + 2] = clampByte(
            ((cel.rgba[sOff + 2] ?? 0) * srcA + (canvas[dOff + 2] ?? 0) * dstA * (1 - srcA)) / outA,
          );
          canvas[dOff + 3] = clampByte(outA * 255);
        }
      }
    }

    frameRgbaBuffers.push(canvas);
  }

  return {
    width,
    height,
    frameCount,
    colorDepth,
    transparentIndex,
    layers,
    tags,
    frameDurationsMs,
    frameRgbaBuffers,
  };
}

// ---------------------------------------------------------------------------
// 2. Pure-Node MagicaVoxel (`.vox`) Binary Parser & Isometric Preview Renderer
// ---------------------------------------------------------------------------

export interface VoxelPoint {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly colorIndex: number;
}

export interface ParsedVoxModel {
  readonly version: number;
  readonly sizeX: number;
  readonly sizeY: number;
  readonly sizeZ: number;
  readonly voxelCount: number;
  readonly hasCustomPalette: boolean;
  readonly voxels: readonly VoxelPoint[];
  readonly paletteRgba: Uint8Array;
}

function buildDefaultVoxPalette(): Uint8Array {
  const pal = new Uint8Array(256 * 4);
  let idx = 1;
  // Standard 6x6x6 RGB cube + ramps similar to MagicaVoxel default
  for (let r = 0; r < 6 && idx < 256; r++) {
    for (let g = 0; g < 6 && idx < 256; g++) {
      for (let b = 0; b < 6 && idx < 256; b++) {
        pal[idx * 4] = Math.round((5 - r) * 51);
        pal[idx * 4 + 1] = Math.round((5 - g) * 51);
        pal[idx * 4 + 2] = Math.round((5 - b) * 51);
        pal[idx * 4 + 3] = 255;
        idx += 1;
      }
    }
  }
  while (idx < 256) {
    const shade = clampByte(((255 - idx) / 40) * 255);
    pal[idx * 4] = shade;
    pal[idx * 4 + 1] = shade;
    pal[idx * 4 + 2] = shade;
    pal[idx * 4 + 3] = 255;
    idx += 1;
  }
  return pal;
}

export function parseVoxBinary(buf: Buffer): ParsedVoxModel {
  if (buf.length < 20) {
    throw new Error('Invalid MagicaVoxel .vox buffer: shorter than 20-byte header.');
  }
  const magic = buf.subarray(0, 4).toString('ascii');
  if (magic !== 'VOX ') {
    throw new Error(`Invalid .vox magic "${magic}" (expected "VOX ").`);
  }
  const version = buf.readInt32LE(4);
  const mainId = buf.subarray(8, 12).toString('ascii');
  if (mainId !== 'MAIN') {
    throw new Error(`Expected MAIN chunk in .vox file, got "${mainId}".`);
  }
  const mainContentBytes = buf.readInt32LE(12);
  const mainChildrenBytes = buf.readInt32LE(16);

  let sizeX = 16;
  let sizeY = 16;
  let sizeZ = 16;
  const voxels: VoxelPoint[] = [];
  const paletteRgba = buildDefaultVoxPalette();
  let hasCustomPalette = false;

  let pos = 20 + Math.max(0, mainContentBytes);
  const end = Math.min(buf.length, pos + Math.max(0, mainChildrenBytes || buf.length - pos));

  while (pos + 12 <= end) {
    const chunkId = buf.subarray(pos, pos + 4).toString('ascii');
    const contentLen = buf.readInt32LE(pos + 4);
    const childrenLen = buf.readInt32LE(pos + 8);
    const cStart = pos + 12;
    const cEnd = Math.min(end, cStart + Math.max(0, contentLen));

    if (chunkId === 'SIZE' && cStart + 12 <= cEnd) {
      sizeX = Math.max(1, buf.readInt32LE(cStart));
      sizeY = Math.max(1, buf.readInt32LE(cStart + 4));
      sizeZ = Math.max(1, buf.readInt32LE(cStart + 8));
    } else if (chunkId === 'XYZI' && cStart + 4 <= cEnd && voxels.length === 0) {
      const count = buf.readInt32LE(cStart);
      const safeCount = Math.min(count, Math.floor((cEnd - (cStart + 4)) / 4), 250_000);
      for (let i = 0; i < safeCount; i++) {
        const vOff = cStart + 4 + i * 4;
        voxels.push({
          x: buf[vOff] ?? 0,
          y: buf[vOff + 1] ?? 0,
          z: buf[vOff + 2] ?? 0,
          colorIndex: buf[vOff + 3] ?? 1,
        });
      }
    } else if (chunkId === 'RGBA' && cStart + 1024 <= cEnd) {
      hasCustomPalette = true;
      // MagicaVoxel RGBA chunk stores colors [1..255] at indices [0..254]
      for (let i = 0; i < 255; i++) {
        const src = cStart + i * 4;
        const dst = (i + 1) * 4;
        paletteRgba[dst] = buf[src] ?? 0;
        paletteRgba[dst + 1] = buf[src + 1] ?? 0;
        paletteRgba[dst + 2] = buf[src + 2] ?? 0;
        paletteRgba[dst + 3] = buf[src + 3] ?? 255;
      }
    }

    const step = 12 + Math.max(0, contentLen) + Math.max(0, childrenLen);
    if (step <= 0) break;
    pos += step;
  }

  return {
    version,
    sizeX,
    sizeY,
    sizeZ,
    voxelCount: voxels.length,
    hasCustomPalette,
    voxels,
    paletteRgba,
  };
}

export function renderVoxIsometricRgba(
  model: ParsedVoxModel,
  imageSize = 256,
): { width: number; height: number; rgba: Uint8Array } {
  const dim = Math.max(64, Math.min(1024, Math.round(imageSize)));
  const rgba = new Uint8Array(dim * dim * 4);

  const maxSpan = Math.max(1, model.sizeX + model.sizeY, model.sizeZ + (model.sizeX + model.sizeY) * 0.5);
  const scale = Math.max(2, Math.floor((dim * 0.72) / maxSpan));
  const halfW = Math.max(1, Math.round(scale));
  const halfH = Math.max(1, Math.round(scale * 0.5));
  const zStep = Math.max(1, Math.round(scale * 0.85));

  const centerX = Math.floor(dim * 0.5 + ((model.sizeY - model.sizeX) * halfW) * 0.5);
  const baseY = Math.floor(dim * 0.78);

  // Painter's algorithm back-to-front sort: smaller (x + y) and smaller z drawn first
  const sorted = [...model.voxels].sort((a, b) => {
    const depthA = a.x + a.y + a.z * 0.001;
    const depthB = b.x + b.y + b.z * 0.001;
    return depthA - depthB;
  });

  const putPixel = (px: number, py: number, r: number, g: number, b: number, a: number) => {
    if (px < 0 || px >= dim || py < 0 || py >= dim) return;
    const idx = (py * dim + px) * 4;
    rgba[idx] = r;
    rgba[idx + 1] = g;
    rgba[idx + 2] = b;
    rgba[idx + 3] = a;
  };

  for (const v of sorted) {
    const sx = centerX + (v.x - v.y) * halfW;
    const sy = baseY + (v.x + v.y - (model.sizeX + model.sizeY) * 0.5) * halfH - v.z * zStep;

    const cOff = (v.colorIndex & 0xff) * 4;
    const baseR = model.paletteRgba[cOff] ?? 200;
    const baseG = model.paletteRgba[cOff + 1] ?? 200;
    const baseB = model.paletteRgba[cOff + 2] ?? 200;
    const baseA = model.paletteRgba[cOff + 3] ?? 255;

    // Top face (brightest: 1.12x), Left face (0.86x), Right face (0.68x)
    const topR = clampByte(baseR * 1.12);
    const topG = clampByte(baseG * 1.12);
    const topB = clampByte(baseB * 1.12);

    const leftR = clampByte(baseR * 0.86);
    const leftG = clampByte(baseG * 0.86);
    const leftB = clampByte(baseB * 0.86);

    const rightR = clampByte(baseR * 0.68);
    const rightG = clampByte(baseG * 0.68);
    const rightB = clampByte(baseB * 0.68);

    // Draw diamond top face + vertical side columns
    for (let dx = -halfW; dx <= halfW; dx++) {
      const spanY = Math.max(0, Math.round(halfH * (1 - Math.abs(dx) / Math.max(1, halfW))));
      for (let dy = -spanY; dy <= spanY; dy++) {
        putPixel(sx + dx, Math.round(sy - zStep + dy), topR, topG, topB, baseA);
      }
      const sideTop = Math.round(sy - zStep + spanY);
      const sideBottom = Math.round(sy + spanY);
      for (let py = sideTop; py <= sideBottom; py++) {
        if (dx < 0) {
          putPixel(sx + dx, py, leftR, leftG, leftB, baseA);
        } else {
          putPixel(sx + dx, py, rightR, rightG, rightB, baseA);
        }
      }
    }
  }

  return { width: dim, height: dim, rgba };
}

// ---------------------------------------------------------------------------
// 3. Game Asset PoT / Alpha Waste / Normal-Map / VRAM Linter
// ---------------------------------------------------------------------------

export interface AssetLintFinding {
  readonly file: string;
  readonly kind: 'texture_png' | 'model_glb';
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly powerOfTwo?: boolean | undefined;
  readonly estimatedVramBytes: number;
  readonly status: 'optimal' | 'warning';
  readonly issues: readonly string[];
  readonly recommendations: readonly string[];
}

function lintSinglePngAsset(absPath: string, projectRoot: string): AssetLintFinding {
  const rel = toPosixRel(absPath, projectRoot);
  const buf = readFileSync(absPath);
  const decoded = decodeRgbaPng(buf);
  const { width, height, colorType, rgba } = decoded;
  const pot = isPowerOfTwo(width) && isPowerOfTwo(height);
  const pixelCount = width * height;
  const estimatedVramBytes = pixelCount * 4;
  const issues: string[] = [];
  const recommendations: string[] = [];

  if (!pot) {
    issues.push(`Non-Power-of-Two dimensions (${width}x${height}) prevent BCn/ASTC mipmap hardware tiling on older/mobile GPUs.`);
    recommendations.push('Pad into a Power-of-Two Sprite Atlas via `sprite_atlas_pack` or resize to nearest PoT (256/512/1024/2048).');
  }

  if (colorType === 6 || colorType === 4) {
    let allOpaque = true;
    for (let i = 3; i < rgba.length; i += 4) {
      if ((rgba[i] ?? 255) < 255) {
        allOpaque = false;
        break;
      }
    }
    if (allOpaque) {
      issues.push('RGBA alpha channel is 100% opaque (255) across all pixels — wastes ~25-50% compressed GPU VRAM (BC3/BC7 vs BC1).');
      recommendations.push('Strip unused alpha channel to RGB (24-bit) when exporting opaque albedo/normal maps.');
    }
  }

  const lowerName = basename(absPath).toLowerCase();
  if (/(?:_normal|_norm|_nrm|_n)\./i.test(lowerName)) {
    let invalidBlue = 0;
    let sumY = 0;
    const sampleStep = Math.max(1, Math.floor(pixelCount / 4096));
    let sampled = 0;
    for (let p = 0; p < pixelCount; p += sampleStep) {
      const idx = p * 4;
      const ny = ((rgba[idx + 1] ?? 128) / 255) * 2 - 1;
      const bVal = rgba[idx + 2] ?? 255;
      if (bVal < 115) invalidBlue += 1;
      sumY += ny;
      sampled += 1;
    }
    if (sampled > 0 && invalidBlue / sampled > 0.25) {
      issues.push('Normal map Blue (Z) channel has >25% negative-hemisphere values (<115) — check that Linear (non-sRGB) color space was used.');
      recommendations.push('Disable sRGB / mark texture as Normal Map (Linear) in Unity/Godot/Unreal import settings.');
    }
    if (sampled > 0 && Math.abs(sumY / sampled) > 0.18) {
      const likelyDx = sumY / sampled < 0;
      recommendations.push(
        likelyDx
          ? 'Detected strong -Y green bias (DirectX/Unreal convention); invert Green channel if importing into Godot/OpenGL/Blender.'
          : 'Detected +Y green bias (OpenGL/Godot/Blender convention); flip Green channel if importing into Unreal Engine.',
      );
    }
  }

  return {
    file: rel,
    kind: 'texture_png',
    width,
    height,
    powerOfTwo: pot,
    estimatedVramBytes,
    status: issues.length > 0 ? 'warning' : 'optimal',
    issues,
    recommendations,
  };
}

// ---------------------------------------------------------------------------
// Exported Tool Factory (`wave10AssetAsepriteTools`)
// ---------------------------------------------------------------------------

export function wave10AssetAsepriteTools(): ToolDefinition[] {
  const tool = defineTool({
    name: 'universal_asset_linter_and_aseprite',
    description:
      'Pure-TypeScript Aseprite (.ase/.aseprite), MagicaVoxel (.vox) & Game Asset VRAM/PoT Linter: ' +
      'inspect & extract frames/spritesheets + animation tags from binary Aseprite files WITHOUT Aseprite installed; ' +
      'inspect & render isometric PNG previews from MagicaVoxel .vox models; and lint PNG/GLB game assets for ' +
      'Power-of-Two (PoT) mipmap compliance, opaque-alpha VRAM waste, and Normal Map sRGB/handedness.',
    group: 'creative',
    mutates: true,
    risk: 'MEDIUM',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'inspect_aseprite',
            'extract_aseprite_frames',
            'inspect_vox',
            'render_vox_preview',
            'lint_game_assets',
          ],
          description: 'Asset pipeline action to execute.',
        },
        inputPath: {
          type: 'string',
          description: 'Workspace path to an `.ase`/`.aseprite`, `.vox`, `.png`, or asset directory.',
        },
        outputDir: {
          type: 'string',
          description: 'Output directory for `extract_aseprite_frames`.',
        },
        outputPath: {
          type: 'string',
          description: 'Output `.png` path for `render_vox_preview` or combined Aseprite spritesheet.',
        },
        emitSpritesheet: {
          type: 'boolean',
          description: 'When true on `extract_aseprite_frames` (default true), also pack a grid spritesheet PNG.',
        },
        imageSize: {
          type: 'number',
          description: 'Preview square resolution in pixels for `render_vox_preview` (64..1024, default 256).',
        },
      },
      required: ['action', 'inputPath'],
    },
    classifyCall(args): { name: string; risk: RiskLevel; mutates: boolean } {
      const action = typeof args['action'] === 'string' ? args['action'] : '';
      if (
        action === 'inspect_aseprite' ||
        action === 'inspect_vox' ||
        action === 'lint_game_assets'
      ) {
        return { name: 'universal_asset_linter_and_aseprite', risk: 'LOW', mutates: false };
      }
      return { name: 'universal_asset_linter_and_aseprite', risk: 'MEDIUM', mutates: true };
    },
    async handler(args, ctx): Promise<ToolResult> {
      try {
        const action = typeof args['action'] === 'string' ? args['action'] : '';
        const rawInput = typeof args['inputPath'] === 'string' ? args['inputPath'].trim() : '';
        if (!rawInput) {
          return { ok: false, error: '`inputPath` is required.' };
        }
        const safeInput = resolveSafePath(rawInput, ctx);
        if (!existsSync(safeInput)) {
          return { ok: false, error: `Input path does not exist: ${rawInput}` };
        }

        if (action === 'inspect_aseprite' || action === 'extract_aseprite_frames') {
          if (!statSync(safeInput).isFile()) {
            return { ok: false, error: `Expected an Aseprite file: ${rawInput}` };
          }
          const ase = parseAsepriteBinary(readFileSync(safeInput));

          if (action === 'inspect_aseprite') {
            return {
              ok: true,
              data: {
                action,
                file: toPosixRel(safeInput, ctx.projectRoot),
                width: ase.width,
                height: ase.height,
                frameCount: ase.frameCount,
                colorDepth: ase.colorDepth,
                frameDurationsMs: ase.frameDurationsMs,
                layers: ase.layers,
                tags: ase.tags,
              },
            };
          }

          const rawOutDir =
            typeof args['outputDir'] === 'string' && args['outputDir'].trim()
              ? args['outputDir'].trim()
              : `${rawInput.replace(/\.[^./\\]+$/, '')}_frames`;
          const safeOutDir = resolveSafePath(rawOutDir, ctx);
          mkdirSync(safeOutDir, { recursive: true });

          const frameFiles: Array<{
            frame: number;
            pngPath: string;
            durationMs: number;
            sha256: string;
          }> = [];

          for (let f = 0; f < ase.frameCount; f++) {
            const rgba = ase.frameRgbaBuffers[f]!;
            const pngBuf = encodeRgbaPng(ase.width, ase.height, rgba);
            const fPath = join(safeOutDir, `frame_${String(f).padStart(3, '0')}.png`);
            writeFileAtomic(fPath, pngBuf);
            frameFiles.push({
              frame: f,
              pngPath: toPosixRel(fPath, ctx.projectRoot),
              durationMs: ase.frameDurationsMs[f] ?? 100,
              sha256: createHash('sha256').update(pngBuf).digest('hex'),
            });
          }

          let spritesheetPath: string | undefined;
          let sheetPngBuf: Buffer | undefined;
          const emitSheet = args['emitSpritesheet'] !== false;
          const requestedCols = typeof args['columns'] === 'number' && Number.isFinite(args['columns'])
            ? Math.max(1, Math.min(32, Math.round(args['columns'])))
            : undefined;
          const cols = requestedCols ?? Math.max(1, Math.ceil(Math.sqrt(ase.frameCount)));
          const rows = Math.ceil(ase.frameCount / cols);

          if (emitSheet) {
            const sheetW = cols * ase.width;
            const sheetH = rows * ase.height;
            const sheetRgba = new Uint8Array(sheetW * sheetH * 4);
            for (let f = 0; f < ase.frameCount; f++) {
              const col = f % cols;
              const row = Math.floor(f / cols);
              const ox = col * ase.width;
              const oy = row * ase.height;
              const src = ase.frameRgbaBuffers[f]!;
              for (let y = 0; y < ase.height; y++) {
                const srcRow = y * ase.width * 4;
                const dstRow = ((oy + y) * sheetW + ox) * 4;
                sheetRgba.set(src.subarray(srcRow, srcRow + ase.width * 4), dstRow);
              }
            }
            sheetPngBuf = encodeRgbaPng(sheetW, sheetH, sheetRgba);
            const rawSheetOut =
              typeof args['outputPath'] === 'string' && args['outputPath'].trim()
                ? args['outputPath'].trim()
                : typeof args['emitSpritesheetPath'] === 'string' && args['emitSpritesheetPath'].trim()
                  ? args['emitSpritesheetPath'].trim()
                  : '';
            const sheetAbs = rawSheetOut
              ? resolveSafePath(rawSheetOut, ctx)
              : join(safeOutDir, 'spritesheet.png');
            writeFileAtomic(sheetAbs, sheetPngBuf);
            spritesheetPath = toPosixRel(sheetAbs, ctx.projectRoot);
          }

          const manifestAbs = join(safeOutDir, 'aseprite-manifest.json');
          writeFileAtomic(
            manifestAbs,
            `${JSON.stringify(
              {
                schemaVersion: 1,
                sourceFile: toPosixRel(safeInput, ctx.projectRoot),
                frameWidth: ase.width,
                frameHeight: ase.height,
                frameCount: ase.frameCount,
                columns: cols,
                rows,
                ...(spritesheetPath ? { spritesheetPath } : {}),
                tags: ase.tags,
                frames: frameFiles,
              },
              null,
              2,
            )}\n`,
          );

          const content: ToolContentBlock[] = [
            {
              kind: 'text',
              text: JSON.stringify({
                ok: true,
                frameCount: ase.frameCount,
                frameWidth: ase.width,
                frameHeight: ase.height,
                columns: cols,
                rows,
                spritesheetPath,
              }),
            },
          ];
          if (sheetPngBuf && sheetPngBuf.length <= INLINE_PREVIEW_LIMIT) {
            content.push({
              kind: 'image',
              data: sheetPngBuf.toString('base64'),
              mimeType: 'image/png',
            });
          }

          return {
            ok: true,
            data: {
              action,
              outputDir: toPosixRel(safeOutDir, ctx.projectRoot),
              manifestPath: toPosixRel(manifestAbs, ctx.projectRoot),
              ...(spritesheetPath ? { spritesheetPath } : {}),
              frameWidth: ase.width,
              frameHeight: ase.height,
              frameCount: ase.frameCount,
              columns: cols,
              rows,
              tags: ase.tags,
              frames: frameFiles,
            },
            content,
          };
        }

        if (action === 'inspect_vox' || action === 'render_vox_preview') {
          if (!statSync(safeInput).isFile()) {
            return { ok: false, error: `Expected a MagicaVoxel .vox file: ${rawInput}` };
          }
          const vox = parseVoxBinary(readFileSync(safeInput));

          if (action === 'inspect_vox') {
            return {
              ok: true,
              data: {
                action,
                file: toPosixRel(safeInput, ctx.projectRoot),
                version: vox.version,
                sizeX: vox.sizeX,
                sizeY: vox.sizeY,
                sizeZ: vox.sizeZ,
                voxelCount: vox.voxelCount,
                hasCustomPalette: vox.hasCustomPalette,
              },
            };
          }

          const imageSize =
            typeof args['imageSize'] === 'number' && Number.isFinite(args['imageSize'])
              ? args['imageSize']
              : 256;
          const rendered = renderVoxIsometricRgba(vox, imageSize);
          const pngBuf = encodeRgbaPng(rendered.width, rendered.height, rendered.rgba);
          const rawOut =
            typeof args['outputPath'] === 'string' && args['outputPath'].trim()
              ? args['outputPath'].trim()
              : `${rawInput.replace(/\.[^./\\]+$/, '')}_iso.png`;
          const safeOut = resolveSafePath(rawOut, ctx);
          writeFileAtomic(safeOut, pngBuf);

          const content: ToolContentBlock[] = [
            {
              kind: 'text',
              text: JSON.stringify({
                ok: true,
                outputPath: toPosixRel(safeOut, ctx.projectRoot),
                voxelCount: vox.voxelCount,
                width: rendered.width,
                height: rendered.height,
              }),
            },
          ];
          if (pngBuf.length <= INLINE_PREVIEW_LIMIT) {
            content.push({
              kind: 'image',
              data: pngBuf.toString('base64'),
              mimeType: 'image/png',
            });
          }

          return {
            ok: true,
            data: {
              action,
              outputPath: toPosixRel(safeOut, ctx.projectRoot),
              sizeX: vox.sizeX,
              sizeY: vox.sizeY,
              sizeZ: vox.sizeZ,
              voxelCount: vox.voxelCount,
              width: rendered.width,
              height: rendered.height,
              pngBytes: pngBuf.length,
            },
            content,
          };
        }

        if (action === 'lint_game_assets') {
          const findings: AssetLintFinding[] = [];
          const st = lstatSync(safeInput);

          const scanPath = (target: string, depth: number) => {
            if (depth > 4 || findings.length >= 200) return;
            const lst = lstatSync(target);
            if (lst.isSymbolicLink()) return;
            if (lst.isFile()) {
              const ext = extname(target).toLowerCase();
              if (ext === '.png') {
                try {
                  findings.push(lintSinglePngAsset(target, ctx.projectRoot));
                } catch {
                  /* skip malformed PNG */
                }
              } else if (ext === '.glb') {
                findings.push({
                  file: toPosixRel(target, ctx.projectRoot),
                  kind: 'model_glb',
                  estimatedVramBytes: lst.size,
                  status: lst.size > 12 * 1024 * 1024 ? 'warning' : 'optimal',
                  issues:
                    lst.size > 12 * 1024 * 1024
                      ? [`Large single .glb payload (${(lst.size / (1024 * 1024)).toFixed(2)} MB).`]
                      : [],
                  recommendations:
                    lst.size > 12 * 1024 * 1024
                      ? ['Run `asset_gltf_optimize` to prune duplicate accessors and compress textures.']
                      : [],
                });
              }
              return;
            }
            if (lst.isDirectory()) {
              for (const child of readdirSync(target).sort()) {
                if (child.startsWith('.') || child === 'node_modules') continue;
                const childAbs = join(target, child);
                if (ctx.container.policy.path.isDenied(childAbs, ctx.projectRoot)) continue;
                scanPath(childAbs, depth + 1);
              }
            }
          };

          if (st.isFile() || st.isDirectory()) {
            scanPath(safeInput, 0);
          }

          const totalEstimatedVramBytes = findings.reduce((s, f) => s + f.estimatedVramBytes, 0);
          const warningCount = findings.filter((f) => f.status === 'warning').length;

          return {
            ok: true,
            data: {
              action,
              scannedTarget: toPosixRel(safeInput, ctx.projectRoot) || '.',
              assetCount: findings.length,
              optimalCount: findings.length - warningCount,
              warningCount,
              totalEstimatedVramMb: Number((totalEstimatedVramBytes / (1024 * 1024)).toFixed(3)),
              findings,
            },
          };
        }

        return { ok: false, error: `Unsupported action "${action}".` };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  });

  return [tool];
}
