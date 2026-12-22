import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import type { FolderForgeConfig, ToolContext, ToolDefinition } from '../../src/core/types.js';
import { PathPolicy } from '../../src/policy/path-policy.js';
import {
  FROZEN_GAME_AUDIO_AND_DESIGN_TOOLS,
  gameAudioAndDesignTools,
} from '../../src/tools/game-audio-and-design-tools.js';

const tempRoots: string[] = [];

function createTempWorkspace(): { projectRoot: string; ctx: ToolContext } {
  const projectRoot = mkdtempSync(join(tmpdir(), 'ff-game-audio-design-'));
  tempRoots.push(projectRoot);
  const pathPolicy = new PathPolicy([projectRoot], ['**/.env', '**/.git/**']);
  const ctx: ToolContext = {
    config: {} as FolderForgeConfig,
    projectRoot,
    container: {
      policy: { path: pathPolicy },
    },
  };
  return { projectRoot, ctx };
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function getTool(tools: readonly ToolDefinition[], name: string): ToolDefinition {
  const found = tools.find((t) => t.name === name);
  if (!found) throw new Error(`Tool not registered: ${name}`);
  return found;
}

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i] ?? 0;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput: Buffer[] = [typeBuf, data];
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat(crcInput)), 0);
  const out: Buffer[] = [lenBuf, typeBuf, data, crcBuf];
  return Buffer.concat(out);
}

function makeSolidPng(width: number, height: number): Buffer {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const rowBytes = 1 + width * 4;
  const raw = Buffer.alloc(height * rowBytes, 128);
  for (let y = 0; y < height; y += 1) {
    raw[y * rowBytes] = 0;
  }
  const chunks: Buffer[] = [
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ];
  return Buffer.concat(chunks);
}

/**
 * Builds a genuine binary GLB 2.0 buffer containing:
 * - Quad mesh (4 vertices, 6 indices = 2 triangles)
 * - 2-joint skin + inverseBindMatrices
 * - Embedded PNG image inside bufferView
 * - Intentional bloat: editor `extras`, 1 orphan node, 1 unused material, 1 unused accessor + dead bytes
 */
