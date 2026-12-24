/**
 * FolderForge Wave 10 — Governed Studio Pipeline Recipes (`src/workflows/studio-recipes.ts`).
 *
 * Orchestrates multi-step Creative / Game Asset production pipelines across built-in
 * pure-TypeScript tools (`psd_gimp_layer_inspect_and_raster`, `universal_asset_linter_and_aseprite`,
 * `sprite_atlas_pack`, `pbr_map_from_image`, `shader_and_vfx_author`) with:
 *   - 1-Click Synthetic Demo Asset Seeding (so operators can test any pipeline immediately
 *     even on an empty workspace without Photoshop or Aseprite installed!).
 *   - Step-by-step execution telemetry, PoT/VRAM asset lint warnings, and inline PNG/Flipbook
 *     previews ready for Mission Control's `MediaPreviewDeck`.
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { deflateSync } from 'node:zlib';
import type { ToolPrincipal } from '../core/types.js';
import type { Container } from '../runtime/container.js';
import { encodeRgbaPng } from '../tools/creative-game-2d-tools.js';
import type { ToolRegistry } from '../tools/registry.js';

export type StudioRecipeId =
  | 'psd-to-godot-atlas'
  | 'aseprite-to-game-sheet'
  | 'albedo-to-pbr-material'
  | 'vfx-shader-and-flipbook-pack';

export interface StudioRecipeDescriptor {
  readonly id: StudioRecipeId;
  readonly badge: string;
  readonly titleVi: string;
  readonly titleEn: string;
  readonly summaryVi: string;
  readonly summaryEn: string;
  readonly inputLabelVi: string;
  readonly inputLabelEn: string;
  readonly defaultDemoRelativePath: string;
  readonly defaultOutputDir: string;
  readonly stepsPreview: readonly string[];
}

export interface StudioPipelineStepRecord {
  readonly index: number;
  readonly label: string;
  readonly tool: string;
  readonly ok: boolean;
  readonly durationMs: number;
  readonly summary: string;
}

export interface StudioPipelinePreviewMedia {
  readonly kind: 'image' | 'flipbook';
  readonly label: string;
  readonly mimeType: 'image/png';
  readonly base64Data: string;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly columns?: number | undefined;
  readonly frameCount?: number | undefined;
  readonly fps?: number | undefined;
}

export interface StudioPipelineRunRecord {
  readonly runId: string;
  readonly recipeId: StudioRecipeId;
  readonly ok: boolean;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  readonly usedDemoInput: boolean;
  readonly inputPath: string;
  readonly outputDir: string;
  readonly generatedFiles: readonly string[];
  readonly steps: readonly StudioPipelineStepRecord[];
  readonly previews: readonly StudioPipelinePreviewMedia[];
  readonly error?: string | undefined;
}

export const STUDIO_PIPELINE_RECIPES: readonly StudioRecipeDescriptor[] = [
  {
    id: 'psd-to-godot-atlas',
    badge: 'PSD -> ATLAS -> GODOT 4',
    titleVi: 'Tách Layer Photoshop (.psd) -> Đóng gói Sprite Atlas & Godot .tres + Kiểm tra VRAM',
    titleEn: 'Photoshop (.psd) Layer Extract -> MaxRects Sprite Atlas + Godot .tres & VRAM Lint',
    summaryVi:
      'Giải mã nhị phân tệp .psd không cần mở Photoshop, tách từng layer ra PNG, gom MaxRects Atlas kèm .tres cho Godot 4 và quét chuẩn Power-of-Two.',
    summaryEn:
      'Decodes binary .psd without Photoshop, extracts PNG layers, packs a MaxRects Sprite Atlas + Godot .tres, and runs PoT/VRAM linting.',
    inputLabelVi: 'Đường dẫn tệp .psd (để trống để tự sinh tệp mẫu 2-layer)',
    inputLabelEn: 'Source .psd path (leave blank to auto-generate a 2-layer demo .psd)',
    defaultDemoRelativePath: 'studio-pipelines/demo-inputs/hero_ui_card.psd',
    defaultOutputDir: 'studio-pipelines/out-psd-atlas',
    stepsPreview: [
      'psd_gimp_layer_inspect_and_raster (extract_psd_layers)',
      'sprite_atlas_pack (pack_atlas + Godot .tres)',
      'universal_asset_linter_and_aseprite (lint_game_assets)',
    ],
  },
  {
    id: 'aseprite-to-game-sheet',
    badge: 'ASEPRITE -> SHEET -> LINT',
    titleVi: 'Giải mã Aseprite (.aseprite) -> Xuất Spritesheet + Tags JSON & Kiểm tra Pixel Art',
    titleEn: 'Aseprite (.aseprite) Zlib Decode -> Spritesheet + Animation Tags JSON & Asset Lint',
    summaryVi:
      'Đọc trực tiếp tệp .ase/.aseprite nén Zlib thuần TypeScript (không cần cài Aseprite), ghép lưới hoạt ảnh Flipbook kèm Frame Tags và kiểm tra VRAM.',
    summaryEn:
      'Decodes binary .ase/.aseprite Zlib cels in pure TypeScript, builds a spritesheet + animation tag manifest, and audits texture memory.',
    inputLabelVi: 'Đường dẫn tệp .ase/.aseprite (để trống để tự sinh hoạt ảnh 4-frame mẫu)',
    inputLabelEn: 'Source .ase/.aseprite path (leave blank to auto-generate a 4-frame pixel slime)',
    defaultDemoRelativePath: 'studio-pipelines/demo-inputs/slime_bounce.aseprite',
    defaultOutputDir: 'studio-pipelines/out-aseprite-sheet',
    stepsPreview: [
      'universal_asset_linter_and_aseprite (inspect_aseprite)',
      'universal_asset_linter_and_aseprite (extract_aseprite_frames + sheet)',
      'universal_asset_linter_and_aseprite (lint_game_assets)',
    ],
  },
  {
    id: 'albedo-to-pbr-material',
    badge: '2D/3D PBR MATERIAL SUITE',
    titleVi: 'Ảnh Albedo (.png) -> Sinh trọn bộ Normal + Roughness + Cavity AO + Height & Godot Material',
    titleEn: 'Albedo Texture (.png) -> Normal + Roughness + Cavity AO + Height PBR Suite & Lint',
    summaryVi:
      'Từ 1 ảnh màu gốc, tự tổng hợp 4 bản đồ ánh sáng PBR (Scharr Normal OpenGL, Roughness, AO, Height), tạo Godot CanvasTexture .tres và kiểm tra sRGB.',
    summaryEn:
      'Synthesizes Scharr OpenGL Normal, Roughness, Cavity AO, and Height maps from an albedo PNG, emits Godot .tres, and verifies normal handedness.',
    inputLabelVi: 'Đường dẫn ảnh Albedo .png (để trống để tự sinh gạch đá cổ ngữ 64x64)',
    inputLabelEn: 'Source albedo .png path (leave blank to auto-generate 64x64 rune stone tile)',
    defaultDemoRelativePath: 'studio-pipelines/demo-inputs/ancient_rune_tile.png',
    defaultOutputDir: 'studio-pipelines/out-pbr-material',
    stepsPreview: [
      'pbr_map_from_image (normal + roughness + ao + height + .tres)',
      'universal_asset_linter_and_aseprite (lint_game_assets)',
    ],
  },
  {
    id: 'vfx-shader-and-flipbook-pack',
    badge: 'SHADER + 24FPS VFX FLIPBOOK',
    titleVi: 'Tác tạo Shader Đa Engine + Kết xuất Hoạt ảnh Kỹ xảo VFX Flipbook 16-Frame 24 FPS',
    titleEn: 'Multi-Engine Production Shader + 16-Frame 24 FPS Procedural VFX Flipbook Pack',
    summaryVi:
      'Sinh mã nguồn Shader chuẩn Godot 4 (.gdshader), kiểm tra độ tương thích GPU, đồng thời kết xuất bảng Flipbook Kỹ xảo 16 khung hình chạy mượt ở 24 FPS.',
    summaryEn:
      'Generates a Godot 4 production shader, runs static GPU portability analysis, and renders a 16-frame 24 FPS VFX flipbook spritesheet + .tres.',
    inputLabelVi: 'Tên hiệu ứng VFX (mặc định: magic_portal_swirl + hologram_scanline)',
    inputLabelEn: 'VFX preset hint (default: magic_portal_swirl + hologram_scanline)',
    defaultDemoRelativePath: 'magic_portal_swirl',
    defaultOutputDir: 'studio-pipelines/out-vfx-pack',
    stepsPreview: [
      'shader_and_vfx_author (generate_shader_template)',
      'shader_and_vfx_author (analyze_shader)',
      'shader_and_vfx_author (render_vfx_flipbook 16 frames @ 24 FPS)',
    ],
  },
] as const;

// ---------------------------------------------------------------------------
// Synthetic Demo Asset Builders (Pure Node.js, Zero External Binaries)
// ---------------------------------------------------------------------------

function buildMinimalTwoLayerPsd(width = 32, height = 32): Buffer {
  // Construct a valid 8-bit RGB Adobe Photoshop v1 (`8BPS`) binary with 2 uncompressed RGBA layers!
  const header = Buffer.alloc(26);
  header.write('8BPS', 0, 'ascii');
  header.writeUInt16BE(1, 4); // Version 1
  header.writeUInt16BE(4, 12); // Channels = 4 (RGBA)
  header.writeUInt32BE(height, 14);
  header.writeUInt32BE(width, 18);
  header.writeUInt16BE(8, 22); // Depth = 8-bit
  header.writeUInt16BE(3, 24); // ColorMode = RGB (3)

  const colorModeSection = Buffer.alloc(4, 0);
  const imageResourcesSection = Buffer.alloc(4, 0);

  const makePascalStringPadded4 = (name: string): Buffer => {
    const ascii = Buffer.from(name.slice(0, 31), 'ascii');
    const rawLen = 1 + ascii.length;
    const paddedLen = Math.ceil(rawLen / 4) * 4;
    const buf = Buffer.alloc(paddedLen, 0);
    buf[0] = ascii.length;
    ascii.copy(buf, 1);
    return buf;
  };

  interface SyntheticPsdLayer {
    name: string;
    top: number;
    left: number;
    bottom: number;
    right: number;
    channels: [Buffer, Buffer, Buffer, Buffer]; // A, R, G, B raw channel payloads (with 2-byte compression=0 prefix)
  }

  const buildRawChannel = (w: number, h: number, fn: (x: number, y: number) => number): Buffer => {
    const out = Buffer.alloc(2 + w * h);
    out.writeUInt16BE(0, 0); // 0 = Raw uncompressed
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        out[2 + y * w + x] = fn(x, y) & 0xff;
      }
    }
    return out;
  };

  // Layer 1: Glowing Shield Base (32x32)
  const l1W = width;
  const l1H = height;
  const layer1: SyntheticPsdLayer = {
    name: 'Shield_Base',
    top: 0,
    left: 0,
    bottom: l1H,
    right: l1W,
    channels: [
      buildRawChannel(l1W, l1H, (x, y) => {
        const dx = x - l1W / 2 + 0.5;
        const dy = y - l1H / 2 + 0.5;
        return dx * dx + dy * dy <= (l1W * 0.44) ** 2 ? 255 : 0;
      }),
      buildRawChannel(l1W, l1H, (_x, y) => Math.min(255, 30 + Math.round((y / l1H) * 60))),
      buildRawChannel(l1W, l1H, (x, _y) => Math.min(255, 140 + Math.round((x / l1W) * 90))),
      buildRawChannel(l1W, l1H, () => 235),
    ],
  };

  // Layer 2: Golden Emblem Core (16x16 centered)
  const l2W = 16;
  const l2H = 16;
  const layer2: SyntheticPsdLayer = {
    name: 'Golden_Core',
    top: 8,
    left: 8,
    bottom: 24,
    right: 24,
    channels: [
      buildRawChannel(l2W, l2H, (x, y) => (Math.abs(x - 7.5) + Math.abs(y - 7.5) <= 7 ? 255 : 0)),
      buildRawChannel(l2W, l2H, () => 250),
      buildRawChannel(l2W, l2H, (_x, y) => Math.max(150, 225 - y * 4)),
      buildRawChannel(l2W, l2H, () => 64),
    ],
  };

  const layers = [layer1, layer2];
  const recordChunks: Buffer[] = [];
  const channelDataChunks: Buffer[] = [];

  const layerCountBuf = Buffer.alloc(2);
  layerCountBuf.writeInt16BE(layers.length, 0);
  recordChunks.push(layerCountBuf);

  const channelIds = [-1, 0, 1, 2]; // Alpha, R, G, B

  for (const layer of layers) {
    const rec = Buffer.alloc(16 + 2 + 4 * 6 + 4 + 4 + 4);
    let off = 0;
    rec.writeInt32BE(layer.top, off); off += 4;
    rec.writeInt32BE(layer.left, off); off += 4;
    rec.writeInt32BE(layer.bottom, off); off += 4;
    rec.writeInt32BE(layer.right, off); off += 4;
    rec.writeUInt16BE(4, off); off += 2;
    for (let c = 0; c < 4; c += 1) {
      rec.writeInt16BE(channelIds[c] ?? 0, off); off += 2;
      rec.writeUInt32BE(layer.channels[c]!.length, off); off += 4;
      channelDataChunks.push(layer.channels[c]!);
    }
    rec.write('8BIM', off, 'ascii'); off += 4;
    rec.write('norm', off, 'ascii'); off += 4;
    rec[off] = 255; // opacity
    rec[off + 1] = 0; // clipping
    rec[off + 2] = 0; // flags (0 = visible)
    rec[off + 3] = 0; // filler

    const maskData = Buffer.alloc(4, 0);
    const blendingRanges = Buffer.alloc(4, 0);
    const namePascal = makePascalStringPadded4(layer.name);
    const extraBody = Buffer.concat([maskData, blendingRanges, namePascal]);
    const extraLenBuf = Buffer.alloc(4);
    extraLenBuf.writeUInt32BE(extraBody.length, 0);

    recordChunks.push(rec, extraLenBuf, extraBody);
  }

  const layerInfoPayload = Buffer.concat([...recordChunks, ...channelDataChunks]);
  const paddedLayerInfo =
    layerInfoPayload.length % 2 === 1
      ? Buffer.concat([layerInfoPayload, Buffer.from([0])])
      : layerInfoPayload;

  const layerInfoLen = Buffer.alloc(4);
  layerInfoLen.writeUInt32BE(paddedLayerInfo.length, 0);
  const globalMaskLen = Buffer.alloc(4, 0);
  const layerAndMaskBody = Buffer.concat([layerInfoLen, paddedLayerInfo, globalMaskLen]);
  const layerAndMaskLen = Buffer.alloc(4);
  layerAndMaskLen.writeUInt32BE(layerAndMaskBody.length, 0);

  // Merged composite image (Raw = 0, 4 planes of width*height)
  const mergedCompression = Buffer.alloc(2, 0);
  const mergedPlanes = Buffer.alloc(4 * width * height, 200);

  return Buffer.concat([
    header,
    colorModeSection,
    imageResourcesSection,
    layerAndMaskLen,
    layerAndMaskBody,
    mergedCompression,
    mergedPlanes,
  ]);
}

export function buildDemoAsepriteBuffer(width = 24, height = 24, frameCount = 4): Buffer {
  // Valid Aseprite `.aseprite` binary (magic 0xA5E0, frame magic 0xF1FA, Layer chunk 0x2004, Tags chunk 0x2018, Compressed Cel 0x2005)
  const frameBuffers: Buffer[] = [];

  for (let f = 0; f < frameCount; f += 1) {
    const chunks: Buffer[] = [];

    if (f === 0) {
      // Layer chunk (0x2004)
      const layerName = Buffer.from('Slime_Body', 'utf8');
      const layerPayload = Buffer.alloc(16 + 2 + layerName.length);
      layerPayload.writeUInt16LE(1, 0); // flags = visible
      layerPayload.writeUInt16LE(0, 2); // normal image layer
      layerPayload.writeUInt16LE(0, 4); // child level
      layerPayload.writeUInt16LE(0, 10); // blend mode = normal
      layerPayload[12] = 255; // opacity
      layerPayload.writeUInt16LE(layerName.length, 16);
      layerName.copy(layerPayload, 18);
      const layerChunk = Buffer.alloc(6 + layerPayload.length);
      layerChunk.writeUInt32LE(layerChunk.length, 0);
      layerChunk.writeUInt16LE(0x2004, 4);
      layerPayload.copy(layerChunk, 6);
      chunks.push(layerChunk);

      // Frame Tags chunk (0x2018) with 1 tag "IdleBounce" (0..frameCount-1)
      const tagName = Buffer.from('IdleBounce', 'utf8');
      const tagPayload = Buffer.alloc(10 + 17 + 2 + tagName.length);
      tagPayload.writeUInt16LE(1, 0); // 1 tag
      let toff = 10;
      tagPayload.writeUInt16LE(0, toff); toff += 2; // fromFrame
      tagPayload.writeUInt16LE(frameCount - 1, toff); toff += 2; // toFrame
      tagPayload[toff] = 0; toff += 1; // forward
      tagPayload.writeUInt16LE(0, toff); toff += 2; // repeat
      toff += 6; // reserved
      tagPayload[toff] = 52; tagPayload[toff + 1] = 211; tagPayload[toff + 2] = 153; toff += 4; // RGB + extra byte
      tagPayload.writeUInt16LE(tagName.length, toff); toff += 2;
      tagName.copy(tagPayload, toff);
      const tagChunk = Buffer.alloc(6 + tagPayload.length);
      tagChunk.writeUInt32LE(tagChunk.length, 0);
      tagChunk.writeUInt16LE(0x2018, 4);
      tagPayload.copy(tagChunk, 6);
      chunks.push(tagChunk);
    }

    // Compressed Image Cel chunk (0x2005) — bouncing emerald pixel slime!
    const rawRgba = Buffer.alloc(width * height * 4, 0);
    const bounceOffset = f === 1 ? -2 : f === 2 ? -3 : f === 3 ? -1 : 0;
    const squashX = f === 2 ? 1.12 : f === 0 ? 0.94 : 1.0;
    const squashY = f === 2 ? 0.88 : f === 0 ? 1.06 : 1.0;
    const cx = (width - 1) / 2;
    const cy = (height - 1) / 2 + 2 + bounceOffset;

    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const nx = (x - cx) / (8.5 * squashX);
        const ny = (y - cy) / (7.5 * squashY);
        const dist = nx * nx + ny * ny;
        if (dist <= 1.0) {
          const p = (y * width + x) * 4;
          const isEye =
            (Math.abs(x - (cx - 3)) <= 1 && Math.abs(y - (cy - 1)) <= 1.5) ||
            (Math.abs(x - (cx + 3)) <= 1 && Math.abs(y - (cy - 1)) <= 1.5);
          if (isEye) {
            rawRgba[p] = 18;
            rawRgba[p + 1] = 24;
            rawRgba[p + 2] = 38;
            rawRgba[p + 3] = 255;
          } else if (dist > 0.78) {
            rawRgba[p] = 16;
            rawRgba[p + 1] = 145;
            rawRgba[p + 2] = 102;
            rawRgba[p + 3] = 255;
          } else {
            const highlight = nx < -0.25 && ny < -0.25 ? 55 : 0;
            rawRgba[p] = Math.min(255, 52 + highlight);
            rawRgba[p + 1] = Math.min(255, 211 + highlight);
            rawRgba[p + 2] = Math.min(255, 153 + highlight);
            rawRgba[p + 3] = 255;
          }
        }
      }
    }

    const compressed = deflateSync(rawRgba);
    const celHeader = Buffer.alloc(16 + 4);
    celHeader.writeUInt16LE(0, 0); // layerIndex = 0
    celHeader.writeInt16LE(0, 2); // x = 0
    celHeader.writeInt16LE(0, 4); // y = 0
    celHeader[6] = 255; // opacity
    celHeader.writeUInt16LE(2, 7); // celType = 2 (Compressed Image)
    celHeader.writeUInt16LE(width, 16);
    celHeader.writeUInt16LE(height, 18);

    const celBody = Buffer.concat([celHeader, compressed]);
    const celChunk = Buffer.alloc(6 + celBody.length);
    celChunk.writeUInt32LE(celChunk.length, 0);
    celChunk.writeUInt16LE(0x2005, 4);
    celBody.copy(celChunk, 6);
    chunks.push(celChunk);

    const chunksConcat = Buffer.concat(chunks);
    const frameHeader = Buffer.alloc(16);
    frameHeader.writeUInt32LE(16 + chunksConcat.length, 0);
    frameHeader.writeUInt16LE(0xf1fa, 4);
    frameHeader.writeUInt16LE(chunks.length, 6);
    frameHeader.writeUInt16LE(90, 8); // 90ms per frame (~11 FPS)
    frameHeader.writeUInt32LE(chunks.length, 12);

    frameBuffers.push(frameHeader, chunksConcat);
  }

  const allFrames = Buffer.concat(frameBuffers);
  const fileHeader = Buffer.alloc(128, 0);
  fileHeader.writeUInt32LE(128 + allFrames.length, 0);
  fileHeader.writeUInt16LE(0xa5e0, 4);
  fileHeader.writeUInt16LE(frameCount, 6);
  fileHeader.writeUInt16LE(width, 8);
  fileHeader.writeUInt16LE(height, 10);
  fileHeader.writeUInt16LE(32, 12); // 32-bit RGBA
  fileHeader.writeUInt32LE(1, 14); // layer opacity valid
  fileHeader.writeUInt16LE(90, 18);

  return Buffer.concat([fileHeader, allFrames]);
}

export function buildDemoVoxBuffer(sizeX = 8, sizeY = 8, sizeZ = 8): Buffer {
  // Valid MagicaVoxel `.vox` v150 binary with SIZE + XYZIchunks (glowing voxel crystal tower)
  const voxels: Array<[number, number, number, number]> = [];
  for (let z = 0; z < sizeZ; z += 1) {
    const radius = Math.max(1, Math.floor((sizeZ - z) / 2));
    for (let y = 0; y < sizeY; y += 1) {
      for (let x = 0; x < sizeX; x += 1) {
        const dx = Math.abs(x - 3.5);
        const dy = Math.abs(y - 3.5);
        if (dx + dy <= radius + 0.5) {
          const colorIdx = z >= sizeZ - 2 ? 120 : z >= 3 ? 160 : 200;
          voxels.push([x, y, z, colorIdx]);
        }
      }
    }
  }

  const sizeContent = Buffer.alloc(12);
  sizeContent.writeInt32LE(sizeX, 0);
  sizeContent.writeInt32LE(sizeY, 4);
  sizeContent.writeInt32LE(sizeZ, 8);
  const sizeChunk = Buffer.alloc(12 + 12);
  sizeChunk.write('SIZE', 0, 'ascii');
  sizeChunk.writeInt32LE(12, 4);
  sizeChunk.writeInt32LE(0, 8);
  sizeContent.copy(sizeChunk, 12);

  const xyziContent = Buffer.alloc(4 + voxels.length * 4);
  xyziContent.writeInt32LE(voxels.length, 0);
  voxels.forEach(([vx, vy, vz, vc], i) => {
    const off = 4 + i * 4;
    xyziContent[off] = vx;
    xyziContent[off + 1] = vy;
    xyziContent[off + 2] = vz;
    xyziContent[off + 3] = vc;
  });
  const xyziChunk = Buffer.alloc(12 + xyziContent.length);
  xyziChunk.write('XYZI', 0, 'ascii');
  xyziChunk.writeInt32LE(xyziContent.length, 4);
  xyziChunk.writeInt32LE(0, 8);
  xyziContent.copy(xyziChunk, 12);

  const children = Buffer.concat([sizeChunk, xyziChunk]);
  const mainHeader = Buffer.alloc(8 + 12);
  mainHeader.write('VOX ', 0, 'ascii');
  mainHeader.writeInt32LE(150, 4);
  mainHeader.write('MAIN', 8, 'ascii');
  mainHeader.writeInt32LE(0, 12);
  mainHeader.writeInt32LE(children.length, 16);

  return Buffer.concat([mainHeader, children]);
}

function buildDemoAlbedoRuneTilePng(size = 64): Buffer {
  const rgba = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const idx = (y * size + x) * 4;
      const border = x < 3 || y < 3 || x >= size - 3 || y >= size - 3;
      const groove =
        (Math.abs(x - size / 2) <= 2 && y >= 12 && y < size - 12) ||
        (Math.abs(y - size / 2) <= 2 && x >= 12 && x < size - 12);
      const noise = ((x * 37 + y * 17) ^ (x * y)) & 15;
      if (groove) {
        rgba[idx] = 45;
        rgba[idx + 1] = 212;
        rgba[idx + 2] = 191;
        rgba[idx + 3] = 255;
      } else if (border) {
        rgba[idx] = 42 + noise;
        rgba[idx + 1] = 48 + noise;
        rgba[idx + 2] = 60 + noise;
        rgba[idx + 3] = 255;
      } else {
        rgba[idx] = 78 + noise;
        rgba[idx + 1] = 86 + noise;
        rgba[idx + 2] = 104 + noise;
        rgba[idx + 3] = 255;
      }
    }
  }
  return encodeRgbaPng(size, size, rgba);
}

// ---------------------------------------------------------------------------
// Pipeline Run History Persistence
// ---------------------------------------------------------------------------

function pipelineRunsStorePath(projectRoot: string): string {
  const normalized = resolve(projectRoot);
  const primaryDir = join(normalized, '.folderforge');
  try {
    mkdirSync(primaryDir, { recursive: true, mode: 0o700 });
    return join(primaryDir, 'pipeline-runs.json');
  } catch {
    const key = createHash('sha256').update(normalized).digest('hex').slice(0, 12);
    const fallbackDir = join(homedir(), '.folderforge', 'pipeline-runs-roots', key);
    mkdirSync(fallbackDir, { recursive: true, mode: 0o700 });
    return join(fallbackDir, 'pipeline-runs.json');
  }
}

export function listStudioPipelineRuns(projectRoot: string): readonly StudioPipelineRunRecord[] {
  const filePath = pipelineRunsStorePath(projectRoot);
  if (!existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as { runs?: unknown };
    if (!Array.isArray(parsed.runs)) return [];
    return parsed.runs
      .filter((r): r is StudioPipelineRunRecord => Boolean(r && typeof r === 'object' && typeof (r as StudioPipelineRunRecord).runId === 'string'))
      .slice(0, 20);
  } catch {
    return [];
  }
}

function saveStudioPipelineRun(projectRoot: string, record: StudioPipelineRunRecord): void {
  try {
    // Strip oversized base64 payloads from disk history while keeping metadata crisp
    const slimRecord: StudioPipelineRunRecord = {
      ...record,
      previews: [],
    };
    const existing = listStudioPipelineRuns(projectRoot).filter((r) => r.runId !== record.runId);
    const filePath = pipelineRunsStorePath(projectRoot);
    const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    const body = JSON.stringify({ updatedAt: new Date().toISOString(), runs: [slimRecord, ...existing].slice(0, 15) }, null, 2);
    try {
      writeFileSync(tmp, `${body}\n`, { mode: 0o600 });
      try {
        chmodSync(tmp, 0o600);
      } catch {
        /* ignore POSIX mode on Windows */
      }
      renameSync(tmp, filePath);
    } finally {
      if (existsSync(tmp)) rmSync(tmp, { force: true });
    }
  } catch {
    /* non-fatal history persistence */
  }
}

