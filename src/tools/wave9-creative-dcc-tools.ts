/**
 * FolderForge Wave 9 — Pure-TypeScript Creative, Photoshop/GIMP & Game Shader/VFX Tools.
 *
 * Provides zero-install, cross-platform (`win32`, `darwin`, `linux`) creative superpowers
 * even when external DCC apps are not installed on the host:
 *   1. `psd_gimp_layer_inspect_and_raster`:
 *      - Pure Node.js binary Adobe Photoshop `.psd` (`8BPS` v1 + `.psb` v2) parser:
 *        inspects header, color mode, full layer tree with UTF-16BE Unicode (`luni`) names,
 *        layer groups (`lsct`/`lsdk`), editable text detection (`TySh`), blend modes,
 *        bounds, opacity & visibility.
 *      - Decodes 8-bit Raw & Apple PackBits RLE pixel channels to extract individual
 *        layers into lossless `.png` assets + game engine JSON manifest, or composites
 *        visible layers / merged image data into a flattened `.png` preview!
 *      - Pure Node.js GIMP `.xcf` binary header inspector + PathPolicy-governed
 *        headless GIMP Script-Fu batch bridge (`gimp_batch_script`).
 *   2. `shader_and_vfx_author`:
 *      - Static analyzer & portability auditor across Godot 4 (`.gdshader`), GLSL,
 *        WGSL (WebGPU / Bevy), and HLSL (Unity URP / Unreal Custom Node).
 *      - Parameterized production shader template generator (`dissolve_burn`,
 *        `hologram_scanline`, `water_caustics_stylized`, `toon_cel_outline`,
 *        `hit_flash_damage`, `crt_retro_postfx`).
 *      - Deterministic pure-Node procedural 2D/3D Game VFX Flipbook Spritesheet
 *        renderer (`fireball_explosion`, `magic_portal_swirl`, `electric_spark_arc`,
 *        `healing_aura_ring`, `smoke_shockwave`, `sword_slash_arc`) -> `.png` + `.json` + Godot `.tres`.
 */

import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, join, relative, sep } from 'node:path';

import { encodeRgbaPng } from './creative-game-2d-tools.js';
import { defineTool } from './registry.js';
import type { FrozenTool } from './schema-lock.js';
import type {
  RiskLevel,
  ToolContentBlock,
  ToolContext,
  ToolDefinition,
  ToolResult,
} from '../core/types.js';

export const FROZEN_WAVE9_CREATIVE_DCC_TOOLS: readonly FrozenTool[] = [
  { name: 'psd_gimp_layer_inspect_and_raster', mutates: true, risk: 'MEDIUM' },
  { name: 'shader_and_vfx_author', mutates: true, risk: 'MEDIUM' },
] as const;

const MAX_PSD_FILE_BYTES = 192 * 1024 * 1024; // 192 MiB binary guard
const MAX_CANVAS_DIMENSION = 8192;
const MAX_TOTAL_PIXELS = 33_554_432; // 128 MiB RGBA guard
const INLINE_PREVIEW_MAX_BYTES = Math.floor(1.5 * 1024 * 1024);

// ---------------------------------------------------------------------------
// Safe Path & Atomic File Helpers
// ---------------------------------------------------------------------------

function resolveSafePath(rawPath: string, ctx: ToolContext): string {
  if (!rawPath || rawPath.includes('\0')) {
    throw new Error('Invalid path: empty or NUL-containing paths are forbidden.');
  }
  return ctx.container.policy.path.resolveSafe(rawPath, ctx.projectRoot);
}

function toPosixRelative(absPath: string, projectRoot: string): string {
  return relative(projectRoot, absPath).split(sep).join('/').replaceAll('\\', '/');
}

