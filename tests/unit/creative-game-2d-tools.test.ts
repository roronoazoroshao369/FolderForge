import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { deflateSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  FolderForgeConfig,
  ToolContentBlock,
  ToolContext,
  ToolDefinition,
} from '../../src/core/types.js';
import {
  creativeGame2dTools,
  decodeRgbaPng,
  encodeRgbaPng,
  FROZEN_CREATIVE_GAME_2D_TOOLS,
} from '../../src/tools/creative-game-2d-tools.js';

const tempDirs: string[] = [];

interface RecordedArtifact {
  bytes: number;
  mimeType: string;
  sourceTool?: string;
  label?: string;
}

function createTestWorkspace(): {
  tmpDir: string;
  ctx: ToolContext;
  tools: Map<string, ToolDefinition>;
  recordedArtifacts: RecordedArtifact[];
} {
  const tmpDir = mkdtempSync(join(tmpdir(), 'ff-creative-game-2d-'));
  tempDirs.push(tmpDir);
  const recordedArtifacts: RecordedArtifact[] = [];

  const ctx: ToolContext = {
    config: {} as FolderForgeConfig,
    projectRoot: tmpDir,
    container: {
      policy: {
        path: {
          resolveSafe: (rawPath: string, root: string): string => {
            if (rawPath.includes('\0')) {
              throw new Error('Unsafe path: NUL byte forbidden');
            }
            const resolved = resolve(root, rawPath);
            const rel = relative(root, resolved);
            if (
              rel === '..' ||
              rel.startsWith(`..${sep}`) ||
              rel.startsWith('../') ||
              isAbsolute(rel)
            ) {
              throw new Error(`Path escapes workspace root: ${rawPath}`);
            }
            return resolved;
          },
        } as unknown as ToolContext['container']['policy']['path'],
      } as unknown as ToolContext['container']['policy'],
      artifacts: {
        put: (
          data: Buffer,
          mimeType: string,
          opts?: { sourceTool?: string; label?: string; requireValidPng?: boolean },
        ) => {
          const entry: RecordedArtifact = {
            bytes: data.byteLength,
            mimeType,
            ...(opts?.sourceTool !== undefined ? { sourceTool: opts.sourceTool } : {}),
            ...(opts?.label !== undefined ? { label: opts.label } : {}),
          };
          recordedArtifacts.push(entry);
          return { id: `art_${recordedArtifacts.length}`, ...entry };
        },
      },
    } as unknown as ToolContext['container'],
  };

  const list = creativeGame2dTools();
  const tools = new Map<string, ToolDefinition>();
  for (const t of list) {
    tools.set(t.name, t);
  }
  return { tmpDir, ctx, tools, recordedArtifacts };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

/**
 * Helper to craft a custom-filtered PNG (colorType 2 RGB or 6 RGBA, filter 0..4)
 * so we rigorously test every scanline unfilter path in `decodeRgbaPng`.
 */
function buildCustomFilteredPng(
  width: number,
  height: number,
  colorType: 2 | 6,
  filterType: 0 | 1 | 2 | 3 | 4,
  rgbaSource: Uint8Array,
): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
    }
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c = ((crcTable[(c ^ (buf[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8)) >>> 0;
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const makeChunk = (type: string, data: Buffer): Buffer => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 4, 'ascii');
    const crcBuf = Buffer.alloc(4);
    const chunkBodyChunks: Buffer[] = [Buffer.from(head.subarray(4, 8)), data];
    crcBuf.writeUInt32BE(crc32(Buffer.concat(chunkBodyChunks)), 0);
    const allChunks: Buffer[] = [head, data, crcBuf];
    return Buffer.concat(allChunks);
  };

  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const rawRows = new Uint8Array(height * (1 + stride));
  const curRow = new Uint8Array(stride);
  const prevRow = new Uint8Array(stride);

  const paeth = (a: number, b: number, c: number): number => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
  };

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const sOff = (y * width + x) * 4;
      const dOff = x * bpp;
      curRow[dOff] = rgbaSource[sOff] ?? 0;
      curRow[dOff + 1] = rgbaSource[sOff + 1] ?? 0;
      curRow[dOff + 2] = rgbaSource[sOff + 2] ?? 0;
      if (bpp === 4) {
        curRow[dOff + 3] = rgbaSource[sOff + 3] ?? 0;
      }
    }
    const rowStart = y * (1 + stride);
    rawRows[rowStart] = filterType;
    for (let i = 0; i < stride; i++) {
      const raw = curRow[i] ?? 0;
      const a = i >= bpp ? (curRow[i - bpp] ?? 0) : 0;
      const b = y > 0 ? (prevRow[i] ?? 0) : 0;
      const c = y > 0 && i >= bpp ? (prevRow[i - bpp] ?? 0) : 0;
      let filtered = raw;
      if (filterType === 1) filtered = (raw - a) & 0xff;
      else if (filterType === 2) filtered = (raw - b) & 0xff;
      else if (filterType === 3) filtered = (raw - ((a + b) >>> 1)) & 0xff;
      else if (filterType === 4) filtered = (raw - paeth(a, b, c)) & 0xff;
      rawRows[rowStart + 1 + i] = filtered;
    }
    prevRow.set(curRow);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const compressed = deflateSync(Buffer.from(rawRows));
  const outChunks: Buffer[] = [
    sig,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ];
  return Buffer.concat(outChunks);
}