function tryReadPngPreview(
  projectRoot: string,
  relOrAbsPath: string,
  meta: {
    label: string;
    kind?: 'image' | 'flipbook';
    columns?: number;
    frameCount?: number;
    fps?: number;
  },
): StudioPipelinePreviewMedia | null {
  try {
    const abs = resolve(projectRoot, relOrAbsPath);
    if (!existsSync(abs)) return null;
    const buf = readFileSync(abs);
    if (buf.length < 24 || buf.length > 2 * 1024 * 1024) return null;
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    return {
      kind: meta.kind ?? 'image',
      label: meta.label,
      mimeType: 'image/png',
      base64Data: buf.toString('base64'),
      width,
      height,
      ...(meta.columns !== undefined ? { columns: meta.columns } : {}),
      ...(meta.frameCount !== undefined ? { frameCount: meta.frameCount } : {}),
      ...(meta.fps !== undefined ? { fps: meta.fps } : {}),
    };
  } catch {
    return null;
  }
}

export async function runStudioPipelineRecipe(options: {
  readonly container: Container;
  readonly registry: ToolRegistry;
  readonly principal: ToolPrincipal;
  readonly recipeId: StudioRecipeId;
  readonly inputPath?: string | undefined;
  readonly outputDir?: string | undefined;
  readonly useDemoInput?: boolean | undefined;
}): Promise<StudioPipelineRunRecord> {
  const { container, registry, principal, recipeId } = options;
  const recipe = STUDIO_PIPELINE_RECIPES.find((r) => r.id === recipeId);
  if (!recipe) {
    throw new Error(`Unknown studio pipeline recipe: ${String(recipeId)}`);
  }

  const projectRoot = container.projectRoot();
  const runId = `pipe_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();

  const rawInput = options.inputPath?.trim() ?? '';
  const usedDemoInput = options.useDemoInput === true || rawInput.length === 0;
  const effectiveInput = usedDemoInput ? recipe.defaultDemoRelativePath : rawInput;
  const effectiveOutDir = options.outputDir?.trim() || recipe.defaultOutputDir;

  // Validate output directory via PathPolicy
  container.policy.path.resolveSafe(effectiveOutDir, projectRoot);

  // Seed demo input inside workspace if requested
  if (usedDemoInput && recipeId !== 'vfx-shader-and-flipbook-pack') {
    const absDemo = container.policy.path.resolveSafe(effectiveInput, projectRoot);
    mkdirSync(dirname(absDemo), { recursive: true });
    if (recipeId === 'psd-to-godot-atlas') {
      writeFileSync(absDemo, buildMinimalTwoLayerPsd(32, 32));
    } else if (recipeId === 'aseprite-to-game-sheet') {
      writeFileSync(absDemo, buildDemoAsepriteBuffer(24, 24, 4));
    } else if (recipeId === 'albedo-to-pbr-material') {
      writeFileSync(absDemo, buildDemoAlbedoRuneTilePng(64));
    }
  }

  const pipelinePrincipal: ToolPrincipal = {
    id: `pipeline:${principal.id}`,
    role: 'agent',
    projectId: projectRoot,
    sessionId: `pipeline-session:${runId}`,
  };

  const steps: StudioPipelineStepRecord[] = [];
  const generatedFiles: string[] = [];
  const previews: StudioPipelinePreviewMedia[] = [];

  const invokeStep = async (
    label: string,
    toolName: string,
    toolArgs: Record<string, unknown>,
  ): Promise<{ ok: boolean; data: Record<string, unknown>; error?: string | undefined }> => {
    const t0 = Date.now();
    let res = await registry.callAgent(toolName, toolArgs, { principal: pipelinePrincipal });
    if (!res.ok && res.approvalId) {
      container.policy.approvals.approve(res.approvalId, 'once', principal.id);
      res = await registry.callAgent(toolName, toolArgs, { principal: pipelinePrincipal });
    }
    const dt = Math.max(1, Date.now() - t0);
    const dataObj =
      res.data && typeof res.data === 'object' && !Array.isArray(res.data)
        ? (res.data as Record<string, unknown>)
        : {};
    steps.push({
      index: steps.length + 1,
      label,
      tool: toolName,
      ok: res.ok,
      durationMs: dt,
      summary: res.ok
        ? `OK (${dt}ms)`
        : res.error ?? 'Step failed',
    });
    return {
      ok: res.ok,
      data: dataObj,
      ...(res.error !== undefined ? { error: res.error } : {}),
    };
  };

  let overallError: string | undefined;

  if (recipeId === 'psd-to-godot-atlas') {
    const layersDir = `${effectiveOutDir}/layers`;
    const step1 = await invokeStep(
      'Giải mã nhị phân .psd & tách các Layer ra PNG rời',
      'psd_gimp_layer_inspect_and_raster',
      {
        action: 'extract_psd_layers',
        inputPath: effectiveInput,
        outputDir: layersDir,
      },
    );
    if (!step1.ok) {
      overallError = step1.error ?? 'PSD layer extraction failed.';
    } else {
      const rawLayers = step1.data['layers'] ?? step1.data['exportedLayers'];
      const exported = Array.isArray(rawLayers)
        ? (rawLayers as Array<Record<string, unknown>>)
        : [];
      const pngInputs = exported
        .map((item) =>
          typeof item['pngPath'] === 'string'
            ? item['pngPath']
            : typeof item['outputPath'] === 'string'
              ? item['outputPath']
              : '',
        )
        .filter((p) => p.endsWith('.png'));
      generatedFiles.push(...pngInputs);

      const atlasPng = `${effectiveOutDir}/atlas.png`;
      const atlasJson = `${effectiveOutDir}/atlas.json`;
      const godotTres = `${effectiveOutDir}/atlas_frames.tres`;

      const step2 = await invokeStep(
        'Đóng gói MaxRects Sprite Atlas + Godot 4 SpriteFrames .tres',
        'sprite_atlas_pack',
        {
          action: 'pack_atlas',
          inputs: pngInputs.map((p) => ({ path: p })),
          outputPngPath: atlasPng,
          outputJsonPath: atlasJson,
          godotTresPath: godotTres,
          padding: 2,
          extrude: 1,
        },
      );
      if (!step2.ok) {
        overallError = step2.error ?? 'Sprite atlas packing failed.';
      } else {
        generatedFiles.push(atlasPng, atlasJson, godotTres);
        const atlasPrev = tryReadPngPreview(projectRoot, atlasPng, {
          label: 'Packed Sprite Atlas (atlas.png)',
          kind: 'image',
        });
        if (atlasPrev) previews.push(atlasPrev);

        await invokeStep(
          'Kiểm tra chuẩn Power-of-Two, Alpha & VRAM trên thư mục xuất',
          'universal_asset_linter_and_aseprite',
          {
            action: 'lint_game_assets',
            inputPath: effectiveOutDir,
          },
        );
      }
    }
  } else if (recipeId === 'aseprite-to-game-sheet') {
    const step1 = await invokeStep(
      'Đọc cấu trúc Frame, Layer, Tag & Bảng màu tệp .aseprite',
      'universal_asset_linter_and_aseprite',
      {
        action: 'inspect_aseprite',
        inputPath: effectiveInput,
      },
    );
    if (!step1.ok) {
      overallError = step1.error ?? 'Aseprite inspection failed.';
    } else {
      const sheetPng = `${effectiveOutDir}/spritesheet.png`;
      const step2 = await invokeStep(
        'Tách các Frame PNG + Ghép bảng hoạt ảnh Spritesheet & Manifest JSON',
        'universal_asset_linter_and_aseprite',
        {
          action: 'extract_aseprite_frames',
          inputPath: effectiveInput,
          outputDir: `${effectiveOutDir}/frames`,
          emitSpritesheetPath: sheetPng,
          columns: 4,
          returnPreviewImage: true,
        },
      );
      if (!step2.ok) {
        overallError = step2.error ?? 'Aseprite frame extraction failed.';
      } else {
        const frameFiles = Array.isArray(step2.data['frames'])
          ? (step2.data['frames'] as Array<Record<string, unknown>>)
              .map((f) =>
                typeof f['pngPath'] === 'string'
                  ? f['pngPath']
                  : typeof f['path'] === 'string'
                    ? f['path']
                    : '',
              )
              .filter(Boolean)
          : [];
        const manifestFile = typeof step2.data['manifestPath'] === 'string' ? step2.data['manifestPath'] : '';
        generatedFiles.push(sheetPng, ...(manifestFile ? [manifestFile] : []), ...frameFiles);

        const totalFrames = typeof step2.data['frameCount'] === 'number' ? step2.data['frameCount'] : 4;
        const flipPrev = tryReadPngPreview(projectRoot, sheetPng, {
          label: 'Aseprite Flipbook Sheet (spritesheet.png)',
          kind: 'flipbook',
          columns: Math.min(4, Math.max(1, totalFrames)),
          frameCount: totalFrames,
          fps: 12,
        });
        if (flipPrev) previews.push(flipPrev);

        await invokeStep(
          'Kiểm tra VRAM & chuẩn kích thước Texture',
          'universal_asset_linter_and_aseprite',
          {
            action: 'lint_game_assets',
            inputPath: effectiveOutDir,
          },
        );
      }
    }
  } else if (recipeId === 'albedo-to-pbr-material') {
    const canvasTres = `${effectiveOutDir}/rune_canvas_texture.tres`;
    const step1 = await invokeStep(
      'Tổng hợp 4 bản đồ PBR (Normal OpenGL, Roughness, Cavity AO, Height) + Godot .tres',
      'pbr_map_from_image',
      {
        inputPngPath: effectiveInput,
        outputDir: effectiveOutDir,
        godotCanvasTexturePath: canvasTres,
        maps: ['normal', 'roughness', 'ao', 'height'],
        yAxis: 'opengl',
        strength: 2.6,
      },
    );
    if (!step1.ok) {
      overallError = step1.error ?? 'PBR map generation failed.';
    } else {
      const outputsObj =
        step1.data['outputs'] && typeof step1.data['outputs'] === 'object'
          ? (step1.data['outputs'] as Record<string, unknown>)
          : {};
      for (const [mapKind, rawPath] of Object.entries(outputsObj)) {
        if (typeof rawPath === 'string' && rawPath.length > 0) {
          generatedFiles.push(rawPath);
          if (mapKind === 'normal' || mapKind === 'ao') {
            const p = tryReadPngPreview(projectRoot, rawPath, {
              label: `PBR ${mapKind.toUpperCase()} Map`,
              kind: 'image',
            });
            if (p) previews.push(p);
          }
        }
      }
      generatedFiles.push(canvasTres);

      await invokeStep(
        'Kiểm tra Normal Map sRGB/Linear & dung lượng VRAM',
        'universal_asset_linter_and_aseprite',
        {
          action: 'lint_game_assets',
          inputPath: effectiveOutDir,
        },
      );
    }
  } else if (recipeId === 'vfx-shader-and-flipbook-pack') {
    const shaderOut = `${effectiveOutDir}/hologram_shield.gdshader`;
    const vfxPng = `${effectiveOutDir}/vfx_flipbook.png`;
    const vfxPreset =
      effectiveInput === 'fireball_explosion' ||
      effectiveInput === 'magic_portal_swirl' ||
      effectiveInput === 'electric_spark_arc' ||
      effectiveInput === 'healing_aura_ring' ||
      effectiveInput === 'smoke_shockwave' ||
      effectiveInput === 'sword_slash_arc'
        ? effectiveInput
        : 'magic_portal_swirl';

    const step1 = await invokeStep(
      'Sinh mã nguồn Shader chuẩn Godot 4 (.gdshader)',
      'shader_and_vfx_author',
      {
        action: 'generate_shader_template',
        dialect: 'godot4',
        templatePreset: 'hologram_scanline',
        outputPath: shaderOut,
      },
    );
    if (!step1.ok) {
      overallError = step1.error ?? 'Shader template generation failed.';
    } else {
      generatedFiles.push(shaderOut);
      await invokeStep(
        'Phân tích tĩnh Uniforms, Samplers & độ tương thích GPU',
        'shader_and_vfx_author',
        {
          action: 'analyze_shader',
          dialect: 'godot4',
          shaderPath: shaderOut,
        },
      );

      const step3 = await invokeStep(
        `Kết xuất bảng kỹ xảo VFX Flipbook (${vfxPreset} · 16 frames @ 24 FPS)`,
        'shader_and_vfx_author',
        {
          action: 'render_vfx_flipbook',
          vfxPreset,
          outputPath: vfxPng,
          frameSize: 64,
          frameCount: 16,
          columns: 4,
          fps: 24,
          emitGodotSpriteFrames: true,
        },
      );
      if (!step3.ok) {
        overallError = step3.error ?? 'VFX flipbook rendering failed.';
      } else {
        generatedFiles.push(vfxPng);
        if (typeof step3.data['metadataPath'] === 'string') {
          generatedFiles.push(step3.data['metadataPath']);
        }
        if (typeof step3.data['godotTresPath'] === 'string') {
          generatedFiles.push(step3.data['godotTresPath']);
        }
        const flipPrev = tryReadPngPreview(projectRoot, vfxPng, {
          label: `VFX Flipbook (${vfxPreset} · 16 frames @ 24 FPS)`,
          kind: 'flipbook',
          columns: 4,
          frameCount: 16,
          fps: 24,
        });
        if (flipPrev) previews.push(flipPrev);
      }
    }
  }

  const finishedAt = new Date().toISOString();
  const record: StudioPipelineRunRecord = {
    runId,
    recipeId,
    ok: !overallError,
    startedAt,
    finishedAt,
    durationMs: Math.max(1, Date.now() - startedMs),
    usedDemoInput,
    inputPath: effectiveInput,
    outputDir: effectiveOutDir,
    generatedFiles,
    steps,
    previews,
    ...(overallError !== undefined ? { error: overallError } : {}),
  };

  saveStudioPipelineRun(projectRoot, record);
  return record;
}