function sanitizeLayerFilename(raw: string, index: number): string {
  const cleaned = raw
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9_.-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  const prefix = String(index).padStart(3, '0');
  return `${prefix}_${cleaned || 'layer'}`;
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
// Adobe Photoshop (.psd / .psb 8BPS) Pure-Node Binary Parser & RLE Decoder
// ---------------------------------------------------------------------------

export type PsdColorModeName =
  | 'Bitmap'
  | 'Grayscale'
  | 'Indexed'
  | 'RGB'
  | 'CMYK'
  | 'Multichannel'
  | 'Duotone'
  | 'Lab'
  | 'Unknown';

const PSD_COLOR_MODES: Readonly<Record<number, PsdColorModeName>> = {
  0: 'Bitmap',
  1: 'Grayscale',
  2: 'Indexed',
  3: 'RGB',
  4: 'CMYK',
  7: 'Multichannel',
  8: 'Duotone',
  9: 'Lab',
};

const PSD_BLEND_MODES: Readonly<Record<string, string>> = {
  'norm': 'normal',
  'diss': 'dissolve',
  'dark': 'darken',
  'mul ': 'multiply',
  'idiv': 'color_burn',
  'lbrn': 'linear_burn',
  'dkCl': 'darker_color',
  'lite': 'lighten',
  'scrn': 'screen',
  'div ': 'color_dodge',
  'lddg': 'linear_dodge_add',
  'lgCl': 'lighter_color',
  'over': 'overlay',
  'sLit': 'soft_light',
  'hLit': 'hard_light',
  'vLit': 'vivid_light',
  'lLit': 'linear_light',
  'pLit': 'pin_light',
  'hMix': 'hard_mix',
  'diff': 'difference',
  'smud': 'exclusion',
  'fsub': 'subtract',
  'fdiv': 'divide',
  'hue ': 'hue',
  'sat ': 'saturation',
  'colr': 'color',
  'lum ': 'luminosity',
  'pass': 'pass_through',
};

export interface PsdChannelDescriptor {
  readonly channelId: number;
  readonly dataLength: number;
}

export interface PsdLayerMetadata {
  readonly index: number;
  readonly name: string;
  readonly top: number;
  readonly left: number;
  readonly bottom: number;
  readonly right: number;
  readonly width: number;
  readonly height: number;
  readonly opacity: number;
  readonly opacityPercent: number;
  readonly visible: boolean;
  readonly clipping: boolean;
  readonly blendModeKey: string;
  readonly blendMode: string;
  readonly kind: 'pixel' | 'group_open' | 'group_closed' | 'group_end' | 'text';
  readonly channels: readonly PsdChannelDescriptor[];
}

interface InternalPsdLayerRecord {
  readonly meta: PsdLayerMetadata;
  readonly channelOffsets: ReadonlyArray<{
    readonly channelId: number;
    readonly offset: number;
    readonly length: number;
  }>;
}

export interface ParsedPsdDocument {
  readonly format: 'PSD' | 'PSB';
  readonly version: 1 | 2;
  readonly width: number;
  readonly height: number;
  readonly channels: number;
  readonly bitDepth: number;
  readonly colorModeCode: number;
  readonly colorMode: PsdColorModeName;
  readonly hasMergedAlpha: boolean;
  readonly layers: readonly PsdLayerMetadata[];
  readonly compositeDataOffset: number;
  readonly internalLayers: readonly InternalPsdLayerRecord[];
}

function readLengthField(buf: Buffer, offset: number, isPsb: boolean): { value: number; next: number } {
  if (isPsb) {
    if (offset + 8 > buf.length) {
      throw new Error('Truncated PSB 64-bit length field.');
    }
    const bigVal = buf.readBigUInt64BE(offset);
    if (bigVal > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error('PSB section exceeds safe integer bounds.');
    }
    return { value: Number(bigVal), next: offset + 8 };
  }
  if (offset + 4 > buf.length) {
    throw new Error('Truncated PSD 32-bit length field.');
  }
  return { value: buf.readUInt32BE(offset), next: offset + 4 };
}

/**
 * Decode Apple PackBits RLE stream (used by Photoshop Compression = 1).
 */
export function decodePackBitsScanline(
  src: Buffer,
  srcOffset: number,
  compressedBytes: number,
  expectedLength: number,
): Uint8Array {
  const out = new Uint8Array(expectedLength);
  let inPos = srcOffset;
  const inEnd = Math.min(src.length, srcOffset + compressedBytes);
  let outPos = 0;

  while (inPos < inEnd && outPos < expectedLength) {
    const headerUnsigned = src[inPos] ?? 0;
    inPos += 1;
    const n = headerUnsigned > 127 ? headerUnsigned - 256 : headerUnsigned;

    if (n >= 0) {
      // Copy next (n + 1) literal bytes
      const count = n + 1;
      for (let i = 0; i < count && inPos < inEnd && outPos < expectedLength; i++) {
        out[outPos] = src[inPos] ?? 0;
        outPos += 1;
        inPos += 1;
      }
    } else if (n !== -128) {
      // Repeat next byte (1 - n) times
      const count = 1 - n;
      const repeatByte = src[inPos] ?? 0;
      inPos += 1;
      for (let i = 0; i < count && outPos < expectedLength; i++) {
        out[outPos] = repeatByte;
        outPos += 1;
      }
    }
    // n === -128 is a no-op per PackBits spec
  }

  return out;
}

function decodePsdChannelPlane(
  buf: Buffer,
  offset: number,
  dataLength: number,
  width: number,
  height: number,
  isPsb: boolean,
): Uint8Array {
  const pixelCount = width * height;
  if (pixelCount === 0) {
    return new Uint8Array(0);
  }
  if (offset + 2 > buf.length || dataLength < 2) {
    return new Uint8Array(pixelCount);
  }

  const compression = buf.readUInt16BE(offset);
  const bodyStart = offset + 2;
  const bodyEnd = Math.min(buf.length, offset + dataLength);

  if (compression === 0) {
    // Raw uncompressed planar bytes
    const out = new Uint8Array(pixelCount);
    const available = Math.max(0, Math.min(pixelCount, bodyEnd - bodyStart));
    for (let i = 0; i < available; i++) {
      out[i] = buf[bodyStart + i] ?? 0;
    }
    return out;
  }

  if (compression === 1) {
    // RLE (PackBits): starts with `height` scanline byte counts (uint16BE for PSD, uint32BE for PSB)
    const countEntrySize = isPsb ? 4 : 2;
    const tableBytes = height * countEntrySize;
    if (bodyStart + tableBytes > bodyEnd) {
      throw new Error('Truncated PSD RLE scanline byte-count table.');
    }
    const rowLengths: number[] = [];
    for (let row = 0; row < height; row++) {
      const entryOffset = bodyStart + row * countEntrySize;
      const rowLen = isPsb ? buf.readUInt32BE(entryOffset) : buf.readUInt16BE(entryOffset);
      rowLengths.push(rowLen);
    }

    const out = new Uint8Array(pixelCount);
    let cursor = bodyStart + tableBytes;
    for (let row = 0; row < height; row++) {
      const rowCompBytes = rowLengths[row] ?? 0;
      const decodedRow = decodePackBitsScanline(buf, cursor, rowCompBytes, width);
      out.set(decodedRow, row * width);
      cursor += rowCompBytes;
    }
    return out;
  }

  throw new Error(
    `Unsupported PSD channel compression ${compression} (supported: 0=Raw, 1=PackBits RLE). Re-save PSD without ZIP prediction or export 8-bit RGB.`,
  );
}

export function parsePsdBinary(buf: Buffer): ParsedPsdDocument {
  if (buf.length < 26) {
    throw new Error('Invalid PSD buffer: shorter than 26-byte 8BPS header.');
  }
  if (buf.length > MAX_PSD_FILE_BYTES) {
    throw new Error(`PSD exceeds maximum allowed file size (${MAX_PSD_FILE_BYTES} bytes).`);
  }

  const signature = buf.subarray(0, 4).toString('ascii');
  if (signature !== '8BPS') {
    throw new Error(`Invalid PSD signature "${signature}": expected "8BPS".`);
  }

  const versionRaw = buf.readUInt16BE(4);
  if (versionRaw !== 1 && versionRaw !== 2) {
    throw new Error(`Unsupported PSD version ${versionRaw}: expected 1 (PSD) or 2 (PSB).`);
  }
  const isPsb = versionRaw === 2;
  const channels = buf.readUInt16BE(12);
  const height = buf.readUInt32BE(14);
  const width = buf.readUInt32BE(18);
  const bitDepth = buf.readUInt16BE(22);
  const colorModeCode = buf.readUInt16BE(24);
  const colorMode: PsdColorModeName = PSD_COLOR_MODES[colorModeCode] ?? 'Unknown';

  if (width < 1 || height < 1 || width > MAX_CANVAS_DIMENSION || height > MAX_CANVAS_DIMENSION) {
    throw new Error(`Unsupported PSD canvas dimensions: ${width}x${height}.`);
  }
  if (width * height > MAX_TOTAL_PIXELS) {
    throw new Error(`PSD canvas pixel count exceeds safety limit (${width}x${height}).`);
  }

  let cursor = 26;

  // Section 2: Color Mode Data
  if (cursor + 4 > buf.length) throw new Error('Truncated PSD Color Mode Data section.');
  const colorModeLen = buf.readUInt32BE(cursor);
  cursor += 4 + colorModeLen;

  // Section 3: Image Resources
  if (cursor + 4 > buf.length) throw new Error('Truncated PSD Image Resources section.');
  const imageResourcesLen = buf.readUInt32BE(cursor);
  cursor += 4 + imageResourcesLen;

  // Section 4: Layer and Mask Information
  const layerMaskLenField = readLengthField(buf, cursor, isPsb);
  const layerMaskSectionStart = layerMaskLenField.next;
  const layerMaskSectionEnd = layerMaskSectionStart + layerMaskLenField.value;
  if (layerMaskSectionEnd > buf.length) {
    throw new Error('Truncated PSD Layer and Mask Information section.');
  }

  const layers: PsdLayerMetadata[] = [];
  const internalLayers: InternalPsdLayerRecord[] = [];
  let hasMergedAlpha = false;

  if (layerMaskLenField.value > 0) {
    const layerInfoLenField = readLengthField(buf, layerMaskSectionStart, isPsb);
    let pos = layerInfoLenField.next;
    const layerInfoEnd = pos + layerInfoLenField.value;

    if (layerInfoLenField.value > 0 && pos + 2 <= layerInfoEnd) {
      const rawLayerCount = buf.readInt16BE(pos);
      pos += 2;
      hasMergedAlpha = rawLayerCount < 0;
      const layerCount = Math.abs(rawLayerCount);

      const pendingMeta: PsdLayerMetadata[] = [];

      for (let idx = 0; idx < layerCount; idx++) {
        if (pos + 18 > layerInfoEnd) {
          throw new Error(`Truncated PSD layer record at index ${idx}.`);
        }
        const top = buf.readInt32BE(pos);
        const left = buf.readInt32BE(pos + 4);
        const bottom = buf.readInt32BE(pos + 8);
        const right = buf.readInt32BE(pos + 12);
        const numChannels = buf.readUInt16BE(pos + 16);
        pos += 18;

        const layerWidth = Math.max(0, right - left);
        const layerHeight = Math.max(0, bottom - top);
        const chanDescs: PsdChannelDescriptor[] = [];

        for (let c = 0; c < numChannels; c++) {
          if (pos + (isPsb ? 10 : 6) > layerInfoEnd) {
            throw new Error(`Truncated PSD channel descriptor on layer ${idx}.`);
          }
          const channelId = buf.readInt16BE(pos);
          pos += 2;
          const chanLenField = readLengthField(buf, pos, isPsb);
          pos = chanLenField.next;
          chanDescs.push({ channelId, dataLength: chanLenField.value });
        }

        if (pos + 16 > layerInfoEnd) {
          throw new Error(`Truncated PSD blend header on layer ${idx}.`);
        }
        const blendSig = buf.subarray(pos, pos + 4).toString('ascii');
        if (blendSig !== '8BIM') {
          throw new Error(`Invalid PSD layer blend signature "${blendSig}" on layer ${idx}.`);
        }
        const blendModeKey = buf.subarray(pos + 4, pos + 8).toString('ascii');
        const opacity = buf[pos + 8] ?? 255;
        const clipping = (buf[pos + 9] ?? 0) !== 0;
        const flags = buf[pos + 10] ?? 0;
        const visible = (flags & 0x02) === 0;
        const extraDataLen = buf.readUInt32BE(pos + 12);
        pos += 16;

        const extraStart = pos;
        const extraEnd = extraStart + extraDataLen;
        if (extraEnd > layerInfoEnd) {
          throw new Error(`Truncated PSD extra data on layer ${idx}.`);
        }

        // Skip Layer Mask Data + Layer Blending Ranges
        let extraCursor = extraStart;
        if (extraCursor + 4 <= extraEnd) {
          const maskLen = buf.readUInt32BE(extraCursor);
          extraCursor += 4 + maskLen;
        }
        if (extraCursor + 4 <= extraEnd) {
          const rangesLen = buf.readUInt32BE(extraCursor);
          extraCursor += 4 + rangesLen;
        }

        // Pascal layer name (padded to multiple of 4 bytes)
        let layerName = `Layer_${idx}`;
        if (extraCursor < extraEnd) {
          const nameLen = buf[extraCursor] ?? 0;
          const nameBytesStart = extraCursor + 1;
          const nameBytesEnd = Math.min(extraEnd, nameBytesStart + nameLen);
          layerName = buf.subarray(nameBytesStart, nameBytesEnd).toString('latin1');
          const paddedPascalLen = Math.ceil((1 + nameLen) / 4) * 4;
          extraCursor += paddedPascalLen;
        }

        // Additional Layer Information blocks ('8BIM' / '8B64')
        let layerKind: PsdLayerMetadata['kind'] = 'pixel';
        while (extraCursor + 12 <= extraEnd) {
          const addSig = buf.subarray(extraCursor, extraCursor + 4).toString('ascii');
          if (addSig !== '8BIM' && addSig !== '8B64') break;
          const addKey = buf.subarray(extraCursor + 4, extraCursor + 8).toString('ascii');
          const is64BitAdditional =
            isPsb &&
            (addKey === 'LMsk' ||
              addKey === 'Lr16' ||
              addKey === 'Lr32' ||
              addKey === 'Layr' ||
              addKey === 'Mt16' ||
              addKey === 'Mt32' ||
              addKey === 'Mtrn' ||
              addKey === 'Alph' ||
              addKey === 'FMsk' ||
              addKey === 'lnk2' ||
              addKey === 'FEid' ||
              addKey === 'FXid' ||
              addKey === 'PxSD');
          const addLenField = readLengthField(buf, extraCursor + 8, is64BitAdditional);
          const blockStart = addLenField.next;
          const blockEnd = Math.min(extraEnd, blockStart + addLenField.value);

          if (addKey === 'luni' && blockStart + 4 <= blockEnd) {
            const charCount = buf.readUInt32BE(blockStart);
            const byteLen = Math.min(blockEnd - (blockStart + 4), charCount * 2);
            const utf16Be = buf.subarray(blockStart + 4, blockStart + 4 + byteLen);
            const swapped = Buffer.alloc(utf16Be.length);
            for (let b = 0; b + 1 < utf16Be.length; b += 2) {
              swapped[b] = utf16Be[b + 1] ?? 0;
              swapped[b + 1] = utf16Be[b] ?? 0;
            }
            const decodedName = swapped.toString('utf16le').replace(/\0+$/g, '');
            if (decodedName.length > 0) {
              layerName = decodedName;
            }
          } else if ((addKey === 'lsct' || addKey === 'lsdk') && blockStart + 4 <= blockEnd) {
            const sectionType = buf.readUInt32BE(blockStart);
            if (sectionType === 1) layerKind = 'group_open';
            else if (sectionType === 2) layerKind = 'group_closed';
            else if (sectionType === 3) layerKind = 'group_end';
          } else if (addKey === 'TySh' && layerKind === 'pixel') {
            layerKind = 'text';
          }

          const alignedLen =
            addLenField.value % 2 !== 0 ? addLenField.value + 1 : addLenField.value;
          extraCursor = blockStart + alignedLen;
        }

        pendingMeta.push({
          index: idx,
          name: layerName,
          top,
          left,
          bottom,
          right,
          width: layerWidth,
          height: layerHeight,
          opacity,
          opacityPercent: Math.round((opacity / 255) * 1000) / 10,
          visible,
          clipping,
          blendModeKey,
          blendMode: PSD_BLEND_MODES[blendModeKey] ?? blendModeKey.trim(),
          kind: layerKind,
          channels: chanDescs,
        });

        pos = extraEnd;
      }

      // Immediately after all layer records come the Channel Image Data blocks in the exact same order!
      for (const meta of pendingMeta) {
        const channelOffsets: Array<{ channelId: number; offset: number; length: number }> = [];
        for (const ch of meta.channels) {
          channelOffsets.push({
            channelId: ch.channelId,
            offset: pos,
            length: ch.dataLength,
          });
          pos += ch.dataLength;
        }
        layers.push(meta);
        internalLayers.push({ meta, channelOffsets });
      }
    }
  }

  return {
    format: isPsb ? 'PSB' : 'PSD',
    version: versionRaw,
    width,
    height,
    channels,
    bitDepth,
    colorModeCode,
    colorMode,
    hasMergedAlpha,
    layers,
    compositeDataOffset: layerMaskSectionEnd,
    internalLayers,
  };
}

function decodeLayerToRgba(
  buf: Buffer,
  doc: ParsedPsdDocument,
  record: InternalPsdLayerRecord,
): Uint8Array | null {
  const { width, height } = record.meta;
  if (width < 1 || height < 1) return null;
  if (doc.bitDepth !== 8) {
    throw new Error(
      `Layer raster extraction supports 8-bit PSD channels (found ${doc.bitDepth}-bit). Convert to 8 Bits/Channel or mount photoshop-mcp.`,
    );
  }
  if (doc.colorModeCode !== 3 && doc.colorModeCode !== 1) {
    throw new Error(
      `Layer raster extraction supports RGB (3) and Grayscale (1) PSD files (found ${doc.colorMode}).`,
    );
  }

  const isPsb = doc.version === 2;
  const planes = new Map<number, Uint8Array>();
  for (const ch of record.channelOffsets) {
    if (ch.channelId === 0 || ch.channelId === 1 || ch.channelId === 2 || ch.channelId === -1) {
      planes.set(
        ch.channelId,
        decodePsdChannelPlane(buf, ch.offset, ch.length, width, height, isPsb),
      );
    }
  }

  const pixelCount = width * height;
  const rgba = new Uint8Array(pixelCount * 4);
  const rPlane = planes.get(0);
  const gPlane = doc.colorModeCode === 1 ? rPlane : planes.get(1);
  const bPlane = doc.colorModeCode === 1 ? rPlane : planes.get(2);
  const aPlane = planes.get(-1);

  for (let i = 0; i < pixelCount; i++) {
    const dst = i * 4;
    rgba[dst] = rPlane ? (rPlane[i] ?? 0) : 0;
    rgba[dst + 1] = gPlane ? (gPlane[i] ?? 0) : 0;
    rgba[dst + 2] = bPlane ? (bPlane[i] ?? 0) : 0;
    rgba[dst + 3] = aPlane ? (aPlane[i] ?? 255) : 255;
  }

  return rgba;
}

function blendChannelValue(mode: string, base: number, src: number): number {
  const b = base / 255;
  const s = src / 255;
  switch (mode) {
    case 'multiply':
      return clampByte(b * s * 255);
    case 'screen':
      return clampByte((1 - (1 - b) * (1 - s)) * 255);
    case 'linear_dodge_add':
      return clampByte(Math.min(1, b + s) * 255);
    case 'overlay':
      return clampByte((b < 0.5 ? 2 * b * s : 1 - 2 * (1 - b) * (1 - s)) * 255);
    case 'darken':
      return Math.min(base, src);
    case 'lighten':
      return Math.max(base, src);
    case 'difference':
      return Math.abs(base - src);
    default:
      return src;
  }
}

function compositePsdLayersToCanvas(buf: Buffer, doc: ParsedPsdDocument): Uint8Array {
  const canvas = new Uint8Array(doc.width * doc.height * 4);

  // Photoshop stores layers bottom-to-top in the Layer Records!
  for (const record of doc.internalLayers) {
    const meta = record.meta;
    if (!meta.visible) continue;
    if (meta.kind === 'group_open' || meta.kind === 'group_closed' || meta.kind === 'group_end') {
      continue;
    }
    if (meta.width < 1 || meta.height < 1 || meta.opacity === 0) continue;

    const layerRgba = decodeLayerToRgba(buf, doc, record);
    if (!layerRgba) continue;

    const layerOpacity = meta.opacity / 255;
    for (let ly = 0; ly < meta.height; ly++) {
      const cy = meta.top + ly;
      if (cy < 0 || cy >= doc.height) continue;
      for (let lx = 0; lx < meta.width; lx++) {
        const cx = meta.left + lx;
        if (cx < 0 || cx >= doc.width) continue;

        const sIdx = (ly * meta.width + lx) * 4;
        const srcA = ((layerRgba[sIdx + 3] ?? 0) / 255) * layerOpacity;
        if (srcA <= 0) continue;

        const dIdx = (cy * doc.width + cx) * 4;
        const dstA = (canvas[dIdx + 3] ?? 0) / 255;
        const outA = srcA + dstA * (1 - srcA);
        if (outA <= 0) continue;

        const sR = layerRgba[sIdx] ?? 0;
        const sG = layerRgba[sIdx + 1] ?? 0;
        const sB = layerRgba[sIdx + 2] ?? 0;

        const dR = canvas[dIdx] ?? 0;
        const dG = canvas[dIdx + 1] ?? 0;
        const dB = canvas[dIdx + 2] ?? 0;

        const blendedR = blendChannelValue(meta.blendMode, dR, sR);
        const blendedG = blendChannelValue(meta.blendMode, dG, sG);
        const blendedB = blendChannelValue(meta.blendMode, dB, sB);

        // Porter-Duff source-over with blend mode mix
        const mixR = dstA * blendedR + (1 - dstA) * sR;
        const mixG = dstA * blendedG + (1 - dstA) * sG;
        const mixB = dstA * blendedB + (1 - dstA) * sB;

        canvas[dIdx] = clampByte((srcA * mixR + dstA * dR * (1 - srcA)) / outA);
        canvas[dIdx + 1] = clampByte((srcA * mixG + dstA * dG * (1 - srcA)) / outA);
        canvas[dIdx + 2] = clampByte((srcA * mixB + dstA * dB * (1 - srcA)) / outA);
        canvas[dIdx + 3] = clampByte(outA * 255);
      }
    }
  }

  return canvas;
}

function decodePsdMergedCompositeToCanvas(buf: Buffer, doc: ParsedPsdDocument): Uint8Array | null {
  const offset = doc.compositeDataOffset;
  if (offset + 2 > buf.length || doc.bitDepth !== 8) return null;
  if (doc.colorModeCode !== 3 && doc.colorModeCode !== 1) return null;

  const compression = buf.readUInt16BE(offset);
  const isPsb = doc.version === 2;
  const pixelCount = doc.width * doc.height;
  const numPlanes = Math.min(doc.channels, doc.colorModeCode === 1 ? 2 : 4);
  if (numPlanes < 1) return null;

  let cursor = offset + 2;
  const planes: Uint8Array[] = [];

  if (compression === 0) {
    for (let c = 0; c < numPlanes; c++) {
      const plane = new Uint8Array(pixelCount);
      const avail = Math.max(0, Math.min(pixelCount, buf.length - cursor));
      for (let i = 0; i < avail; i++) {
        plane[i] = buf[cursor + i] ?? 0;
      }
      cursor += pixelCount;
      planes.push(plane);
    }
  } else if (compression === 1) {
    const entrySize = isPsb ? 4 : 2;
    const totalRows = doc.height * numPlanes;
    const tableBytes = totalRows * entrySize;
    if (cursor + tableBytes > buf.length) return null;

    const rowByteCounts: number[] = [];
    for (let r = 0; r < totalRows; r++) {
      const pos = cursor + r * entrySize;
      rowByteCounts.push(isPsb ? buf.readUInt32BE(pos) : buf.readUInt16BE(pos));
    }
    cursor += tableBytes;

    for (let c = 0; c < numPlanes; c++) {
      const plane = new Uint8Array(pixelCount);
      for (let y = 0; y < doc.height; y++) {
        const compBytes = rowByteCounts[c * doc.height + y] ?? 0;
        const rowPixels = decodePackBitsScanline(buf, cursor, compBytes, doc.width);
        plane.set(rowPixels, y * doc.width);
        cursor += compBytes;
      }
      planes.push(plane);
    }
  } else {
    return null;
  }

  const rgba = new Uint8Array(pixelCount * 4);
  const rP = planes[0];
  const gP = doc.colorModeCode === 1 ? rP : planes[1];
  const bP = doc.colorModeCode === 1 ? rP : planes[2];
  const aP = doc.colorModeCode === 1 ? planes[1] : planes[3];

  for (let i = 0; i < pixelCount; i++) {
    const dst = i * 4;
    rgba[dst] = rP ? (rP[i] ?? 0) : 0;
    rgba[dst + 1] = gP ? (gP[i] ?? 0) : 0;
    rgba[dst + 2] = bP ? (bP[i] ?? 0) : 0;
    rgba[dst + 3] = aP ? (aP[i] ?? 255) : 255;
  }
  return rgba;
}

// ---------------------------------------------------------------------------
// GIMP (.xcf) Pure-Node Binary Header Inspector
// ---------------------------------------------------------------------------

export interface ParsedXcfHeader {
  readonly magic: string;
  readonly versionTag: string;
  readonly versionNumber: number;
  readonly width: number;
  readonly height: number;
  readonly baseTypeCode: number;
  readonly colorMode: 'RGB' | 'Grayscale' | 'Indexed' | 'Unknown';
  readonly precisionCode?: number | undefined;
}

export function parseXcfHeader(buf: Buffer): ParsedXcfHeader {
  if (buf.length < 26) {
    throw new Error('Invalid GIMP XCF buffer: shorter than 26-byte header.');
  }
  const magic = buf.subarray(0, 9).toString('ascii');
  if (magic !== 'gimp xcf ') {
    throw new Error(`Invalid GIMP XCF magic "${magic}": expected "gimp xcf ".`);
  }
  const versionRaw = buf.subarray(9, 13).toString('ascii');
  const nulByte = buf[13] ?? 255;
  if (nulByte !== 0) {
    throw new Error('Malformed GIMP XCF version terminator.');
  }
  const versionNumber =
    versionRaw === 'file'
      ? 0
      : /^v\d{3}$/.test(versionRaw)
        ? Number.parseInt(versionRaw.slice(1), 10)
        : -1;
  if (versionNumber < 0) {
    throw new Error(`Unsupported GIMP XCF version tag "${versionRaw}".`);
  }

  const width = buf.readUInt32BE(14);
  const height = buf.readUInt32BE(18);
  const baseTypeCode = buf.readUInt32BE(22);
  const colorMode: ParsedXcfHeader['colorMode'] =
    baseTypeCode === 0
      ? 'RGB'
      : baseTypeCode === 1
        ? 'Grayscale'
        : baseTypeCode === 2
          ? 'Indexed'
          : 'Unknown';

  const precisionCode =
    versionNumber >= 4 && buf.length >= 30 ? buf.readUInt32BE(26) : undefined;

  return {
    magic: magic.trim(),
    versionTag: versionRaw,
    versionNumber,
    width,
    height,
    baseTypeCode,
    colorMode,
    ...(precisionCode !== undefined ? { precisionCode } : {}),
  };
}

// ---------------------------------------------------------------------------
// Shader Static Analyzer, Multi-Engine Generator & Procedural VFX Flipbook
// ---------------------------------------------------------------------------

export type ShaderDialect = 'godot4' | 'glsl' | 'wgsl' | 'hlsl';

export type ShaderTemplatePreset =
  | 'dissolve_burn'
  | 'hologram_scanline'
  | 'water_caustics_stylized'
  | 'toon_cel_outline'
  | 'hit_flash_damage'
  | 'crt_retro_postfx';

export type VfxFlipbookPreset =
  | 'fireball_explosion'
  | 'magic_portal_swirl'
  | 'electric_spark_arc'
  | 'healing_aura_ring'
  | 'smoke_shockwave'
  | 'sword_slash_arc';

export interface ShaderAnalysisReport {
  readonly detectedDialect: ShaderDialect;
  readonly lineCount: number;
  readonly shaderTypeOrStage: string;
  readonly uniforms: readonly string[];
  readonly textures: readonly string[];
  readonly entryPoints: readonly string[];
  readonly mathInstructionEstimate: number;
  readonly dynamicBranchCount: number;
  readonly warnings: readonly string[];
}

export function analyzeShaderSource(
  code: string,
  hintDialect?: ShaderDialect | undefined,
): ShaderAnalysisReport {
  const lines = code.split(/\r?\n/);
  let dialect: ShaderDialect = hintDialect ?? 'glsl';
  if (!hintDialect) {
    if (/\bshader_type\s+(?:spatial|canvas_item|particles|sky|fog)\b/.test(code)) {
      dialect = 'godot4';
    } else if (/@vertex\b|@fragment\b|@compute\b|\bfn\s+\w+\s*\(/.test(code)) {
      dialect = 'wgsl';
    } else if (/\bSV_Target\b|\bSV_Position\b|\bcbuffer\b|\bHLSLPROGRAM\b/.test(code)) {
      dialect = 'hlsl';
    }
  }

  let shaderTypeOrStage = 'generic';
  const gdTypeMatch = code.match(/\bshader_type\s+([a-z_]+)\s*;/);
  if (gdTypeMatch?.[1]) {
    shaderTypeOrStage = gdTypeMatch[1];
  } else if (dialect === 'wgsl') {
    const stages: string[] = [];
    if (/@vertex\b/.test(code)) stages.push('vertex');
    if (/@fragment\b/.test(code)) stages.push('fragment');
    if (/@compute\b/.test(code)) stages.push('compute');
    shaderTypeOrStage = stages.join('+') || 'wgsl-module';
  } else if (/\bgl_FragColor\b|\bfragColor\b|\bSV_Target\b/.test(code)) {
    shaderTypeOrStage = 'fragment';
  } else if (/\bgl_Position\b|\bSV_Position\b/.test(code)) {
    shaderTypeOrStage = 'vertex';
  }

  const uniforms = new Set<string>();
  const textures = new Set<string>();
  const entryPoints = new Set<string>();

  for (const m of code.matchAll(/\buniform\s+([A-Za-z0-9_]+)\s+([A-Za-z0-9_]+)/g)) {
    const uType = m[1] ?? '';
    const uName = m[2] ?? '';
    if (uName) {
      uniforms.add(`${uName}:${uType}`);
      if (/sampler|texture/i.test(uType)) {
        textures.add(uName);
      }
    }
  }

  for (const m of code.matchAll(/@group\(\d+\)\s*@binding\(\d+\)\s*var(?:<[^>]+>)?\s+([A-Za-z0-9_]+)\s*:\s*([A-Za-z0-9_<>]+)/g)) {
    const bName = m[1] ?? '';
    const bType = m[2] ?? '';
    if (bName) {
      uniforms.add(`${bName}:${bType}`);
      if (/texture|sampler/i.test(bType)) {
        textures.add(bName);
      }
    }
  }

  for (const m of code.matchAll(/\bTexture2D\s+([A-Za-z0-9_]+)/g)) {
    if (m[1]) {
      textures.add(m[1]);
      uniforms.add(`${m[1]}:Texture2D`);
    }
  }

  for (const m of code.matchAll(/\b(?:void|fn|float4)\s+(vertex|fragment|light|main|vs_main|fs_main|cs_main|frag|vert)\s*\(/g)) {
    if (m[1]) entryPoints.add(m[1]);
  }

  const mathMatches = code.match(
    /\b(?:sin|cos|tan|pow|exp|log|sqrt|inversesqrt|normalize|length|distance|dot|cross|mix|lerp|smoothstep|clamp|step|fract)\s*\(/g,
  );
  const branchMatches = code.match(/\b(?:if|for|while|switch)\s*\(/g);

  const warnings: string[] = [];
  if (dialect === 'godot4') {
    if (/\bhint_albedo\b/.test(code)) {
      warnings.push(
        'Godot 3 legacy hint_albedo detected — replace with `: source_color` for Godot 4.x compatibility.',
      );
    }
    if (/\bTEXTURE_PIXEL_SIZE\b/.test(code) && shaderTypeOrStage === 'spatial') {
      warnings.push(
        'TEXTURE_PIXEL_SIZE is only built-in for `canvas_item` shaders, not `spatial` 3D shaders.',
      );
    }
    if (!gdTypeMatch) {
      warnings.push('Missing `shader_type <canvas_item|spatial|particles|sky|fog>;` header.');
    }
  }
  if ((branchMatches?.length ?? 0) >= 6) {
    warnings.push(
      `High dynamic branch count (${branchMatches?.length ?? 0}) — prefer step()/smoothstep()/mix() to prevent GPU warp divergence.`,
    );
  }
  if (/\bdiscard\s*;/.test(code) && dialect === 'godot4' && shaderTypeOrStage === 'spatial') {
    warnings.push(
      '`discard;` disables Early-Z depth optimization on mobile Tile-Based Deferred Renderers; use `ALPHA_SCISSOR_THRESHOLD` when possible.',
    );
  }

  return {
    detectedDialect: dialect,
    lineCount: lines.length,
    shaderTypeOrStage,
    uniforms: [...uniforms],
    textures: [...textures],
    entryPoints: [...entryPoints],
    mathInstructionEstimate: mathMatches?.length ?? 0,
    dynamicBranchCount: branchMatches?.length ?? 0,
    warnings,
  };
}

export function generateShaderTemplateSource(
  preset: ShaderTemplatePreset,
  dialect: ShaderDialect,
): { source: string; extension: string; summary: string } {
  if (dialect === 'godot4') {
    switch (preset) {
      case 'dissolve_burn':
        return {
          extension: '.gdshader',
          summary: 'Godot 4 emissive edge-burn noise dissolve shader (2D/UI & Sprite ready)',
          source: [
            'shader_type canvas_item;',
            '',
            'uniform sampler2D noise_tex : repeat_enable;',
            'uniform float dissolve_amount : hint_range(0.0, 1.0) = 0.35;',
            'uniform float edge_width : hint_range(0.0, 0.25) = 0.06;',
            'uniform vec4 burn_color : source_color = vec4(1.0, 0.42, 0.08, 1.0);',
            'uniform float glow_intensity : hint_range(1.0, 8.0) = 3.2;',
            '',
            'void fragment() {',
            '  vec4 base = texture(TEXTURE, UV) * COLOR;',
            '  float n = texture(noise_tex, UV).r;',
            '  float alpha_mask = smoothstep(dissolve_amount - 0.01, dissolve_amount + 0.01, n);',
            '  float burn_band = smoothstep(dissolve_amount + edge_width, dissolve_amount, n) * alpha_mask;',
            '  vec3 rgb = mix(base.rgb, burn_color.rgb * glow_intensity, burn_band);',
            '  COLOR = vec4(rgb, base.a * alpha_mask);',
            '}',
            '',
          ].join('\n'),
        };
      case 'hologram_scanline':
        return {
          extension: '.gdshader',
          summary: 'Godot 4 3D Spatial Fresnel rim + animated sci-fi hologram scanlines',
          source: [
            'shader_type spatial;',
            'render_mode blend_add, depth_draw_opaque, cull_disabled, unshaded;',
            '',
            'uniform vec4 holo_tint : source_color = vec4(0.18, 0.92, 0.72, 0.85);',
            'uniform float scanline_density : hint_range(10.0, 300.0) = 120.0;',
            'uniform float scroll_speed : hint_range(0.0, 10.0) = 2.4;',
            'uniform float fresnel_power : hint_range(0.5, 8.0) = 2.8;',
            '',
            'void fragment() {',
            '  float ndotv = clamp(dot(NORMAL, VIEW), 0.0, 1.0);',
            '  float fresnel = pow(1.0 - ndotv, fresnel_power);',
            '  float scan = 0.65 + 0.35 * sin((UV.y + TIME * scroll_speed * 0.1) * scanline_density);',
            '  ALBEDO = holo_tint.rgb * (fresnel * 1.8 + 0.35) * scan;',
            '  ALPHA = clamp((fresnel + 0.25) * scan * holo_tint.a, 0.0, 1.0);',
            '}',
            '',
          ].join('\n'),
        };
      case 'water_caustics_stylized':
        return {
          extension: '.gdshader',
          summary: 'Godot 4 stylized dual-wave water surface with procedural Voronoi-like caustics & foam',
          source: [
            'shader_type spatial;',
            'render_mode blend_mix, depth_draw_always, cull_back;',
            '',
            'uniform vec4 shallow_color : source_color = vec4(0.12, 0.68, 0.78, 0.78);',
            'uniform vec4 deep_color : source_color = vec4(0.03, 0.20, 0.38, 0.94);',
            'uniform float wave_speed : hint_range(0.1, 4.0) = 1.15;',
            'uniform float caustic_scale : hint_range(1.0, 32.0) = 8.0;',
            '',
            'void fragment() {',
            '  vec2 uv1 = UV * caustic_scale + vec2(TIME * 0.08 * wave_speed, TIME * 0.05 * wave_speed);',
            '  vec2 uv2 = UV * (caustic_scale * 1.37) - vec2(TIME * 0.06 * wave_speed, TIME * 0.09 * wave_speed);',
            '  float c1 = sin(uv1.x * 6.2831) * cos(uv1.y * 6.2831);',
            '  float c2 = sin(uv2.x * 6.2831) * cos(uv2.y * 6.2831);',
            '  float caustic = smoothstep(0.35, 0.95, abs(c1 + c2) * 0.5);',
            '  vec3 base = mix(deep_color.rgb, shallow_color.rgb, 0.55);',
            '  ALBEDO = base + vec3(caustic * 0.32);',
            '  ROUGHNESS = 0.08;',
            '  METALLIC = 0.05;',
            '  ALPHA = shallow_color.a;',
            '}',
            '',
          ].join('\n'),
        };
      case 'toon_cel_outline':
        return {
          extension: '.gdshader',
          summary: 'Godot 4 3-band Cel/Anime Toon shading with specular rim highlight',
          source: [
            'shader_type spatial;',
            '',
            'uniform vec4 albedo_color : source_color = vec4(0.88, 0.34, 0.38, 1.0);',
            'uniform float rim_amount : hint_range(0.0, 1.0) = 0.72;',
            '',
            'void fragment() {',
            '  ALBEDO = albedo_color.rgb;',
            '}',
            '',
            'void light() {',
            '  float ndotl = dot(NORMAL, LIGHT);',
            '  float band = step(0.0, ndotl) * 0.55 + step(0.55, ndotl) * 0.45;',
            '  float rim = smoothstep(rim_amount - 0.04, rim_amount + 0.04, 1.0 - max(dot(VIEW, NORMAL), 0.0));',
            '  DIFFUSE_LIGHT += ALBEDO * LIGHT_COLOR * ATTENUATION * max(0.18, band + rim * 0.35);',
            '}',
            '',
          ].join('\n'),
        };
      case 'hit_flash_damage':
        return {
          extension: '.gdshader',
          summary: 'Godot 4 crisp combat damage flash + chromatic shake sprite shader',
          source: [
            'shader_type canvas_item;',
            '',
            'uniform float flash_mix : hint_range(0.0, 1.0) = 0.0;',
            'uniform vec4 flash_color : source_color = vec4(1.0, 1.0, 1.0, 1.0);',
            '',
            'void fragment() {',
            '  vec4 tex = texture(TEXTURE, UV) * COLOR;',
            '  vec3 rgb = mix(tex.rgb, flash_color.rgb, clamp(flash_mix, 0.0, 1.0));',
            '  COLOR = vec4(rgb, tex.a);',
            '}',
            '',
          ].join('\n'),
        };
      case 'crt_retro_postfx':
        return {
          extension: '.gdshader',
          summary: 'Godot 4 barrel-curved arcade CRT scanline + RGB subpixel post-process shader',
          source: [
            'shader_type canvas_item;',
            '',
            'uniform sampler2D screen_tex : hint_screen_texture, filter_linear_mipmap;',
            'uniform float curvature : hint_range(0.0, 0.15) = 0.04;',
            'uniform float scanline_strength : hint_range(0.0, 1.0) = 0.28;',
            '',
            'void fragment() {',
            '  vec2 centered = SCREEN_UV * 2.0 - 1.0;',
            '  vec2 warped = centered * (1.0 + curvature * dot(centered, centered));',
            '  vec2 uv = warped * 0.5 + 0.5;',
            '  float in_bounds = step(0.0, uv.x) * step(uv.x, 1.0) * step(0.0, uv.y) * step(uv.y, 1.0);',
            '  vec3 col = texture(screen_tex, clamp(uv, vec2(0.0), vec2(1.0))).rgb;',
            '  float scan = 1.0 - scanline_strength * (0.5 + 0.5 * sin(uv.y * 720.0 * 3.14159));',
            '  COLOR = vec4(col * scan * in_bounds, 1.0);',
            '}',
            '',
          ].join('\n'),
        };
    }
  }

  if (dialect === 'wgsl') {
    return {
      extension: '.wgsl',
      summary: `WebGPU / Bevy WGSL fragment module for ${preset}`,
      source: [
        'struct EffectParams {',
        '  tint: vec4<f32>,',
        '  time_sec: f32,',
        '  intensity: f32,',
        '  threshold: f32,',
        '  _pad: f32,',
        '};',
        '',
        '@group(0) @binding(0) var<uniform> params: EffectParams;',
        '@group(0) @binding(1) var base_tex: texture_2d<f32>;',
        '@group(0) @binding(2) var base_sampler: sampler;',
        '',
        '@fragment',
        'fn fs_main(@location(0) uv: vec2<f32>) -> @location(0) vec4<f32> {',
        '  let sample_col = textureSample(base_tex, base_sampler, uv);',
        '  let wave = 0.5 + 0.5 * sin((uv.y * 48.0) + params.time_sec * 4.0);',
        '  let edge = smoothstep(params.threshold - 0.05, params.threshold + 0.05, sample_col.a);',
        '  let mixed_rgb = mix(sample_col.rgb, params.tint.rgb * (1.0 + wave * params.intensity), 0.35);',
        '  return vec4<f32>(mixed_rgb, sample_col.a * edge);',
        '}',
        '',
      ].join('\n'),
    };
  }

  if (dialect === 'hlsl') {
    return {
      extension: '.hlsl',
      summary: `Unity URP / Unreal Engine 5 HLSL pixel shader function for ${preset}`,
      source: [
        'cbuffer FolderForgeEffectParams : register(b0)',
        '{',
        '    float4 AccentTint;',
        '    float TimeSeconds;',
        '    float Intensity;',
        '    float DissolveCutoff;',
        '    float EdgeWidth;',
        '};',
        '',
        'Texture2D MainTex : register(t0);',
        'SamplerState MainSampler : register(s0);',
        '',
        'float4 PSMain(float4 pos : SV_Position, float2 uv : TEXCOORD0) : SV_Target',
        '{',
        '    float4 baseCol = MainTex.Sample(MainSampler, uv);',
        '    float pulse = 0.5 + 0.5 * sin(uv.y * 64.0 + TimeSeconds * 3.0);',
        '    float mask = smoothstep(DissolveCutoff - 0.02, DissolveCutoff + 0.02, baseCol.a);',
        '    float rim = smoothstep(DissolveCutoff + EdgeWidth, DissolveCutoff, baseCol.a) * mask;',
        '    float3 rgb = lerp(baseCol.rgb, AccentTint.rgb * (Intensity * (0.75 + 0.25 * pulse)), rim);',
        '    return float4(rgb, baseCol.a * mask);',
        '}',
        '',
      ].join('\n'),
    };
  }

  // Default GLSL 330 / WebGL2
  return {
    extension: '.glsl',
    summary: `Portable GLSL 300 es / Three.js fragment shader for ${preset}`,
    source: [
      '#version 300 es',
      'precision highp float;',
      '',
      'in vec2 vUv;',
      'out vec4 fragColor;',
      '',
      'uniform sampler2D uMainTex;',
      'uniform vec4 uAccentColor;',
      'uniform float uTime;',
      'uniform float uIntensity;',
      'uniform float uProgress;',
      '',
      'void main() {',
      '  vec4 tex = texture(uMainTex, vUv);',
      '  float wave = 0.5 + 0.5 * sin(vUv.y * 60.0 + uTime * 3.5);',
      '  float mask = smoothstep(uProgress - 0.02, uProgress + 0.02, tex.a);',
      '  vec3 glow = mix(tex.rgb, uAccentColor.rgb * (1.0 + uIntensity * wave), 0.4);',
      '  fragColor = vec4(glow, tex.a * mask);',
      '}',
      '',
    ].join('\n'),
  };
}

function hash2d(ix: number, iy: number, seed: number): number {
  let h = (Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(seed, 1442695041)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967295;
}

function valueNoise2d(x: number, y: number, seed: number): number {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);

  const n00 = hash2d(x0, y0, seed);
  const n10 = hash2d(x0 + 1, y0, seed);
  const n01 = hash2d(x0, y0 + 1, seed);
  const n11 = hash2d(x0 + 1, y0 + 1, seed);

  const nx0 = n00 + (n10 - n00) * ux;
  const nx1 = n01 + (n11 - n01) * ux;
  return nx0 + (nx1 - nx0) * uy;
}

function fbm2d(x: number, y: number, seed: number): number {
  let sum = 0;
  let amp = 0.5;
  let freq = 1;
  for (let oct = 0; oct < 4; oct++) {
    sum += amp * valueNoise2d(x * freq, y * freq, seed + oct * 97);
    freq *= 2.03;
    amp *= 0.5;
  }
  return sum;
}

export function renderProceduralVfxFlipbookRgba(options: {
  readonly preset: VfxFlipbookPreset;
  readonly frameSize: number;
  readonly frameCount: number;
  readonly columns: number;
  readonly seed: number;
}): {
  readonly sheetWidth: number;
  readonly sheetHeight: number;
  readonly rows: number;
  readonly rgba: Uint8Array;
  readonly frames: ReadonlyArray<{
    readonly frame: number;
    readonly x: number;
    readonly y: number;
    readonly w: number;
    readonly h: number;
  }>;
} {
  const frameSize = Math.max(16, Math.min(256, Math.round(options.frameSize)));
  const frameCount = Math.max(2, Math.min(64, Math.round(options.frameCount)));
  const columns = Math.max(1, Math.min(16, Math.round(options.columns)));
  const rows = Math.ceil(frameCount / columns);
  const sheetWidth = columns * frameSize;
  const sheetHeight = rows * frameSize;
  const rgba = new Uint8Array(sheetWidth * sheetHeight * 4);
  const frames: Array<{ frame: number; x: number; y: number; w: number; h: number }> = [];

  for (let f = 0; f < frameCount; f++) {
    const col = f % columns;
    const row = Math.floor(f / columns);
    const originX = col * frameSize;
    const originY = row * frameSize;
    frames.push({ frame: f, x: originX, y: originY, w: frameSize, h: frameSize });

    const t = frameCount > 1 ? f / (frameCount - 1) : 0.5;

    for (let py = 0; py < frameSize; py++) {
      const ny = (py + 0.5) / frameSize * 2 - 1;
      for (let px = 0; px < frameSize; px++) {
        const nx = (px + 0.5) / frameSize * 2 - 1;
        const dist = Math.hypot(nx, ny);
        const angle = Math.atan2(ny, nx);

        let r = 0;
        let g = 0;
        let b = 0;
        let a = 0;

        switch (options.preset) {
          case 'fireball_explosion': {
            const radius = 0.18 + t * 0.78;
            const n = fbm2d(nx * 3.8 + t * 1.7, ny * 3.8 - t * 2.4, options.seed);
            const shell = clamp01(1 - Math.abs(dist - radius * 0.72) / (0.36 + n * 0.25));
            const core = clamp01(1 - dist / Math.max(0.08, radius)) * (1 - t * 0.65);
            const heat = clamp01((core * 1.15 + shell * n * 1.1) * Math.sin(Math.PI * clamp01(t * 0.92 + 0.08)));
            r = clampByte(heat * 360);
            g = clampByte(Math.pow(heat, 1.8) * 265);
            b = clampByte(Math.pow(heat, 3.4) * 180);
            a = clampByte(clamp01(heat * 1.35) * 255);
            break;
          }
          case 'magic_portal_swirl': {
            const loopAngle = t * Math.PI * 2;
            const spiral = Math.sin(angle * 4 - dist * 10 + loopAngle);
            const ring = Math.exp(-Math.pow((dist - 0.56) / 0.2, 2));
            const innerGlow = Math.exp(-Math.pow(dist / 0.42, 2)) * 0.55;
            const n = fbm2d(nx * 4 + Math.cos(loopAngle), ny * 4 + Math.sin(loopAngle), options.seed);
            const energy = clamp01(ring * (0.65 + 0.35 * spiral) + innerGlow * n);
            r = clampByte(energy * 90 + Math.pow(energy, 2.5) * 140);
            g = clampByte(energy * 235);
            b = clampByte(energy * 210 + Math.pow(energy, 1.5) * 45);
            a = clampByte(clamp01(energy * 1.25) * 255);
            break;
          }
          case 'electric_spark_arc': {
            const boltY =
              (fbm2d(nx * 5.2 + f * 1.37, t * 8.0, options.seed) - 0.5) * 0.55 * (1 - nx * nx);
            const boltDist = Math.abs(ny - boltY);
            const fade = Math.sin(Math.PI * clamp01(t * 0.9 + 0.05)) * clamp01(1 - Math.abs(nx));
            const arc = clamp01(Math.exp(-boltDist * 22) * fade * 1.4);
            const halo = clamp01(Math.exp(-boltDist * 6) * fade * 0.65);
            const v = clamp01(arc + halo);
            r = clampByte(arc * 220 + halo * 70);
            g = clampByte(arc * 245 + halo * 165);
            b = clampByte(v * 255);
            a = clampByte(v * 255);
            break;
          }
          case 'healing_aura_ring': {
            const ringR = 0.22 + t * 0.65;
            const ring = Math.exp(-Math.pow((dist - ringR) / 0.09, 2)) * (1 - t * 0.7);
            const sparkles =
              hash2d(px + f * 13, py, options.seed) > 0.985 && dist < 0.75 ? 1 - t : 0;
            const v = clamp01(ring + sparkles);
            r = clampByte(v * 110);
            g = clampByte(v * 250);
            b = clampByte(v * 165);
            a = clampByte(v * 255);
            break;
          }
          case 'smoke_shockwave': {
            const waveR = 0.15 + Math.pow(t, 0.7) * 0.75;
            const n = fbm2d(nx * 3.2 + t, ny * 3.2 - t, options.seed);
            const puff = Math.exp(-Math.pow((dist - waveR + (n - 0.5) * 0.18) / 0.18, 2));
            const alpha = clamp01(puff * (1 - t * 0.82) * (0.55 + n * 0.65));
            const shade = clampByte((145 + n * 75) * (1 - t * 0.3));
            r = shade;
            g = clampByte(shade * 1.02);
            b = clampByte(shade * 1.06);
            a = clampByte(alpha * 235);
            break;
          }
          case 'sword_slash_arc': {
            const sweepCenter = -1.8 + t * 3.6;
            const angDiff = Math.atan2(Math.sin(angle - sweepCenter), Math.cos(angle - sweepCenter));
            const arcMask = clamp01(1 - Math.abs(angDiff) / 1.15);
            const radialMask = Math.exp(-Math.pow((dist - 0.68) / 0.11, 2));
            const env = Math.sin(Math.PI * clamp01(t));
            const slash = clamp01(arcMask * radialMask * env * 1.45);
            r = clampByte(slash * 185 + Math.pow(slash, 2) * 70);
            g = clampByte(slash * 235 + Math.pow(slash, 2) * 20);
            b = clampByte(slash * 255);
            a = clampByte(slash * 255);
            break;
          }
        }

        const dst = ((originY + py) * sheetWidth + (originX + px)) * 4;
        rgba[dst] = r;
        rgba[dst + 1] = g;
        rgba[dst + 2] = b;
        rgba[dst + 3] = a;
      }
    }
  }

  return { sheetWidth, sheetHeight, rows, rgba, frames };
}

// ---------------------------------------------------------------------------
// Exported Tool Factory (`wave9CreativeDccTools`)
// ---------------------------------------------------------------------------

export interface Wave9GimpExecDeps {
  readonly execGimp?:
    | ((
        binary: string,
        args: readonly string[],
      ) => { readonly status: number | null; readonly stdout: string; readonly stderr: string })
    | undefined;
}

export function wave9CreativeDccTools(deps: Wave9GimpExecDeps = {}): ToolDefinition[] {
  const psdGimpTool = defineTool({
    name: 'psd_gimp_layer_inspect_and_raster',
    description:
      'Pure-TypeScript Adobe Photoshop (.psd / .psb 8BPS) & GIMP (.xcf) layer pipeline: ' +
      'inspect full PSD layer hierarchy (Unicode luni names, blend modes, bounds, opacity, visibility, text/group markers), ' +
      'extract individual 8-bit Raw/PackBits-RLE PSD layers into lossless PNG sprites + JSON coordinates WITHOUT Photoshop installed, ' +
      'composite/flatten visible PSD layers into a PNG preview, inspect GIMP .xcf headers, or run governed headless GIMP Script-Fu batches.',
    group: 'creative',
    mutates: true,
    risk: 'MEDIUM',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'inspect_psd',
            'extract_psd_layers',
            'flatten_psd_preview',
            'inspect_xcf',
            'gimp_batch_script',
          ],
          description: 'Operation to perform on a Photoshop .psd/.psb or GIMP .xcf file.',
        },
        inputPath: {
          type: 'string',
          description: 'Workspace-safe path to the source .psd, .psb, or .xcf document.',
        },
        outputDir: {
          type: 'string',
          description: 'Target directory for `extract_psd_layers` PNG exports + manifest.json.',
        },
        outputPath: {
          type: 'string',
          description: 'Target PNG path for `flatten_psd_preview` or output file for `gimp_batch_script`.',
        },
        includeHidden: {
          type: 'boolean',
          description: 'When true on `extract_psd_layers`, also export hidden PSD layers (default: false).',
        },
        preferLayerComposite: {
          type: 'boolean',
          description:
            'When true on `flatten_psd_preview`, composite individual visible layers using blend modes instead of reading the pre-merged PSD composite block.',
        },
        scriptFuExpression: {
          type: 'string',
          description: 'Headless GIMP Script-Fu S-expression for `gimp_batch_script`.',
        },
        gimpBinary: {
          type: 'string',
          description: 'Optional explicit path/name for `gimp-console` or `gimp` binary.',
        },
      },
      required: ['action', 'inputPath'],
    },
    classifyCall(args): { name: string; risk: RiskLevel; mutates: boolean } {
      const action = typeof args['action'] === 'string' ? args['action'] : '';
      if (action === 'inspect_psd' || action === 'inspect_xcf') {
        return { name: 'psd_gimp_layer_inspect_and_raster', risk: 'LOW', mutates: false };
      }
      if (action === 'gimp_batch_script') {
        return { name: 'psd_gimp_layer_inspect_and_raster', risk: 'HIGH', mutates: true };
      }
      return { name: 'psd_gimp_layer_inspect_and_raster', risk: 'MEDIUM', mutates: true };
    },
    async handler(args, ctx): Promise<ToolResult> {
      try {
        const action = typeof args['action'] === 'string' ? args['action'] : '';
        const rawInput = typeof args['inputPath'] === 'string' ? args['inputPath'].trim() : '';
        if (!rawInput) {
          return { ok: false, error: '`inputPath` is required.' };
        }
        const safeInput = resolveSafePath(rawInput, ctx);
        if (!existsSync(safeInput) || !statSync(safeInput).isFile()) {
          return { ok: false, error: `Input file not found: ${rawInput}` };
        }

        if (action === 'inspect_xcf') {
          const buf = readFileSync(safeInput);
          const header = parseXcfHeader(buf);
          return {
            ok: true,
            data: {
              action,
              file: toPosixRelative(safeInput, ctx.projectRoot),
              byteSize: buf.length,
              xcf: header,
            },
          };
        }

        if (action === 'gimp_batch_script') {
          const expr =
            typeof args['scriptFuExpression'] === 'string' ? args['scriptFuExpression'].trim() : '';
          if (!expr) {
            return {
              ok: false,
              error: '`scriptFuExpression` is required for `gimp_batch_script`.',
            };
          }
          if (typeof args['outputPath'] === 'string' && args['outputPath'].trim()) {
            resolveSafePath(args['outputPath'].trim(), ctx);
          }
          const gimpBin =
            typeof args['gimpBinary'] === 'string' && args['gimpBinary'].trim()
              ? args['gimpBinary'].trim()
              : process.platform === 'win32'
                ? 'gimp-console-2.10.exe'
                : 'gimp';
          const cliArgs = ['-i', '-b', expr, '-b', '(gimp-quit 0)'];
          const runRes = deps.execGimp
            ? deps.execGimp(gimpBin, cliArgs)
            : (() => {
                const spawned = spawnSync(gimpBin, cliArgs, {
                  cwd: ctx.projectRoot,
                  encoding: 'utf8',
                  timeout: 30_000,
                  windowsHide: true,
                });
                return {
                  status: spawned.status,
                  stdout: String(spawned.stdout ?? '').trim(),
                  stderr: String(spawned.stderr ?? spawned.error?.message ?? '').trim(),
                };
              })();

          if (runRes.status !== 0) {
            return {
              ok: false,
              error:
                `Headless GIMP batch failed (exit ${String(runRes.status)}): ${runRes.stderr || 'GIMP binary not found on PATH. Install GIMP or mount `gimp3-mcp` in Creative MCP Hub.'}`,
            };
          }
          return {
            ok: true,
            data: {
              action,
              binary: gimpBin,
              input: toPosixRelative(safeInput, ctx.projectRoot),
              stdout: runRes.stdout,
              stderr: runRes.stderr,
            },
          };
        }

        // PSD / PSB operations
        const psdBuf = readFileSync(safeInput);
        const doc = parsePsdBinary(psdBuf);

        if (action === 'inspect_psd') {
          return {
            ok: true,
            data: {
              action,
              file: toPosixRelative(safeInput, ctx.projectRoot),
              byteSize: psdBuf.length,
              format: doc.format,
              width: doc.width,
              height: doc.height,
              channels: doc.channels,
              bitDepth: doc.bitDepth,
              colorMode: doc.colorMode,
              hasMergedAlpha: doc.hasMergedAlpha,
              layerCount: doc.layers.length,
              visibleLayerCount: doc.layers.filter((l) => l.visible).length,
              layers: doc.layers,
            },
          };
        }

        if (action === 'extract_psd_layers') {
          const rawOutDir =
            typeof args['outputDir'] === 'string' && args['outputDir'].trim()
              ? args['outputDir'].trim()
              : `${rawInput.replace(/\.[^./\\]+$/, '')}_layers`;
          const safeOutDir = resolveSafePath(rawOutDir, ctx);
          mkdirSync(safeOutDir, { recursive: true });
          const includeHidden = Boolean(args['includeHidden']);

          const exportedLayers: Array<{
            index: number;
            name: string;
            pngPath: string;
            x: number;
            y: number;
            width: number;
            height: number;
            blendMode: string;
            opacityPercent: number;
            visible: boolean;
            sha256: string;
          }> = [];

          for (const record of doc.internalLayers) {
            const meta = record.meta;
            if (!includeHidden && !meta.visible) continue;
            if (
              meta.kind === 'group_open' ||
              meta.kind === 'group_closed' ||
              meta.kind === 'group_end'
            ) {
              continue;
            }
            if (meta.width < 1 || meta.height < 1) continue;

            const rgba = decodeLayerToRgba(psdBuf, doc, record);
            if (!rgba) continue;

            const pngBuf = encodeRgbaPng(meta.width, meta.height, rgba);
            const fileStem = sanitizeLayerFilename(meta.name, meta.index);
            const targetPng = join(safeOutDir, `${fileStem}.png`);
            writeFileAtomic(targetPng, pngBuf);

            exportedLayers.push({
              index: meta.index,
              name: meta.name,
              pngPath: toPosixRelative(targetPng, ctx.projectRoot),
              x: meta.left,
              y: meta.top,
              width: meta.width,
              height: meta.height,
              blendMode: meta.blendMode,
              opacityPercent: meta.opacityPercent,
              visible: meta.visible,
              sha256: createHash('sha256').update(pngBuf).digest('hex'),
            });
          }

          const manifestPath = join(safeOutDir, 'psd-layers-manifest.json');
          const manifestPayload = {
            schemaVersion: 1,
            sourceFile: toPosixRelative(safeInput, ctx.projectRoot),
            canvasWidth: doc.width,
            canvasHeight: doc.height,
            colorMode: doc.colorMode,
            exportedCount: exportedLayers.length,
            layers: exportedLayers,
          };
          writeFileAtomic(manifestPath, `${JSON.stringify(manifestPayload, null, 2)}\n`);

          return {
            ok: true,
            data: {
              action,
              outputDir: toPosixRelative(safeOutDir, ctx.projectRoot),
              manifestPath: toPosixRelative(manifestPath, ctx.projectRoot),
              canvasWidth: doc.width,
              canvasHeight: doc.height,
              exportedCount: exportedLayers.length,
              layers: exportedLayers,
            },
          };
        }

        if (action === 'flatten_psd_preview') {
          const rawOutPath =
            typeof args['outputPath'] === 'string' && args['outputPath'].trim()
              ? args['outputPath'].trim()
              : `${rawInput.replace(/\.[^./\\]+$/, '')}_flattened.png`;
          const safeOutPath = resolveSafePath(rawOutPath, ctx);
          const preferLayerComposite = Boolean(args['preferLayerComposite']);

          let compositeSource: 'layer_stack' | 'merged_image_data' = 'layer_stack';
          let canvasRgba: Uint8Array;
          if (!preferLayerComposite && doc.internalLayers.length === 0) {
            const merged = decodePsdMergedCompositeToCanvas(psdBuf, doc);
            if (!merged) {
              return {
                ok: false,
                error: 'PSD contains neither decodable 8-bit layers nor a supported 8-bit merged image block.',
              };
            }
            canvasRgba = merged;
            compositeSource = 'merged_image_data';
          } else if (!preferLayerComposite) {
            const merged = decodePsdMergedCompositeToCanvas(psdBuf, doc);
            if (merged) {
              canvasRgba = merged;
              compositeSource = 'merged_image_data';
            } else {
              canvasRgba = compositePsdLayersToCanvas(psdBuf, doc);
            }
          } else {
            canvasRgba = compositePsdLayersToCanvas(psdBuf, doc);
          }

          const pngBuf = encodeRgbaPng(doc.width, doc.height, canvasRgba);
          writeFileAtomic(safeOutPath, pngBuf);

          const content: ToolContentBlock[] = [
            {
              kind: 'text',
              text: JSON.stringify({
                ok: true,
                outputPath: toPosixRelative(safeOutPath, ctx.projectRoot),
                width: doc.width,
                height: doc.height,
                compositeSource,
                pngBytes: pngBuf.length,
              }),
            },
          ];
          if (pngBuf.length <= INLINE_PREVIEW_MAX_BYTES) {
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
              outputPath: toPosixRelative(safeOutPath, ctx.projectRoot),
              width: doc.width,
              height: doc.height,
              compositeSource,
              pngBytes: pngBuf.length,
              sha256: createHash('sha256').update(pngBuf).digest('hex'),
            },
            content,
          };
        }

        return { ok: false, error: `Unsupported action "${action}".` };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  });

  const shaderVfxTool = defineTool({
    name: 'shader_and_vfx_author',
    description:
      'Multi-engine game shader static analyzer, template author & procedural 2D/3D VFX flipbook generator: ' +
      'audit Godot 4 (.gdshader), GLSL, WGSL (WebGPU/Bevy), and HLSL (Unity URP / Unreal UE5) shaders for uniforms, ' +
      'textures, branch divergence & Godot 3->4 migration pitfalls; generate production shaders (`dissolve_burn`, ' +
      '`hologram_scanline`, `water_caustics_stylized`, `toon_cel_outline`, `hit_flash_damage`, `crt_retro_postfx`); ' +
      'or synthesize multi-frame VFX flipbook PNG spritesheets + JSON/Godot `.tres` resources.',
    group: 'creative',
    mutates: true,
    risk: 'MEDIUM',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['analyze_shader', 'generate_shader_template', 'render_vfx_flipbook'],
          description: 'Shader / VFX authoring action.',
        },
        dialect: {
          type: 'string',
          enum: ['godot4', 'glsl', 'wgsl', 'hlsl'],
          description: 'Target shader dialect (`godot4`, `glsl`, `wgsl`, or `hlsl`).',
        },
        shaderCode: {
          type: 'string',
          description: 'Inline shader source code for `analyze_shader`.',
        },
        shaderPath: {
          type: 'string',
          description: 'Workspace path to a shader file to analyze (`.gdshader`, `.glsl`, `.wgsl`, `.hlsl`).',
        },
        templatePreset: {
          type: 'string',
          enum: [
            'dissolve_burn',
            'hologram_scanline',
            'water_caustics_stylized',
            'toon_cel_outline',
            'hit_flash_damage',
            'crt_retro_postfx',
          ],
          description: 'Production shader preset for `generate_shader_template`.',
        },
        vfxPreset: {
          type: 'string',
          enum: [
            'fireball_explosion',
            'magic_portal_swirl',
            'electric_spark_arc',
            'healing_aura_ring',
            'smoke_shockwave',
            'sword_slash_arc',
          ],
          description: 'Procedural VFX flipbook preset for `render_vfx_flipbook`.',
        },
        outputPath: {
          type: 'string',
          description: 'Workspace output path for the generated shader file or VFX flipbook `.png`.',
        },
        frameSize: {
          type: 'number',
          description: 'Per-frame width & height in pixels for `render_vfx_flipbook` (16..256, default 64).',
        },
        frameCount: {
          type: 'number',
          description: 'Total animation frames for `render_vfx_flipbook` (2..64, default 16).',
        },
        columns: {
          type: 'number',
          description: 'Grid columns in the spritesheet for `render_vfx_flipbook` (1..16, default 4).',
        },
        fps: {
          type: 'number',
          description: 'Playback frame rate for metadata / Godot SpriteFrames `.tres` (default 24).',
        },
        seed: {
          type: 'number',
          description: 'Deterministic noise seed for `render_vfx_flipbook` (default 42).',
        },
        emitGodotSpriteFrames: {
          type: 'boolean',
          description: 'When true on `render_vfx_flipbook`, also emit a Godot 4 `.tres` SpriteFrames file.',
        },
      },
      required: ['action'],
    },
    classifyCall(args): { name: string; risk: RiskLevel; mutates: boolean } {
      const action = typeof args['action'] === 'string' ? args['action'] : '';
      if (action === 'analyze_shader') {
        return { name: 'shader_and_vfx_author', risk: 'LOW', mutates: false };
      }
      return { name: 'shader_and_vfx_author', risk: 'MEDIUM', mutates: true };
    },
    async handler(args, ctx): Promise<ToolResult> {
      try {
        const action = typeof args['action'] === 'string' ? args['action'] : '';
        const rawDialect = typeof args['dialect'] === 'string' ? args['dialect'] : undefined;
        const dialect: ShaderDialect | undefined =
          rawDialect === 'godot4' ||
          rawDialect === 'glsl' ||
          rawDialect === 'wgsl' ||
          rawDialect === 'hlsl'
            ? rawDialect
            : undefined;

        if (action === 'analyze_shader') {
          let code = typeof args['shaderCode'] === 'string' ? args['shaderCode'] : '';
          let sourceLabel = 'inline';
          if (!code && typeof args['shaderPath'] === 'string' && args['shaderPath'].trim()) {
            const safeShader = resolveSafePath(args['shaderPath'].trim(), ctx);
            if (!existsSync(safeShader) || !statSync(safeShader).isFile()) {
              return { ok: false, error: `Shader file not found: ${args['shaderPath']}` };
            }
            code = readFileSync(safeShader, 'utf8');
            sourceLabel = toPosixRelative(safeShader, ctx.projectRoot);
            if (!dialect) {
              const ext = extname(safeShader).toLowerCase();
              if (ext === '.gdshader') {
                return {
                  ok: true,
                  data: {
                    action,
                    source: sourceLabel,
                    ...analyzeShaderSource(code, 'godot4'),
                  },
                };
              }
              if (ext === '.wgsl') {
                return {
                  ok: true,
                  data: {
                    action,
                    source: sourceLabel,
                    ...analyzeShaderSource(code, 'wgsl'),
                  },
                };
              }
              if (ext === '.hlsl') {
                return {
                  ok: true,
                  data: {
                    action,
                    source: sourceLabel,
                    ...analyzeShaderSource(code, 'hlsl'),
                  },
                };
              }
            }
          }
          if (!code.trim()) {
            return {
              ok: false,
              error: 'Provide either `shaderCode` or `shaderPath` for `analyze_shader`.',
            };
          }
          return {
            ok: true,
            data: {
              action,
              source: sourceLabel,
              ...analyzeShaderSource(code, dialect),
            },
          };
        }

        if (action === 'generate_shader_template') {
          const presetRaw =
            typeof args['templatePreset'] === 'string' ? args['templatePreset'] : 'dissolve_burn';
          const validPresets: readonly ShaderTemplatePreset[] = [
            'dissolve_burn',
            'hologram_scanline',
            'water_caustics_stylized',
            'toon_cel_outline',
            'hit_flash_damage',
            'crt_retro_postfx',
          ];
          const chosenPreset: ShaderTemplatePreset = validPresets.includes(
            presetRaw as ShaderTemplatePreset,
          )
            ? (presetRaw as ShaderTemplatePreset)
            : 'dissolve_burn';
          const targetDialect: ShaderDialect = dialect ?? 'godot4';
          const generated = generateShaderTemplateSource(chosenPreset, targetDialect);

          let savedPath: string | undefined;
          if (typeof args['outputPath'] === 'string' && args['outputPath'].trim()) {
            const safeOut = resolveSafePath(args['outputPath'].trim(), ctx);
            writeFileAtomic(safeOut, generated.source);
            savedPath = toPosixRelative(safeOut, ctx.projectRoot);
          }

          return {
            ok: true,
            data: {
              action,
              preset: chosenPreset,
              dialect: targetDialect,
              summary: generated.summary,
              suggestedExtension: generated.extension,
              ...(savedPath !== undefined ? { outputPath: savedPath } : {}),
              shaderCode: generated.source,
            },
          };
        }

        if (action === 'render_vfx_flipbook') {
          const rawVfx =
            typeof args['vfxPreset'] === 'string' ? args['vfxPreset'] : 'fireball_explosion';
          const validVfx: readonly VfxFlipbookPreset[] = [
            'fireball_explosion',
            'magic_portal_swirl',
            'electric_spark_arc',
            'healing_aura_ring',
            'smoke_shockwave',
            'sword_slash_arc',
          ];
          const vfxPreset: VfxFlipbookPreset = validVfx.includes(rawVfx as VfxFlipbookPreset)
            ? (rawVfx as VfxFlipbookPreset)
            : 'fireball_explosion';

          const frameSize =
            typeof args['frameSize'] === 'number' && Number.isFinite(args['frameSize'])
              ? args['frameSize']
              : 64;
          const frameCount =
            typeof args['frameCount'] === 'number' && Number.isFinite(args['frameCount'])
              ? args['frameCount']
              : 16;
          const columns =
            typeof args['columns'] === 'number' && Number.isFinite(args['columns'])
              ? args['columns']
              : 4;
          const fps =
            typeof args['fps'] === 'number' && Number.isFinite(args['fps'])
              ? Math.max(1, Math.min(120, Math.round(args['fps'])))
              : 24;
          const seed =
            typeof args['seed'] === 'number' && Number.isFinite(args['seed'])
              ? Math.trunc(args['seed'])
              : 42;

          const rawOut =
            typeof args['outputPath'] === 'string' && args['outputPath'].trim()
              ? args['outputPath'].trim()
              : `vfx/${vfxPreset}_sheet.png`;
          const safePngPath = resolveSafePath(rawOut, ctx);

          const rendered = renderProceduralVfxFlipbookRgba({
            preset: vfxPreset,
            frameSize,
            frameCount,
            columns,
            seed,
          });
          const pngBuf = encodeRgbaPng(rendered.sheetWidth, rendered.sheetHeight, rendered.rgba);
          writeFileAtomic(safePngPath, pngBuf);

          const jsonMetaPath = safePngPath.replace(/\.png$/i, '') + '.vfx.json';
          const relPng = toPosixRelative(safePngPath, ctx.projectRoot);
          const metaPayload = {
            schemaVersion: 1,
            preset: vfxPreset,
            spritesheet: basename(safePngPath),
            sheetWidth: rendered.sheetWidth,
            sheetHeight: rendered.sheetHeight,
            frameWidth: Math.round(rendered.sheetWidth / Math.max(1, Math.min(16, Math.round(columns)))),
            frameHeight: Math.round(rendered.sheetHeight / rendered.rows),
            columns: Math.max(1, Math.min(16, Math.round(columns))),
            rows: rendered.rows,
            frameCount: rendered.frames.length,
            fps,
            seed,
            frames: rendered.frames,
          };
          writeFileAtomic(jsonMetaPath, `${JSON.stringify(metaPayload, null, 2)}\n`);

          let tresRelPath: string | undefined;
          if (args['emitGodotSpriteFrames']) {
            const tresPath = safePngPath.replace(/\.png$/i, '') + '.tres';
            const resTexturePath = `res://${relPng.replace(/^\/+/, '')}`;
            const subResources: string[] = [];
            const frameRefs: string[] = [];
            for (const fr of rendered.frames) {
              const subId = `AtlasTexture_f${fr.frame}`;
              subResources.push(
                `[sub_resource type="AtlasTexture" id="${subId}"]`,
                `atlas = ExtResource("1_sheet")`,
                `region = Rect2(${fr.x}, ${fr.y}, ${fr.w}, ${fr.h})`,
                '',
              );
              frameRefs.push(`{\n"duration": 1.0,\n"texture": SubResource("${subId}")\n}`);
            }
            const tresContent = [
              `[gd_resource type="SpriteFrames" load_steps=${rendered.frames.length + 2} format=3]`,
              '',
              `[ext_resource type="Texture2D" path="${resTexturePath}" id="1_sheet"]`,
              '',
              ...subResources,
              '[resource]',
              'animations = [{',
              `"frames": [${frameRefs.join(', ')}],`,
              '"loop": true,',
              `"name": &"${vfxPreset}",`,
              `"speed": ${fps}.0`,
              '}]',
              '',
            ].join('\n');
            writeFileAtomic(tresPath, tresContent);
            tresRelPath = toPosixRelative(tresPath, ctx.projectRoot);
          }

          const content: ToolContentBlock[] = [
            {
              kind: 'text',
              text: JSON.stringify({
                ok: true,
                preset: vfxPreset,
                outputPath: relPng,
                sheetWidth: rendered.sheetWidth,
                sheetHeight: rendered.sheetHeight,
                frameCount: rendered.frames.length,
              }),
            },
          ];
          if (pngBuf.length <= INLINE_PREVIEW_MAX_BYTES) {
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
              preset: vfxPreset,
              outputPath: relPng,
              metadataPath: toPosixRelative(jsonMetaPath, ctx.projectRoot),
              ...(tresRelPath !== undefined ? { godotSpriteFramesPath: tresRelPath } : {}),
              sheetWidth: rendered.sheetWidth,
              sheetHeight: rendered.sheetHeight,
              frameCount: rendered.frames.length,
              fps,
              pngBytes: pngBuf.length,
              sha256: createHash('sha256').update(pngBuf).digest('hex'),
            },
            content,
          };
        }

        return { ok: false, error: `Unsupported action "${action}".` };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  });

  return [psdGimpTool, shaderVfxTool];
}