describe('creative-game-2d-tools', () => {
  it('registers exact frozen metadata and strict draft-7 JSON schemas for all 3 tools', () => {
    expect(FROZEN_CREATIVE_GAME_2D_TOOLS).toEqual([
      { name: 'sprite_atlas_pack', mutates: true, risk: 'MEDIUM' },
      { name: 'pbr_map_from_image', mutates: true, risk: 'MEDIUM' },
      { name: 'ldtk_level_edit', mutates: true, risk: 'MEDIUM' },
    ]);

    const defs = creativeGame2dTools();
    expect(defs).toHaveLength(3);
    for (const def of defs) {
      expect(def.group).toBe('creative');
      expect(def.mutates).toBe(true);
      expect(def.risk).toBe('MEDIUM');
      expect(def.inputSchema.type).toBe('object');
      expect(def.inputSchema.additionalProperties).toBe(false);
    }
  });

  describe('Pure-TS RGBA/RGB PNG Codec', () => {
    it('round-trips RGBA colorType=6 losslessly and decodes RGB colorType=2 across all 5 PNG scanline filters', () => {
      const w = 11;
      const h = 9;
      const src = new Uint8Array(w * h * 4);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const idx = (y * w + x) * 4;
          src[idx] = (x * 23 + y * 7) & 0xff;
          src[idx + 1] = (x * 13 + y * 31 + 50) & 0xff;
          src[idx + 2] = (255 - x * 17 + y * 11) & 0xff;
          src[idx + 3] = (x + y) % 3 === 0 ? 0 : 200;
        }
      }

      const encoded = encodeRgbaPng(w, h, src);
      const decoded = decodeRgbaPng(encoded);
      expect(decoded.width).toBe(w);
      expect(decoded.height).toBe(h);
      expect(Array.from(decoded.rgba)).toEqual(Array.from(src));

      for (const filter of [0, 1, 2, 3, 4] as const) {
        const customRgbaPng = buildCustomFilteredPng(w, h, 6, filter, src);
        const decRgba = decodeRgbaPng(customRgbaPng);
        expect(Array.from(decRgba.rgba)).toEqual(Array.from(src));

        const customRgbPng = buildCustomFilteredPng(w, h, 2, filter, src);
        const decRgb = decodeRgbaPng(customRgbPng);
        for (let p = 0; p < w * h; p++) {
          const i = p * 4;
          expect(decRgb.rgba[i]).toBe(src[i]);
          expect(decRgb.rgba[i + 1]).toBe(src[i + 1]);
          expect(decRgb.rgba[i + 2]).toBe(src[i + 2]);
          expect(decRgb.rgba[i + 3]).toBe(255);
        }
      }
    });

    it('rejects malformed or truncated PNG buffers cleanly', () => {
      expect(() => decodeRgbaPng(Buffer.from('not-a-png'))).toThrow();
    });
  });

  describe('sprite_atlas_pack', () => {
    it('packs trimmed sprites via MaxRects-BSSF with edge extrusion, animations, 9-slice, preview image, and Godot 4 .tres', async () => {
      const { tmpDir, ctx, tools, recordedArtifacts } = createTestWorkspace();
      const tool = tools.get('sprite_atlas_pack');
      expect(tool).toBeDefined();
      if (!tool) return;

      const spritesDir = join(tmpDir, 'sprites');
      mkdirSync(spritesDir, { recursive: true });

      // Sprite 1: 16x16 canvas with 8x10 opaque red character at (4, 2)..(11, 11)
      const s1 = new Uint8Array(16 * 16 * 4);
      for (let y = 2; y < 12; y++) {
        for (let x = 4; x < 12; x++) {
          const o = (y * 16 + x) * 4;
          s1[o] = 240;
          s1[o + 1] = 40;
          s1[o + 2] = 60;
          s1[o + 3] = 255;
        }
      }
      writeFileSync(join(spritesDir, 'hero_run_01.png'), encodeRgbaPng(16, 16, s1));

      // Sprite 2: 16x16 canvas with 6x8 opaque cyan character at (5, 4)..(10, 11)
      const s2 = new Uint8Array(16 * 16 * 4);
      for (let y = 4; y < 12; y++) {
        for (let x = 5; x < 11; x++) {
          const o = (y * 16 + x) * 4;
          s2[o] = 30;
          s2[o + 1] = 210;
          s2[o + 2] = 230;
          s2[o + 3] = 255;
        }
      }
      writeFileSync(join(spritesDir, 'hero_run_02.png'), encodeRgbaPng(16, 16, s2));

      // Sprite 3: UI panel 12x12 fully opaque gold (untagged -> inferred prefix)
      const s3 = new Uint8Array(12 * 12 * 4);
      for (let i = 0; i < 12 * 12; i++) {
        const o = i * 4;
        s3[o] = 250;
        s3[o + 1] = 190;
        s3[o + 2] = 20;
        s3[o + 3] = 255;
      }
      writeFileSync(join(spritesDir, 'coin_spin_01.png'), encodeRgbaPng(12, 12, s3));

      const res = (await tool.handler(
        {
          action: 'pack_atlas',
          inputs: [
            { path: 'sprites/hero_run_01.png', tag: 'run' },
            { path: 'sprites/hero_run_02.png', tag: 'run' },
            { path: 'sprites/coin_spin_01.png' },
          ],
          outputPngPath: 'out/atlas/game_atlas.png',
          outputJsonPath: 'out/atlas/game_atlas.json',
          godotTresPath: 'out/atlas/game_frames.tres',
          padding: 2,
          extrude: 1,
          trimAlpha: true,
          maxSize: 256,
          nineSlice: { left: 3, top: 3, right: 3, bottom: 3 },
          fps: 12,
          returnPreviewImage: true,
        },
        ctx,
      )) as unknown as {
        ok: boolean;
        data?: Record<string, unknown>;
        content?: ToolContentBlock[];
      };

      expect(res.ok).toBe(true);
      expect(res.data?.outputPngPath).toBe('out/atlas/game_atlas.png');
      expect(res.data?.outputJsonPath).toBe('out/atlas/game_atlas.json');
      expect(res.data?.godotTresPath).toBe('out/atlas/game_frames.tres');
      expect(recordedArtifacts.length).toBeGreaterThanOrEqual(1);

      // Check preview image block
      expect(res.content).toBeDefined();
      const imgBlock = res.content?.find((b) => b.kind === 'image');
      expect(imgBlock).toBeDefined();
      if (imgBlock && imgBlock.kind === 'image') {
        expect(imgBlock.mimeType).toBe('image/png');
        const decodedPreview = decodeRgbaPng(Buffer.from(imgBlock.data, 'base64'));
        expect(decodedPreview.width).toBeGreaterThan(0);
      }

      // Inspect JSON manifest
      const atlasJson = JSON.parse(
        readFileSync(join(tmpDir, 'out/atlas/game_atlas.json'), 'utf8'),
      ) as {
        frames: Record<
          string,
          {
            frame: { x: number; y: number; w: number; h: number };
            trimmed: boolean;
            sourceSize: { w: number; h: number };
            spriteSourceSize: { x: number; y: number; w: number; h: number };
            pivot: { x: number; y: number };
          }
        >;
        animations: Record<string, string[]>;
        meta: { nineSlice?: { left: number; top: number; right: number; bottom: number } };
      };

      const f1 = atlasJson.frames['hero_run_01'];
      expect(f1).toBeDefined();
      if (!f1) return;
      expect(f1.trimmed).toBe(true);
      expect(f1.sourceSize).toEqual({ w: 16, h: 16 });
      expect(f1.spriteSourceSize).toEqual({ x: 4, y: 2, w: 8, h: 10 });
      expect(f1.frame.w).toBe(8);
      expect(f1.frame.h).toBe(10);
      expect(f1.pivot).toEqual({ x: 0.5, y: 1 });

      expect(atlasJson.animations['run']).toEqual(['hero_run_01', 'hero_run_02']);
      expect(atlasJson.animations['coin_spin']).toEqual(['coin_spin_01']);
      expect(atlasJson.meta.nineSlice).toEqual({ left: 3, top: 3, right: 3, bottom: 3 });

      // Verify 1px outer pixel extrusion (left edge AND top-left corner!) in packed PNG!
      const packedPng = decodeRgbaPng(readFileSync(join(tmpDir, 'out/atlas/game_atlas.png')));
      const leftExtrudeOffset = (f1.frame.y * packedPng.width + (f1.frame.x - 1)) * 4;
      expect(packedPng.rgba[leftExtrudeOffset]).toBe(240);
      expect(packedPng.rgba[leftExtrudeOffset + 1]).toBe(40);
      expect(packedPng.rgba[leftExtrudeOffset + 2]).toBe(60);
      expect(packedPng.rgba[leftExtrudeOffset + 3]).toBe(255);

      const cornerExtrudeOffset = ((f1.frame.y - 1) * packedPng.width + (f1.frame.x - 1)) * 4;
      expect(packedPng.rgba[cornerExtrudeOffset]).toBe(240);
      expect(packedPng.rgba[cornerExtrudeOffset + 3]).toBe(255);

      // Verify Godot 4 SpriteFrames .tres syntax
      const tres = readFileSync(join(tmpDir, 'out/atlas/game_frames.tres'), 'utf8');
      expect(tres).toContain('[gd_resource type="SpriteFrames"');
      expect(tres).toContain('path="res://out/atlas/game_atlas.png"');
      expect(tres).toContain('[sub_resource type="AtlasTexture"');
      expect(tres).toContain(
        `region = Rect2(${f1.frame.x}, ${f1.frame.y}, ${f1.frame.w}, ${f1.frame.h})`,
      );
      expect(tres).toContain('"speed": 12.0');
    });

    it('slices a grid sprite sheet while skipping completely transparent cells', async () => {
      const { tmpDir, ctx, tools } = createTestWorkspace();
      const tool = tools.get('sprite_atlas_pack');
      expect(tool).toBeDefined();
      if (!tool) return;

      // 3 cols x 2 rows of 8x8 cells => 24x16 image. Populate only 3 cells; leave 3 cells 100% transparent.
      const sheetW = 24;
      const sheetH = 16;
      const rgba = new Uint8Array(sheetW * sheetH * 4);
      const paintCell = (col: number, row: number, r: number, g: number, b: number): void => {
        for (let y = 1; y < 7; y++) {
          for (let x = 2; x < 6; x++) {
            const px = col * 8 + x;
            const py = row * 8 + y;
            const o = (py * sheetW + px) * 4;
            rgba[o] = r;
            rgba[o + 1] = g;
            rgba[o + 2] = b;
            rgba[o + 3] = 255;
          }
        }
      };
      paintCell(0, 0, 255, 0, 0);
      paintCell(2, 0, 0, 255, 0);
      paintCell(1, 1, 0, 0, 255);

      mkdirSync(join(tmpDir, 'sheets'), { recursive: true });
      writeFileSync(join(tmpDir, 'sheets/slime.png'), encodeRgbaPng(sheetW, sheetH, rgba));

      const res = (await tool.handler(
        {
          action: 'slice_sheet',
          inputPngPath: 'sheets/slime.png',
          frameWidth: 8,
          frameHeight: 8,
          outputDir: 'out/sliced',
          prefix: 'slime_hop',
          godotTresPath: 'out/sliced/slime_hop.tres',
        },
        ctx,
      )) as unknown as {
        ok: boolean;
        data?: {
          frameCount: number;
          skippedEmptyCells: number;
          frames: Array<{ path: string; width: number; height: number }>;
        };
      };

      expect(res.ok).toBe(true);
      expect(res.data?.frameCount).toBe(3);
      expect(res.data?.skippedEmptyCells).toBe(3);
      expect(res.data?.frames).toHaveLength(3);
      for (const frameInfo of res.data?.frames ?? []) {
        expect(frameInfo.path.includes('\\')).toBe(false);
        expect(existsSync(join(tmpDir, frameInfo.path))).toBe(true);
        expect(frameInfo.width).toBe(4);
        expect(frameInfo.height).toBe(6);
      }
      expect(existsSync(join(tmpDir, 'out/sliced/slime_hop.tres'))).toBe(true);
    });
  });

  describe('pbr_map_from_image', () => {
    it('generates height, Scharr/Sobel normal (OpenGL vs DirectX Y-flip), roughness, cavity AO, and Godot 4 CanvasTexture', async () => {
      const { tmpDir, ctx, tools } = createTestWorkspace();
      const tool = tools.get('pbr_map_from_image');
      expect(tool).toBeDefined();
      if (!tool) return;

      const w = 32;
      const h = 32;
      const rgba = new Uint8Array(w * h * 4);
      for (let y = 2; y < h - 2; y++) {
        for (let x = 2; x < w - 2; x++) {
          const o = (y * w + x) * 4;
          let val = 60;
          if (x >= 4 && x <= 14 && y >= 8 && y <= 23) {
            val = y === 15 ? 25 : 235;
          } else if (x >= 18 && x <= 28 && y >= 8 && y <= 23) {
            val = (x + y) % 2 === 0 ? 245 : 35;
          }
          rgba[o] = val;
          rgba[o + 1] = val;
          rgba[o + 2] = val;
          rgba[o + 3] = 255;
        }
      }

      mkdirSync(join(tmpDir, 'tex'), { recursive: true });
      writeFileSync(join(tmpDir, 'tex/stone_tile.png'), encodeRgbaPng(w, h, rgba));

      const glRes = (await tool.handler(
        {
          inputPngPath: 'tex/stone_tile.png',
          outputDir: 'out/pbr_gl',
          strength: 3.0,
          yAxis: 'opengl',
          godotCanvasTexturePath: 'out/pbr_gl/stone_canvas.tres',
          returnPreviewImage: true,
        },
        ctx,
      )) as unknown as {
        ok: boolean;
        data?: { outputs: Record<string, string>; godotCanvasTexturePath?: string };
        content?: ToolContentBlock[];
      };

      const dxRes = (await tool.handler(
        {
          inputPngPath: 'tex/stone_tile.png',
          outputDir: 'out/pbr_dx',
          strength: 3.0,
          yAxis: 'directx',
          maps: ['normal'],
          returnPreviewImage: false,
        },
        ctx,
      )) as unknown as {
        ok: boolean;
        data?: { outputs: Record<string, string> };
        content?: ToolContentBlock[];
      };

      expect(glRes.ok).toBe(true);
      expect(dxRes.ok).toBe(true);
      expect(glRes.content?.some((c) => c.kind === 'image')).toBe(true);
      expect(dxRes.content).toBe(undefined);

      const glNormal = decodeRgbaPng(
        readFileSync(join(tmpDir, glRes.data?.outputs['normal'] ?? '')),
      );
      const dxNormal = decodeRgbaPng(
        readFileSync(join(tmpDir, dxRes.data?.outputs['normal'] ?? '')),
      );
      const roughPng = decodeRgbaPng(
        readFileSync(join(tmpDir, glRes.data?.outputs['roughness'] ?? '')),
      );
      const aoPng = decodeRgbaPng(readFileSync(join(tmpDir, glRes.data?.outputs['ao'] ?? '')));
      const heightPng = decodeRgbaPng(
        readFileSync(join(tmpDir, glRes.data?.outputs['height'] ?? '')),
      );

      // Alpha mask preserved on normal map
      expect(glNormal.rgba[3]).toBe(0);
      expect(glNormal.rgba[(10 * w + 8) * 4 + 3]).toBe(255);

      // Top bevel of raised plateau at (x=9, y=8): OpenGL ny > 0 (G > 128), DirectX ny < 0 (G < 128)
      const bevelIdx = (8 * w + 9) * 4;
      const gOpenGl = (glNormal.rgba[bevelIdx + 1] ?? 128) - 128;
      const gDirectX = (dxNormal.rgba[bevelIdx + 1] ?? 128) - 128;
      expect(gOpenGl).toBeGreaterThan(10);
      expect(gDirectX).toBeLessThan(-10);

      // Height map: bright plateau > dark background
      const plateauHeight = heightPng.rgba[(11 * w + 9) * 4] ?? 0;
      const bgHeight = heightPng.rgba[(4 * w + 4) * 4] ?? 0;
      expect(plateauHeight).toBeGreaterThan(bgHeight + 100);

      // Roughness: noisy checkerboard (x=23, y=15) > smooth plateau (x=9, y=11)
      const noisyRough = roughPng.rgba[(15 * w + 23) * 4] ?? 0;
      const smoothRough = roughPng.rgba[(11 * w + 9) * 4] ?? 0;
      expect(noisyRough).toBeGreaterThan(smoothRough + 30);

      // AO: dark crease at (x=9, y=15) is occluded (< plateau AO at x=9, y=11)
      const creaseAo = aoPng.rgba[(15 * w + 9) * 4] ?? 255;
      const flatAo = aoPng.rgba[(11 * w + 9) * 4] ?? 0;
      expect(creaseAo).toBeLessThan(flatAo - 20);

      // Godot 4 CanvasTexture .tres verification
      const canvasTres = readFileSync(join(tmpDir, 'out/pbr_gl/stone_canvas.tres'), 'utf8');
      expect(canvasTres).toContain('[gd_resource type="CanvasTexture"');
      expect(canvasTres).toContain('diffuse_texture = ExtResource(');
      expect(canvasTres).toContain('normal_texture = ExtResource(');
      expect(canvasTres).toContain('specular_texture = ExtResource(');
    });
  });

  describe('ldtk_level_edit', () => {
    it('creates, updates, and inspects an LDtk v1.5.3 project with IntGrid rects/cells and UUID entities', async () => {
      const { tmpDir, ctx, tools } = createTestWorkspace();
      const tool = tools.get('ldtk_level_edit');
      expect(tool).toBeDefined();
      if (!tool) return;

      const upsertRes = (await tool.handler(
        {
          action: 'upsert_level',
          ldtkPath: 'levels/world.ldtk',
          levelIdentifier: 'Crypt_01',
          cols: 20,
          rows: 14,
          gridSize: 16,
          rects: [
            { x: 0, y: 0, w: 20, h: 1, value: 1 },
            { x: 0, y: 13, w: 20, h: 1, value: 1 },
            { x: 5, y: 10, w: 4, h: 2, value: 2 },
          ],
          cells: [
            { x: 6, y: 9, value: 3 },
            { x: 7, y: 9, value: 3 },
          ],
          entities: [
            { id: 'PlayerSpawn', gridX: 2, gridY: 11, fields: { facing: 'right' } },
            { id: 'Chest', gridX: 15, gridY: 11, fields: { gold: 100, mimic: false } },
            { id: 'LevelExit', gridX: 18, gridY: 11 },
          ],
        },
        ctx,
      )) as unknown as { ok: boolean; data?: Record<string, unknown> };

      expect(upsertRes.ok).toBe(true);
      expect(existsSync(join(tmpDir, 'levels/world.ldtk'))).toBe(true);

      const inspectRes = (await tool.handler(
        {
          action: 'inspect',
          ldtkPath: 'levels/world.ldtk',
        },
        ctx,
      )) as unknown as {
        ok: boolean;
        data?: {
          jsonVersion: string;
          levelCount: number;
          intGridLegend: Record<string, string>;
          levels: Array<{
            identifier: string;
            cols: number;
            rows: number;
            gridSize: number;
            entityCounts: Record<string, number>;
          }>;
        };
      };

      expect(inspectRes.ok).toBe(true);
      expect(inspectRes.data?.jsonVersion).toBe('1.5.3');
      expect(inspectRes.data?.levelCount).toBe(1);
      expect(inspectRes.data?.intGridLegend['1']).toBe('wall');
      expect(inspectRes.data?.intGridLegend['2']).toBe('water');
      expect(inspectRes.data?.intGridLegend['3']).toBe('platform');

      const lvl = inspectRes.data?.levels[0];
      expect(lvl?.identifier).toBe('Crypt_01');
      expect(lvl?.cols).toBe(20);
      expect(lvl?.rows).toBe(14);
      expect(lvl?.entityCounts).toEqual({ PlayerSpawn: 1, Chest: 1, LevelExit: 1 });
    });

    it('procedurally generates deterministic playable dungeons across all 3 algorithms with guaranteed BFS/A* reachability and minimap PNG', async () => {
      const { tmpDir, ctx, tools } = createTestWorkspace();
      const tool = tools.get('ldtk_level_edit');
      expect(tool).toBeDefined();
      if (!tool) return;

      for (const algorithm of ['bsp_rooms', 'cellular_caves', 'wfc_corridors'] as const) {
        const ldtkRel = `levels/${algorithm}.ldtk`;
        const minimapRel = `levels/${algorithm}_minimap.png`;
        const genRes = (await tool.handler(
          {
            action: 'generate_dungeon',
            ldtkPath: ldtkRel,
            levelIdentifier: `Stage_${algorithm}`,
            algorithm,
            cols: 36,
            rows: 24,
            gridSize: 16,
            seed: 20261222,
            enemyCount: 4,
            chestCount: 3,
            minimapPngPath: minimapRel,
            returnPreviewImage: true,
          },
          ctx,
        )) as unknown as {
          ok: boolean;
          data?: {
            reachable: boolean;
            shortestPathSteps: number;
            minimapPngPath?: string;
            playerSpawn: { x: number; y: number };
            levelExit: { x: number; y: number };
          };
          content?: ToolContentBlock[];
        };

        // Determinism check with identical seed
        const repeatRel = `levels/${algorithm}_repeat.ldtk`;
        const repeatRes = (await tool.handler(
          {
            action: 'generate_dungeon',
            ldtkPath: repeatRel,
            levelIdentifier: `Stage_${algorithm}`,
            algorithm,
            cols: 36,
            rows: 24,
            gridSize: 16,
            seed: 20261222,
            enemyCount: 4,
            chestCount: 3,
            returnPreviewImage: false,
          },
          ctx,
        )) as unknown as {
          ok: boolean;
          data?: {
            shortestPathSteps: number;
            playerSpawn: { x: number; y: number };
            levelExit: { x: number; y: number };
          };
        };

        expect(genRes.ok).toBe(true);
        expect(repeatRes.ok).toBe(true);
        expect(repeatRes.data?.shortestPathSteps).toBe(genRes.data?.shortestPathSteps);
        expect(repeatRes.data?.playerSpawn).toEqual(genRes.data?.playerSpawn);
        expect(repeatRes.data?.levelExit).toEqual(genRes.data?.levelExit);

        expect(genRes.data?.reachable).toBe(true);
        expect(genRes.data?.shortestPathSteps).toBeGreaterThan(0);
        expect(genRes.data?.minimapPngPath).toBe(minimapRel);
        expect(genRes.content?.some((b) => b.kind === 'image' && b.mimeType === 'image/png')).toBe(
          true,
        );

        const minimap = decodeRgbaPng(readFileSync(join(tmpDir, minimapRel)));
        expect(minimap.width).toBeGreaterThanOrEqual(36);
        expect(minimap.height).toBeGreaterThanOrEqual(24);

        const rawLdtk = JSON.parse(readFileSync(join(tmpDir, ldtkRel), 'utf8')) as {
          levels: Array<{
            layerInstances: Array<{
              __identifier: string;
              __cWid: number;
              __cHei: number;
              intGridCsv: number[];
              entityInstances: Array<{ __identifier: string; iid: string; __grid: [number, number] }>;
            }>;
          }>;
        };
        const levelObj = rawLdtk.levels[0];
        expect(levelObj).toBeDefined();
        const colLayer = levelObj?.layerInstances.find((l) => l.__identifier === 'Collisions');
        const entLayer = levelObj?.layerInstances.find((l) => l.__identifier === 'Entities');
        expect(colLayer).toBeDefined();
        expect(entLayer).toBeDefined();
        if (!colLayer || !entLayer) continue;

        for (const ent of entLayer.entityInstances) {
          expect(
            /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(ent.iid),
          ).toBe(true);
        }

        const spawn = entLayer.entityInstances.find((e) => e.__identifier === 'PlayerSpawn');
        const exit = entLayer.entityInstances.find((e) => e.__identifier === 'LevelExit');
        expect(spawn).toBeDefined();
        expect(exit).toBeDefined();
        if (!spawn || !exit) continue;

        const cols = colLayer.__cWid;
        const rows = colLayer.__cHei;
        const grid = colLayer.intGridCsv;
        const isWalkable = (gx: number, gy: number): boolean => {
          if (gx < 0 || gy < 0 || gx >= cols || gy >= rows) return false;
          const v = grid[gy * cols + gx] ?? 1;
          return v === 0 || v === 3;
        };

        const visited = new Uint8Array(cols * rows);
        const queue: Array<[number, number, number]> = [[spawn.__grid[0], spawn.__grid[1], 0]];
        visited[spawn.__grid[1] * cols + spawn.__grid[0]] = 1;
        let foundSteps = -1;
        while (queue.length > 0) {
          const cur = queue.shift();
          if (!cur) break;
          const [cx, cy, dist] = cur;
          if (cx === exit.__grid[0] && cy === exit.__grid[1]) {
            foundSteps = dist;
            break;
          }
          for (const [dx, dy] of [
            [1, 0],
            [-1, 0],
            [0, 1],
            [0, -1],
          ] as const) {
            const nx = cx + dx;
            const ny = cy + dy;
            if (isWalkable(nx, ny) && (visited[ny * cols + nx] ?? 0) === 0) {
              visited[ny * cols + nx] = 1;
              queue.push([nx, ny, dist + 1]);
            }
          }
        }
        expect(foundSteps).toBe(genRes.data?.shortestPathSteps);
        expect(foundSteps).toBeGreaterThan(0);
      }
    });

    it('rejects workspace path traversal and malformed inputs cleanly across all tools', async () => {
      const { ctx, tools } = createTestWorkspace();
      const ldtkTool = tools.get('ldtk_level_edit');
      const atlasTool = tools.get('sprite_atlas_pack');
      const pbrTool = tools.get('pbr_map_from_image');

      const r1 = (await ldtkTool?.handler({ action: 'inspect', ldtkPath: '../escape.ldtk' }, ctx)) as unknown as {
        ok: boolean;
        error?: string;
      };
      expect(r1.ok).toBe(false);
      expect(r1.error).toContain('escapes workspace');

      const r2 = (await atlasTool?.handler(
        {
          action: 'pack_atlas',
          inputs: [{ path: '../outside.png' }],
          outputPngPath: 'atlas.png',
        },
        ctx,
      )) as unknown as { ok: boolean; error?: string };
      expect(r2.ok).toBe(false);

      const r3 = (await pbrTool?.handler({ inputPngPath: '../outside.png' }, ctx)) as unknown as {
        ok: boolean;
        error?: string;
      };
      expect(r3.ok).toBe(false);

      const r4 = (await ldtkTool?.handler(
        { action: 'inspect', ldtkPath: 'levels/not_ldtk.json' },
        ctx,
      )) as unknown as { ok: boolean; error?: string };
      expect(r4.ok).toBe(false);
    });
  });
});