function buildBloatedTestGlb(pngWidth = 64, pngHeight = 64): Buffer {
  // Quad positions (4 * VEC3 float32 = 48 bytes)
  const posFloats = new Float32Array([
    -1, 0, -1,
    1, 0, -1,
    1, 0, 1,
    -1, 0, 1,
  ]);
  const posBuf = Buffer.from(posFloats.buffer, posFloats.byteOffset, posFloats.byteLength);

  // Quad indices (6 * uint16 = 12 bytes)
  const idxUint16 = new Uint16Array([0, 1, 2, 0, 2, 3]);
  const idxBuf = Buffer.from(idxUint16.buffer, idxUint16.byteOffset, idxUint16.byteLength);

  // 2 * MAT4 float32 inverseBindMatrices (2 * 64 = 128 bytes)
  const ibmFloats = new Float32Array(32);
  ibmFloats[0] = 1;
  ibmFloats[5] = 1;
  ibmFloats[10] = 1;
  ibmFloats[15] = 1;
  ibmFloats[16] = 1;
  ibmFloats[21] = 1;
  ibmFloats[26] = 1;
  ibmFloats[31] = 1;
  const ibmBuf = Buffer.from(ibmFloats.buffer, ibmFloats.byteOffset, ibmFloats.byteLength);

  // Dead unused bufferView payload (256 bytes of bloat)
  const deadBuf = Buffer.alloc(256, 0xaa);

  // Embedded PNG texture
  const pngBuf = makeSolidPng(pngWidth, pngHeight);
  const pngPad = (4 - (pngBuf.byteLength % 4)) % 4;
  const pngPadBuf = Buffer.alloc(pngPad, 0);

  // Offsets:
  // bv0 (pos): 0..48
  // bv1 (idx): 48..60 + 0 (60 is 4-byte aligned)
  // bv2 (ibm): 60..188
  // bv3 (dead unused): 188..444
  // bv4 (png): 444..(444 + pngBuf.length)
  const binParts: Buffer[] = [posBuf, idxBuf, ibmBuf, deadBuf, pngBuf, pngPadBuf];
  const binChunk = Buffer.concat(binParts);

  const gltfJson = {
    asset: {
      version: '2.0',
      generator: 'Blender 4.3 Export',
      extras: { authorNotes: 'strip-me-root', tempHistory: Array.from({ length: 20 }, (_, i) => i) },
    },
    scene: 0,
    scenes: [{ name: 'MainScene', nodes: [0], extras: { viewportShade: 'MATERIAL' } }],
    nodes: [
      {
        name: 'HeroMeshNode',
        mesh: 0,
        skin: 0,
        children: [1, 2],
        extras: { customTag: 'hero' },
      },
      { name: 'JointRoot', translation: [0, 0, 0] },
      { name: 'JointTip', translation: [0, 1, 0] },
      {
        name: 'OrphanEditorHelperCube',
        translation: [999, 999, 999],
        extras: { hiddenHelper: true, description: 'unused orphan node that should be stripped' },
      },
    ],
    meshes: [
      {
        name: 'QuadFloor',
        extras: { subdLevel: 0 },
        primitives: [
          {
            attributes: { POSITION: 0 },
            indices: 1,
            material: 0,
            mode: 4,
          },
        ],
      },
    ],
    materials: [
      {
        name: 'UsedPbrMat',
        pbrMetallicRoughness: {
          baseColorTexture: { index: 0 },
          metallicFactor: 0.1,
          roughnessFactor: 0.8,
        },
        extras: { shaderGraphJson: '{"nodes":[1,2,3,4,5]}' },
      },
      {
        name: 'UnusedScratchMat',
        pbrMetallicRoughness: {
          baseColorFactor: [1, 0, 1, 1],
        },
        extras: { scratch: true },
      },
    ],
    textures: [{ sampler: 0, source: 0 }],
    samplers: [{ magFilter: 9729, minFilter: 9987 }],
    images: [{ bufferView: 4, mimeType: 'image/png', name: 'albedo' }],
    skins: [
      {
        name: 'HeroRig',
        inverseBindMatrices: 2,
        joints: [1, 2],
      },
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 4,
        type: 'VEC3',
        min: [-1, 0, -1],
        max: [1, 0, 1],
      },
      {
        bufferView: 1,
        componentType: 5123,
        count: 6,
        type: 'SCALAR',
        min: [0],
        max: [3],
      },
      {
        bufferView: 2,
        componentType: 5126,
        count: 2,
        type: 'MAT4',
      },
      {
        // Unreferenced accessor pointing to dead 256-byte bufferView 3
        bufferView: 3,
        componentType: 5126,
        count: 16,
        type: 'VEC4',
      },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 48, target: 34962 },
      { buffer: 0, byteOffset: 48, byteLength: 12, target: 34963 },
      { buffer: 0, byteOffset: 60, byteLength: 128 },
      { buffer: 0, byteOffset: 188, byteLength: 256 },
      { buffer: 0, byteOffset: 444, byteLength: pngBuf.byteLength },
    ],
    buffers: [{ byteLength: binChunk.byteLength }],
  };

  // Pretty-print JSON intentionally to simulate uncompacted DCC exporter output
  const jsonRaw = Buffer.from(JSON.stringify(gltfJson, null, 2), 'utf8');
  const jsonPad = (4 - (jsonRaw.byteLength % 4)) % 4;
  const jsonPadParts: Buffer[] = [jsonRaw, Buffer.alloc(jsonPad, 0x20)];
  const jsonAligned = Buffer.concat(jsonPadParts);

  const totalLength = 12 + 8 + jsonAligned.byteLength + 8 + binChunk.byteLength;
  const glbHeader = Buffer.alloc(20);
  glbHeader.writeUInt32LE(0x46546c67, 0); // 'glTF'
  glbHeader.writeUInt32LE(2, 4);
  glbHeader.writeUInt32LE(totalLength, 8);
  glbHeader.writeUInt32LE(jsonAligned.byteLength, 12);
  glbHeader.writeUInt32LE(0x4e4f534a, 16); // 'JSON'

  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(binChunk.byteLength, 0);
  binHeader.writeUInt32LE(0x004e4942, 4); // 'BIN\0'

  const fullParts: Buffer[] = [glbHeader, jsonAligned, binHeader, binChunk];
  return Buffer.concat(fullParts);
}

describe('Game Audio, GLB/CC0 Asset Pipeline & Game Design Simulation Tools', () => {
  it('exports exact frozen schema-lock definitions and draft-7 object schemas', () => {
    const tools = gameAudioAndDesignTools();
    expect(tools.map((t) => ({ name: t.name, mutates: t.mutates, risk: t.risk }))).toEqual(
      FROZEN_GAME_AUDIO_AND_DESIGN_TOOLS,
    );
    expect(tools.map((t) => t.group)).toEqual([
      'media',
      'creative',
      'creative',
      'game',
      'game',
    ]);
    for (const tool of tools) {
      expect(tool.inputSchema.type).toBe('object');
      expect(tool.inputSchema.additionalProperties).toBe(false);
      expect(tool.description.length).toBeGreaterThan(20);
    }
  });

  describe('1. sfx_synthesize', () => {
    it('synthesizes all 12 presets into valid 16-bit PCM WAVs with audio preview & deterministic seeds', async () => {
      const { projectRoot, ctx } = createTempWorkspace();
      const sfxTool = getTool(gameAudioAndDesignTools(), 'sfx_synthesize');

      const presets = [
        'pickupCoin',
        'laserShoot',
        'explosion',
        'powerUp',
        'hitHurt',
        'jump',
        'blipSelect',
        'swordSlash',
        'shieldBlock',
        'footstepStone',
        'footstepGrass',
        'uiConfirm',
      ] as const;

      for (const preset of presets) {
        const outRel = `audio/presets/${preset}.wav`;
        const res = await sfxTool.handler(
          {
            action: 'preset',
            preset,
            seed: 2026,
            outputWavPath: outRel,
            includeAudioPreview: preset === 'pickupCoin',
          },
          ctx,
        );
        expect(res.ok).toBe(true);
        const data = res.data as {
          outputWavPath: string;
          sampleRate: number;
          sampleCount: number;
          peakDbfs: number;
          rmsDb: number;
          bytes: number;
        };
        expect(data.outputWavPath).toBe(outRel);
        expect(data.sampleRate).toBe(44_100);
        expect(data.sampleCount).toBeGreaterThan(500);
        expect(data.peakDbfs).toBeGreaterThan(-1.2);
        expect(data.peakDbfs).toBeLessThan(-0.8);
        expect(data.rmsDb).toBeGreaterThan(-45);

        const wavBytes = readFileSync(join(projectRoot, outRel));
        expect(wavBytes.byteLength).toBe(44 + data.sampleCount * 2);
        expect(wavBytes.subarray(0, 4).toString('ascii')).toBe('RIFF');
        expect(wavBytes.subarray(8, 12).toString('ascii')).toBe('WAVE');
        expect(wavBytes.subarray(12, 16).toString('ascii')).toBe('fmt ');
        expect(wavBytes.readUInt16LE(20)).toBe(1); // Linear PCM
        expect(wavBytes.readUInt16LE(22)).toBe(1); // Mono
        expect(wavBytes.readUInt32LE(24)).toBe(44_100);
        expect(wavBytes.readUInt16LE(34)).toBe(16); // 16-bit
        expect(wavBytes.subarray(36, 40).toString('ascii')).toBe('data');
        expect(wavBytes.readUInt32LE(40)).toBe(data.sampleCount * 2);

        // Verify non-zero PCM energy directly from decoded Int16 samples
        let energySum = 0;
        for (let offset = 44; offset + 2 <= wavBytes.byteLength; offset += 2) {
          const sample = wavBytes.readInt16LE(offset) / 32768;
          energySum += sample * sample;
        }
        expect(energySum).toBeGreaterThan(1);

        if (preset === 'pickupCoin') {
          expect(res.content).toHaveLength(1);
          const block = res.content?.[0] as unknown as {
            kind: string;
            mimeType: string;
            data: string;
          };
          expect(block.kind).toBe('audio');
          expect(block.mimeType).toBe('audio/wav');
          expect(Buffer.from(block.data, 'base64').equals(wavBytes)).toBe(true);
        } else {
          expect(res.content).toBeUndefined();
        }
      }

      // Determinism check: identical seed produces byte-identical WAV
      await sfxTool.handler(
        { action: 'preset', preset: 'laserShoot', seed: 777, outputWavPath: 'audio/det_a.wav' },
        ctx,
      );
      await sfxTool.handler(
        { action: 'preset', preset: 'laserShoot', seed: 777, outputWavPath: 'audio/det_b.wav' },
        ctx,
      );
      expect(
        readFileSync(join(projectRoot, 'audio/det_a.wav')).equals(
          readFileSync(join(projectRoot, 'audio/det_b.wav')),
        ),
      ).toBe(true);
    });

    it('mixes multi-layer custom synth specs and generates batch variations for Godot/Unity', async () => {
      const { projectRoot, ctx } = createTempWorkspace();
      const sfxTool = getTool(gameAudioAndDesignTools(), 'sfx_synthesize');

      const layeredRes = await sfxTool.handler(
        {
          action: 'layered_spec',
          sampleRate: 22_050,
          seed: 99,
          outputWavPath: 'sfx/plasma_charge.wav',
          layers: [
            {
              waveform: 'sawtooth',
              startFreqHz: 110,
              endFreqHz: 880,
              attackMs: 25,
              decayMs: 60,
              sustainLevel: 0.7,
              releaseMs: 90,
              lowpassHz: 3200,
              gain: 0.9,
            },
            {
              waveform: 'pink_noise',
              startFreqHz: 500,
              endFreqHz: 1200,
              attackMs: 10,
              decayMs: 40,
              sustainLevel: 0.4,
              releaseMs: 80,
              bitcrushBits: 6,
              gain: 0.5,
            },
          ],
        },
        ctx,
      );
      expect(layeredRes.ok).toBe(true);
      const layeredData = layeredRes.data as {
        sampleRate: number;
        peakDbfs: number;
        rmsDb: number;
        layerCount: number;
      };
      expect(layeredData.layerCount).toBe(2);
      expect(layeredData.sampleRate).toBe(22_050);
      expect(layeredData.peakDbfs).toBeCloseTo(-1.0, 1);

      // Batch variations (2..8)
      const batchRes = await sfxTool.handler(
        {
          action: 'batch_variations',
          preset: 'footstepStone',
          count: 4,
          seed: 555,
          outputWavPath: 'sfx/steps/stone.wav',
        },
        ctx,
      );
      expect(batchRes.ok).toBe(true);
      const batchData = batchRes.data as {
        count: number;
        variations: Array<{ outputWavPath: string; pitchShiftSemitones: number }>;
        engineIntegration: { godotResourceType: string; unityAssetType: string };
      };
      expect(batchData.count).toBe(4);
      expect(batchData.variations.map((v) => v.outputWavPath)).toEqual([
        'sfx/steps/stone_01.wav',
        'sfx/steps/stone_02.wav',
        'sfx/steps/stone_03.wav',
        'sfx/steps/stone_04.wav',
      ]);
      for (const v of batchData.variations) {
        expect(existsSync(join(projectRoot, v.outputWavPath))).toBe(true);
      }
      const uniquePitches = new Set(batchData.variations.map((v) => v.pitchShiftSemitones));
      expect(uniquePitches.size).toBeGreaterThan(1);
      expect(batchData.engineIntegration).toEqual({
        godotResourceType: 'AudioStreamRandomizer',
        unityAssetType: 'AudioRandomContainer',
      });

      // Path escape must fail safely
      const escaped = await sfxTool.handler(
        { action: 'preset', preset: 'jump', outputWavPath: '../escape.wav' },
        ctx,
      );
      expect(escaped.ok).toBe(false);
    });
  });

  describe('2. asset_gltf_optimize', () => {
    it('inspects binary GLB 2.0 telemetry (including PNG dimensions), checks budgets, and losslessly compacts GLB', async () => {
      const { projectRoot, ctx } = createTempWorkspace();
      const gltfTool = getTool(gameAudioAndDesignTools(), 'asset_gltf_optimize');

      const bloatedGlb = buildBloatedTestGlb(128, 128);
      mkdirSync(join(projectRoot, 'assets'), { recursive: true });
      writeFileSync(join(projectRoot, 'assets/hero_bloated.glb'), bloatedGlb);

      // 1. inspectOnly: true must NOT write outputGlbPath even if supplied
      const inspectRes = await gltfTool.handler(
        {
          inputPath: 'assets/hero_bloated.glb',
          targetProfile: 'godot_desktop',
          outputGlbPath: 'assets/should_not_exist.glb',
          inspectOnly: true,
        },
        ctx,
      );
      expect(inspectRes.ok).toBe(true);
      expect(existsSync(join(projectRoot, 'assets/should_not_exist.glb'))).toBe(false);

      const inspectData = inspectRes.data as {
        khronosValid: boolean;
        budgetStatus: string;
        telemetry: {
          meshCount: number;
          primitiveCount: number;
          vertexCount: number;
          triangleCount: number;
          materialCount: number;
          skinCount: number;
          maxJointsPerSkin: number;
          textureCount: number;
          fileBytes: number;
          estimatedGpuVramMb: number;
          images: Array<{ width: number; height: number; estimatedDimensions: boolean }>;
        };
      };
      expect(inspectData.khronosValid).toBe(true);
      expect(inspectData.budgetStatus).toBe('pass');
      expect(inspectData.telemetry.meshCount).toBe(1);
      expect(inspectData.telemetry.primitiveCount).toBe(1);
      expect(inspectData.telemetry.vertexCount).toBe(4);
      expect(inspectData.telemetry.triangleCount).toBe(2);
      expect(inspectData.telemetry.materialCount).toBe(2);
      expect(inspectData.telemetry.skinCount).toBe(1);
      expect(inspectData.telemetry.maxJointsPerSkin).toBe(2);
      expect(inspectData.telemetry.textureCount).toBe(1);
      expect(inspectData.telemetry.fileBytes).toBe(bloatedGlb.byteLength);
      expect(inspectData.telemetry.estimatedGpuVramMb).toBeGreaterThan(0);
      expect(inspectData.telemetry.images[0]).toEqual({
        index: 0,
        width: 128,
        height: 128,
        estimatedDimensions: false,
      });

      // 2. Lossless optimize + repack into clean 4-byte aligned binary GLB
      const optRes = await gltfTool.handler(
        {
          inputPath: 'assets/hero_bloated.glb',
          targetProfile: 'godot_mobile',
          outputGlbPath: 'assets/hero_clean.glb',
        },
        ctx,
      );
      expect(optRes.ok).toBe(true);
      const optData = optRes.data as {
        optimization: {
          outputGlbPath: string;
          outputBytes: number;
          bytesSaved: number;
          strippedExtrasCount: number;
          strippedOrphanNodes: number;
          strippedUnusedMaterials: number;
          strippedUnusedAccessors: number;
        };
      };
      expect(optData.optimization.outputGlbPath).toBe('assets/hero_clean.glb');
      expect(optData.optimization.bytesSaved).toBeGreaterThan(300);
      expect(optData.optimization.strippedOrphanNodes).toBe(1);
      expect(optData.optimization.strippedUnusedMaterials).toBe(1);
      expect(optData.optimization.strippedUnusedAccessors).toBe(1);
      expect(optData.optimization.strippedExtrasCount).toBeGreaterThanOrEqual(4);

      const outGlb = readFileSync(join(projectRoot, 'assets/hero_clean.glb'));
      expect(outGlb.byteLength % 4).toBe(0);
      expect(outGlb.readUInt32LE(0)).toBe(0x46546c67);
      expect(outGlb.readUInt32LE(4)).toBe(2);
      expect(outGlb.readUInt32LE(8)).toBe(outGlb.byteLength);

      // Re-inspect the optimized GLB to verify 100% structural validity and preserved geometry
      const verifyRes = await gltfTool.handler(
        {
          inputPath: 'assets/hero_clean.glb',
          targetProfile: 'vr_quest',
          inspectOnly: true,
        },
        ctx,
      );
      expect(verifyRes.ok).toBe(true);
      const verifyData = verifyRes.data as typeof inspectData;
      expect(verifyData.khronosValid).toBe(true);
      expect(verifyData.budgetStatus).toBe('pass');
      expect(verifyData.telemetry.vertexCount).toBe(4);
      expect(verifyData.telemetry.triangleCount).toBe(2);
      expect(verifyData.telemetry.materialCount).toBe(1);
    });

    it('flags budget warnings on vr_quest and rejects structurally invalid glTF files on write', async () => {
      const { projectRoot, ctx } = createTempWorkspace();
      const gltfTool = getTool(gameAudioAndDesignTools(), 'asset_gltf_optimize');

      // 4096x4096 PNG exceeds vr_quest 2048px & VRAM budget
      const hugeTexGlb = buildBloatedTestGlb(2560, 2048);
      writeFileSync(join(projectRoot, 'huge.glb'), hugeTexGlb);
      const warnRes = await gltfTool.handler(
        { inputPath: 'huge.glb', targetProfile: 'vr_quest', inspectOnly: true },
        ctx,
      );
      expect(warnRes.ok).toBe(true);
      const warnData = warnRes.data as {
        budgetStatus: string;
        diagnostics: Array<{ code: string }>;
      };
      expect(warnData.budgetStatus).toBe('warn');
      expect(warnData.diagnostics.some((d) => d.code === 'BUDGET_TEXTURE_DIMENSION_EXCEEDED')).toBe(
        true,
      );

      // Invalid .gltf with inverted min > max bounds
      const brokenGltf = {
        asset: { version: '2.0' },
        meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
        accessors: [
          {
            bufferView: 99,
            componentType: 5126,
            count: 3,
            type: 'VEC3',
            min: [5, 5, 5],
            max: [-1, -1, -1],
          },
        ],
        bufferViews: [],
        buffers: [],
      };
      writeFileSync(join(projectRoot, 'broken.gltf'), JSON.stringify(brokenGltf), 'utf8');
      const failWrite = await gltfTool.handler(
        { inputPath: 'broken.gltf', outputGlbPath: 'broken_out.glb' },
        ctx,
      );
      expect(failWrite.ok).toBe(false);
      expect(existsSync(join(projectRoot, 'broken_out.glb'))).toBe(false);
    });
  });

  describe('3. cc0_asset_fetch', () => {
    it('searches Poly Haven + ambientCG + curated CC0 catalog and writes SHA-256 provenance to cc0-manifest.json', async () => {
      const { projectRoot, ctx } = createTempWorkspace();
      const fakeModelBytes = Buffer.from('glTF-mock-cc0-crate-payload-bytes', 'utf8');
      const expectedSha = createHash('sha256').update(fakeModelBytes).digest('hex');

      const mockFetch: typeof fetch = async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.startsWith('https://api.polyhaven.com/assets')) {
          return new Response(
            JSON.stringify({
              nordic_barrel_02: {
                name: 'Nordic Barrel 02',
                type: 2,
                categories: ['props', 'storage'],
                tags: ['barrel', 'wood', 'crate'],
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.startsWith('https://ambientcg.com/api/v2/full_json')) {
          return new Response(
            JSON.stringify({
              foundAssets: [
                {
                  assetId: 'Planks021',
                  dataType: 'Material',
                  displayName: 'Planks 021 Wood Crate Surface',
                  tags: ['wood', 'crate', 'planks'],
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (
          url ===
          'https://dl.polyhaven.org/file/ph-assets/Models/gltf/1k/nordic_barrel_02/nordic_barrel_02_1k.gltf'
        ) {
          return new Response(fakeModelBytes, { status: 200 });
        }
        return new Response('Not found', { status: 404 });
      };

      const cc0Tool = getTool(gameAudioAndDesignTools({ fetchImpl: mockFetch }), 'cc0_asset_fetch');

      const searchRes = await cc0Tool.handler(
        { action: 'search', query: 'wood crate', source: 'all', assetType: 'all', limit: 10 },
        ctx,
      );
      expect(searchRes.ok).toBe(true);
      const searchData = searchRes.data as {
        count: number;
        results: Array<{ id: string; source: string; license: string }>;
      };
      expect(searchData.count).toBeGreaterThanOrEqual(3);
      expect(searchData.results.map((r) => r.id)).toEqual(
        expect.arrayContaining(['nordic_barrel_02', 'Planks021', 'wooden_crate_01']),
      );
      for (const hit of searchData.results) {
        expect(hit.license).toBe('CC0-1.0');
      }

      // Download allowlisted Poly Haven asset and verify cc0-manifest.json
      const dlRes = await cc0Tool.handler(
        {
          action: 'download',
          assetId: 'nordic_barrel_02',
          url: 'https://dl.polyhaven.org/file/ph-assets/Models/gltf/1k/nordic_barrel_02/nordic_barrel_02_1k.gltf',
          destDir: 'third_party/cc0',
        },
        ctx,
      );
      expect(dlRes.ok).toBe(true);
      const manifestPath = join(projectRoot, 'third_party/cc0/cc0-manifest.json');
      expect(existsSync(manifestPath)).toBe(true);
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
        schemaVersion: number;
        entries: Array<{
          id: string;
          source: string;
          license: string;
          downloadedAt: string;
          sha256: string;
          files: string[];
        }>;
      };
      expect(manifest.schemaVersion).toBe(1);
      expect(manifest.entries).toHaveLength(1);
      expect(manifest.entries[0]).toMatchObject({
        id: 'nordic_barrel_02',
        source: 'polyhaven',
        license: 'CC0-1.0',
        sha256: expectedSha,
        files: ['third_party/cc0/nordic_barrel_02_1k.gltf'],
      });
      expect(Number.isNaN(Date.parse(manifest.entries[0]?.downloadedAt ?? ''))).toBe(false);

      // Reject non-allowlisted domain and non-HTTPS URLs
      const blockedHost = await cc0Tool.handler(
        {
          action: 'download',
          url: 'https://untrusted.example.org/model.glb',
          destDir: 'third_party/cc0',
        },
        ctx,
      );
      expect(blockedHost.ok).toBe(false);

      const blockedHttp = await cc0Tool.handler(
        {
          action: 'download',
          url: 'http://dl.polyhaven.org/file/model.glb',
          destDir: 'third_party/cc0',
        },
        ctx,
      );
      expect(blockedHttp.ok).toBe(false);

      // Offline fallback when network fails
      const offlineTool = getTool(
        gameAudioAndDesignTools({
          fetchImpl: async () => {
            throw new Error('ENETUNREACH');
          },
        }),
        'cc0_asset_fetch',
      );
      const offlineSearch = await offlineTool.handler(
        { action: 'search', query: 'hdri', assetType: 'hdri' },
        ctx,
      );
      expect(offlineSearch.ok).toBe(true);
      const offlineData = offlineSearch.data as {
        offlineFallbackUsed: boolean;
        count: number;
      };
      expect(offlineData.offlineFallbackUsed).toBe(true);
      expect(offlineData.count).toBeGreaterThanOrEqual(3);
    });
  });

  describe('4. game_balance_sim', () => {
    it('runs deterministic Mulberry32 Monte Carlo combat_ttk and economy_curve simulations', async () => {
      const { ctx } = createTempWorkspace();
      const simTool = getTool(gameAudioAndDesignTools(), 'game_balance_sim');

      const combatInput = {
        mode: 'combat_ttk' as const,
        seed: 4242,
        iterations: 1000,
        combatants: [
          {
            id: 'overtuned_boss',
            hp: 1600,
            attack: 120,
            defense: 60,
            attackSpeed: 1.4,
            critChance: 0.35,
            critMultiplier: 2.2,
            armorFormula: 'league_percent' as const,
          },
          {
            id: 'balanced_knight',
            hp: 1000,
            attack: 75,
            defense: 50,
            attackSpeed: 1.0,
            critChance: 0.15,
            armorFormula: 'league_percent' as const,
          },
          {
            id: 'undertuned_scout',
            hp: 520,
            attack: 42,
            defense: 12,
            attackSpeed: 1.2,
            critChance: 0.2,
            dodgeChance: 0.1,
            armorFormula: 'flat' as const,
          },
        ],
      };

      const combatRun1 = await simTool.handler(combatInput, ctx);
      const combatRun2 = await simTool.handler(combatInput, ctx);
      expect(combatRun1.ok).toBe(true);
      expect(combatRun1).toEqual(combatRun2); // 100% deterministic

      const cData = combatRun1.data as {
        winRateMatrix: Record<string, Record<string, number>>;
        medianTtkSeconds: Record<string, Record<string, number>>;
        p90TtkSeconds: Record<string, Record<string, number>>;
        effectiveDps: Record<string, Record<string, number>>;
        balanceWarnings: Array<{ combatantId: string; kind: string }>;
      };
      expect(cData.winRateMatrix.overtuned_boss?.undertuned_scout).toBeGreaterThan(0.9);
      expect(cData.p90TtkSeconds.overtuned_boss?.balanced_knight).toBeGreaterThanOrEqual(
        cData.medianTtkSeconds.overtuned_boss?.balanced_knight ?? 0,
      );
      expect(cData.effectiveDps.overtuned_boss?.balanced_knight).toBeGreaterThan(0);
      expect(cData.balanceWarnings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ combatantId: 'overtuned_boss', kind: 'dominant' }),
          expect.objectContaining({ combatantId: 'undertuned_scout', kind: 'underpowered' }),
        ]),
      );

      // Economy progression curve + pity cap + wall + inflation check
      const econInput = {
        mode: 'economy_curve' as const,
        seed: 9001,
        days: 20,
        iterations: 500,
        resources: [
          { id: 'gold', initialAmount: 100, softCap: 1000 },
          { id: 'mythic_shard', initialAmount: 0 },
        ],
        sources: [
          { id: 'daily_bounty', resourceId: 'gold', min: 250, max: 350, dropChance: 1.0 },
          { id: 'rare_raid_drop', resourceId: 'mythic_shard', min: 1, max: 2, dropChance: 0.35 },
        ],
        sinks: [
          { id: 'potion_upkeep', resourceId: 'gold', cost: 40, successChance: 1.0 },
          {
            id: 'artifact_ascend',
            resourceId: 'mythic_shard',
            cost: 10,
            successChance: 0.1,
            pityCap: 5,
          },
        ],
      };

      const econRun1 = await simTool.handler(econInput, ctx);
      const econRun2 = await simTool.handler(econInput, ctx);
      expect(econRun1.ok).toBe(true);
      expect(econRun1).toEqual(econRun2);

      const eData = econRun1.data as {
        curves: Record<string, Array<{ day: number; p10: number; p50: number; p90: number }>>;
        progressionWallDays: Array<{ sinkId: string; day: number }>;
        inflationWarnings: Array<{ resourceId: string }>;
      };
      const goldCurve = eData.curves.gold ?? [];
      expect(goldCurve).toHaveLength(20);
      for (const pt of goldCurve) {
        expect(pt.p10).toBeLessThanOrEqual(pt.p50);
        expect(pt.p50).toBeLessThanOrEqual(pt.p90);
      }
      expect(
        eData.progressionWallDays.some((w) => w.sinkId === 'artifact_ascend' && w.day === 1),
      ).toBe(true);
      expect(eData.inflationWarnings.some((w) => w.resourceId === 'gold')).toBe(true);
    });
  });

  describe('5. narrative_audit', () => {
    it('audits Ink (.ink) and Yarn (.yarn) dialogue graphs for orphans, dead-ends, one-shot hubs, missing tags, and exports CSV', async () => {
      const { projectRoot, ctx } = createTempWorkspace();
      const narrativeTool = getTool(gameAudioAndDesignTools(), 'narrative_audit');

      const inkSource = [
        '=== tavern_hub ===',
        'Innkeeper: Welcome back, traveler, take a seat! #id:tavern_welcome',
        '* [Ask about the dragon] -> dragon_rumor #id:choice_dragon',
        '* [Finish your ale] -> exit_tavern #id:choice_leave',
        '',
        '=== dragon_rumor ===',
        'Innkeeper: Sighted over Mount Cinder at dusk.',
        '-> tavern_hub',
        '',
        '=== exit_tavern ===',
        'Narrator: You step out into the rain. #id:tavern_exit',
        '-> END',
        '',
        '=== broken_dead_end ===',
        'Guard: Wait right here... forever. #id:guard_wait',
        '',
        '=== orphan_secret_knot ===',
        'Ghost: Nobody ever links to this knot. #id:ghost_01',
        '-> DONE',
      ].join('\n');

      mkdirSync(join(projectRoot, 'dialogue'), { recursive: true });
      writeFileSync(join(projectRoot, 'dialogue/tavern.ink'), inkSource, 'utf8');

      const inkRes = await narrativeTool.handler(
        {
          inputPath: 'dialogue/tavern.ink',
          exportCsvPath: 'dialogue/tavern_loc.csv',
        },
        ctx,
      );
      expect(inkRes.ok).toBe(true);
      const inkData = inkRes.data as {
        entryNode: string;
        totalNodes: number;
        unreachableNodes: string[];
        deadEndNodes: string[];
        oneShotHubWarnings: Array<{ node: string; oneShotChoiceCount: number }>;
        missingLocalizationTagLines: Array<{ node: string; text: string }>;
        exportCsvPath: string;
      };
      expect(inkData.entryNode).toBe('tavern_hub');
      expect(inkData.totalNodes).toBe(5);
      expect(inkData.unreachableNodes).toEqual(
        expect.arrayContaining(['broken_dead_end', 'orphan_secret_knot']),
      );
      expect(inkData.deadEndNodes).toEqual(['broken_dead_end']);
      expect(inkData.oneShotHubWarnings).toEqual([
        expect.objectContaining({ node: 'tavern_hub', oneShotChoiceCount: 2 }),
      ]);
      expect(inkData.missingLocalizationTagLines).toEqual([
        expect.objectContaining({
          node: 'dragon_rumor',
          text: 'Sighted over Mount Cinder at dusk.',
        }),
      ]);

      const csvText = readFileSync(join(projectRoot, 'dialogue/tavern_loc.csv'), 'utf8');
      const csvLines = csvText.trim().split('\n');
      expect(csvLines[0]).toBe('line_id,node,speaker,source_text');
      // Comma in "Welcome back, traveler, take a seat!" must be properly RFC-4180 quoted
      expect(csvText).toContain(
        'tavern_welcome,tavern_hub,Innkeeper,"Welcome back, traveler, take a seat!"',
      );

      // Yarn Spinner (.yarn) audit check
      const yarnSource = [
        'title: Start',
        '---',
        'Merchant: Need potions or blades? #line:yarn_001',
        '-> Buy potion #line:yarn_002',
        '<<jump PotionBought>>',
        '===',
        'title: PotionBought',
        '---',
        'Merchant: Pleasure doing business!',
        '<<stop>>',
        '===',
        'title: ForgottenTrap',
        '---',
        'Bandit: No stop and no jump here. #line:yarn_004',
        '===',
      ].join('\n');

      writeFileSync(join(projectRoot, 'dialogue/merchant.yarn'), yarnSource, 'utf8');
      const yarnRes = await narrativeTool.handler(
        {
          inputPath: 'dialogue/merchant.yarn',
          exportCsvPath: 'dialogue/merchant_loc.csv',
        },
        ctx,
      );
      expect(yarnRes.ok).toBe(true);
      const yarnData = yarnRes.data as {
        format: string;
        entryNode: string;
        totalNodes: number;
        unreachableNodes: string[];
        deadEndNodes: string[];
        missingLocalizationTagLines: Array<{ node: string }>;
      };
      expect(yarnData.format).toBe('yarn');
      expect(yarnData.entryNode).toBe('Start');
      expect(yarnData.totalNodes).toBe(3);
      expect(yarnData.unreachableNodes).toEqual(['ForgottenTrap']);
      expect(yarnData.deadEndNodes).toEqual(['ForgottenTrap']);
      expect(yarnData.missingLocalizationTagLines).toEqual([
        expect.objectContaining({ node: 'PotionBought' }),
      ]);
      expect(existsSync(join(projectRoot, 'dialogue/merchant_loc.csv'))).toBe(true);
    });
  });
});
