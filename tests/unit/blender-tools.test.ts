import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BLENDER_DRIVER_PY,
  BLENDER_JSON_END,
  BLENDER_JSON_START,
  BlenderRunner,
  MAX_BLENDER_TIMEOUT_MS,
  type BlenderExecFileFn,
} from '../../src/adapters/blender/blender-runner.js';
import { ArtifactStore } from '../../src/artifacts/artifact-store.js';
import type { FolderForgeConfig, ToolContext, ToolDefinition } from '../../src/core/types.js';
import { PathPolicy } from '../../src/policy/path-policy.js';
import { blenderTools, FROZEN_BLENDER_TOOLS } from '../../src/tools/blender-tools.js';

const tempRoots: string[] = [];

function createTempWorkspace(): {
  projectRoot: string;
  artifacts: ArtifactStore;
  ctx: ToolContext;
} {
  const projectRoot = mkdtempSync(join(tmpdir(), 'ff-blender-test-'));
  tempRoots.push(projectRoot);
  const pathPolicy = new PathPolicy([projectRoot], ['**/.env', '**/.git/**']);
  const artifacts = new ArtifactStore(projectRoot);
  const ctx: ToolContext = {
    config: {} as FolderForgeConfig,
    projectRoot,
    container: {
      policy: { path: pathPolicy },
      artifacts,
    },
  };
  return { projectRoot, artifacts, ctx };
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]!;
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
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function makeSolidPng(width: number, height: number, rgba: [number, number, number, number]): Buffer {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0; // non-interlaced

  const rowBytes = 1 + width * 4;
  const raw = Buffer.alloc(height * rowBytes);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * rowBytes;
    raw[rowStart] = 0; // filter None
    for (let x = 0; x < width; x += 1) {
      const px = rowStart + 1 + x * 4;
      raw[px] = rgba[0];
      raw[px + 1] = rgba[1];
      raw[px + 2] = rgba[2];
      raw[px + 3] = rgba[3];
    }
  }
  const idat = deflateSync(raw);
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function wrapSentinel(payload: Record<string, unknown>): string {
  return [
    'Blender 4.2.0 (hash a1b2c3d4)',
    BLENDER_JSON_START,
    JSON.stringify(payload),
    BLENDER_JSON_END,
    'Blender quit',
  ].join('\n');
}

interface MockSceneState {
  objects: Array<{
    name: string;
    type: string;
    location: [number, number, number];
    rotationEuler: [number, number, number];
    scale: [number, number, number];
    materials: string[];
    uvLayers: string[];
  }>;
  materials: Array<{
    name: string;
    baseColor: [number, number, number, number];
    metallic: number;
    roughness: number;
  }>;
  cameras: Array<{
    name: string;
    location: [number, number, number];
    rotationEuler: [number, number, number];
    focalLengthMm: number;
    isActive: boolean;
  }>;
  lights: Array<{
    name: string;
    lightType: string;
    location: [number, number, number];
    energy: number;
    color: [number, number, number];
  }>;
}

function makeStatefulMockBlenderExec(recordedCalls: Array<{ bin: string; args: readonly string[]; timeout: number }>): BlenderExecFileFn {
  return async (bin, args, options) => {
    recordedCalls.push({ bin, args, timeout: options.timeout });
    const dashIndex = args.indexOf('--');
    expect(dashIndex).toBeGreaterThan(0);
    expect(args[0]).toBe('--background');
    expect(args[1]).toBe('--factory-startup');
    expect(args).toContain('--python-expr');
    expect(args).toContain(BLENDER_DRIVER_PY);

    const payloadPath = args[dashIndex + 1]!;
    const payload = JSON.parse(readFileSync(payloadPath, 'utf8')) as Record<string, unknown>;
    const action = String(payload.action);

    const readState = (blendPath: string): MockSceneState => {
      if (!existsSync(blendPath)) {
        return { objects: [], materials: [], cameras: [], lights: [] };
      }
      return JSON.parse(readFileSync(blendPath, 'utf8')) as MockSceneState;
    };

    const summarize = (state: MockSceneState): Record<string, unknown> => ({
      ok: true,
      scenes: ['Scene'],
      objects: state.objects.map((o) => ({
        ...o,
        dimensions: [2, 2, 2],
        vertexCount: o.type === 'MESH' ? 8 : 0,
        faceCount: o.type === 'MESH' ? 6 : 0,
      })),
      materials: state.materials,
      cameras: state.cameras,
      lights: state.lights,
      frameStart: 1,
      frameEnd: 250,
    });

    if (action === 'inspect_scene') {
      const state = readState(String(payload.blendPath));
      return { stdout: wrapSentinel(summarize(state)), stderr: '' };
    }

    if (action === 'edit_scene') {
      const state: MockSceneState = payload.freshScene
        ? { objects: [], materials: [], cameras: [], lights: [] }
        : readState(String(payload.blendPath));
      const ops = payload.operations as Array<Record<string, unknown>>;
      for (const op of ops) {
        const kind = String(op.op);
        if (kind === 'add_primitive') {
          state.objects.push({
            name: String(op.name),
            type: 'MESH',
            location: (op.location as [number, number, number] | undefined) ?? [0, 0, 0],
            rotationEuler: (op.rotationEuler as [number, number, number] | undefined) ?? [0, 0, 0],
            scale: (op.scale as [number, number, number] | undefined) ?? [1, 1, 1],
            materials: [],
            uvLayers: [],
          });
        } else if (kind === 'transform_object') {
          const target = state.objects.find((o) => o.name === op.name);
          if (!target) throw new Error(`Missing object ${String(op.name)}`);
          if (op.location) target.location = op.location as [number, number, number];
          if (op.rotationEuler) target.rotationEuler = op.rotationEuler as [number, number, number];
          if (op.scale) target.scale = op.scale as [number, number, number];
        } else if (kind === 'delete_object') {
          state.objects = state.objects.filter((o) => o.name !== op.name);
        } else if (kind === 'upsert_material') {
          const matEntry = {
            name: String(op.materialName),
            baseColor: op.baseColor as [number, number, number, number],
            metallic: typeof op.metallic === 'number' ? op.metallic : 0,
            roughness: typeof op.roughness === 'number' ? op.roughness : 0.5,
          };
          const idx = state.materials.findIndex((m) => m.name === matEntry.name);
          if (idx >= 0) state.materials[idx] = matEntry;
          else state.materials.push(matEntry);
          if (typeof op.assignToObject === 'string') {
            const obj = state.objects.find((o) => o.name === op.assignToObject);
            if (obj && !obj.materials.includes(matEntry.name)) obj.materials.push(matEntry.name);
          }
        } else if (kind === 'uv_unwrap') {
          const obj = state.objects.find((o) => o.name === op.objectName);
          if (obj && !obj.uvLayers.includes('UVMap')) obj.uvLayers.push('UVMap');
        } else if (kind === 'configure_camera') {
          state.cameras.push({
            name: String(op.name),
            location: op.location as [number, number, number],
            rotationEuler: op.rotationEuler as [number, number, number],
            focalLengthMm: typeof op.focalLengthMm === 'number' ? op.focalLengthMm : 50,
            isActive: op.setActive !== false,
          });
        } else if (kind === 'configure_light') {
          state.lights.push({
            name: String(op.name),
            lightType: String(op.lightType),
            location: op.location as [number, number, number],
            energy: Number(op.energy),
            color: (op.color as [number, number, number] | undefined) ?? [1, 1, 1],
          });
        }
      }
      const saveBlendPath = String(payload.saveBlendPath);
      mkdirSync(dirname(saveBlendPath), { recursive: true });
      writeFileSync(saveBlendPath, JSON.stringify(state), 'utf8');
      return { stdout: wrapSentinel(summarize(state)), stderr: '' };
    }

    if (action === 'render_preview') {
      const w = Number(payload.width);
      const h = Number(payload.height);
      const outPng = String(payload.outputPngPath);
      mkdirSync(dirname(outPng), { recursive: true });
      writeFileSync(outPng, makeSolidPng(w, h, [40, 140, 240, 255]));
      return {
        stdout: wrapSentinel({
          ok: true,
          width: w,
          height: h,
          engineUsed: String(payload.engine ?? 'BLENDER_EEVEE_NEXT'),
        }),
        stderr: '',
      };
    }

    if (action === 'export_asset') {
      const outPath = String(payload.outputPath);
      mkdirSync(dirname(outPath), { recursive: true });
      // Minimal glTF binary header ("glTF" + version 2 + length 12)
      const glbHeader = Buffer.from([0x67, 0x6c, 0x54, 0x46, 0x02, 0x00, 0x00, 0x00, 0x0c, 0x00, 0x00, 0x00]);
      writeFileSync(outPath, glbHeader);
      return {
        stdout: wrapSentinel({
          ok: true,
          format: payload.format,
          outputPath: outPath,
        }),
        stderr: '',
      };
    }

    throw new Error(`Unexpected action in mock: ${action}`);
  };
}

function getTool(tools: ToolDefinition[], name: string): ToolDefinition {
  const found = tools.find((t) => t.name === name);
  if (!found) throw new Error(`Tool not registered: ${name}`);
  return found;
}

describe('Wave 4A — BlenderRunner & blenderTools (UA-011, UA-012, G6)', () => {
  it('registers all 4 creative Blender tools matching FROZEN_BLENDER_TOOLS', () => {
    const tools = blenderTools();
    expect(tools.map((t) => ({ name: t.name, mutates: t.mutates, risk: t.risk }))).toEqual(
      FROZEN_BLENDER_TOOLS,
    );
    for (const tool of tools) {
      expect(tool.group).toBe('creative');
      expect(tool.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
    }
  });

  it('creates, reopens, edits, inspects, renders PNG preview with inline image + ArtifactStore, and exports .glb', async () => {
    const { projectRoot, artifacts, ctx } = createTempWorkspace();
    const calls: Array<{ bin: string; args: readonly string[]; timeout: number }> = [];
    const tools = blenderTools({
      blenderBin: '/opt/blender/blender',
      execFile: makeStatefulMockBlenderExec(calls),
    });

    const editRes = await getTool(tools, 'blender_scene_edit').handler(
      {
        blendPath: 'assets/hero.blend',
        createIfMissing: true,
        operations: [
          { op: 'add_primitive', primitive: 'cube', name: 'Pedestal', location: [0, 0, 0.5], size: 1 },
          { op: 'add_primitive', primitive: 'monkey', name: 'TempHelper', location: [2, 0, 0] },
          { op: 'transform_object', name: 'Pedestal', scale: [2, 2, 0.5] },
          {
            op: 'upsert_material',
            materialName: 'GoldPBR',
            baseColor: [0.95, 0.78, 0.22, 1],
            metallic: 0.9,
            roughness: 0.2,
            assignToObject: 'Pedestal',
          },
          { op: 'uv_unwrap', objectName: 'Pedestal', method: 'smart_project' },
          {
            op: 'configure_camera',
            name: 'MainCam',
            location: [4, -4, 3],
            rotationEuler: [1.1, 0, 0.78],
            focalLengthMm: 35,
            setActive: true,
          },
          {
            op: 'configure_light',
            name: 'KeySun',
            lightType: 'SUN',
            location: [5, -2, 8],
            energy: 3.5,
            color: [1, 0.98, 0.92],
          },
        ],
      },
      ctx,
    );
    expect(editRes.ok).toBe(true);
    expect(editRes.data).toMatchObject({
      blendPath: 'assets/hero.blend',
      created: true,
      appliedOperations: 7,
    });
    expect(existsSync(join(projectRoot, 'assets/hero.blend'))).toBe(true);
    // First call creates a fresh .blend, so blendPath is NOT passed before --python-expr.
    expect(calls[0]?.bin).toBe('/opt/blender/blender');
    expect(calls[0]?.args.slice(0, 3)).toEqual(['--background', '--factory-startup', '--python-expr']);

    // Reopen existing .blend and remove TempHelper
    const secondEdit = await getTool(tools, 'blender_scene_edit').handler(
      {
        blendPath: 'assets/hero.blend',
        operations: [{ op: 'delete_object', name: 'TempHelper' }],
      },
      ctx,
    );
    expect(secondEdit.ok).toBe(true);
    expect(secondEdit.data).toMatchObject({ created: false, appliedOperations: 1 });
    // Second call opens existing .blend, so blendPath IS passed right after --factory-startup.
    expect(calls[1]?.args[2]).toBe(join(projectRoot, 'assets/hero.blend'));

    // Inspect scene
    const inspectRes = await getTool(tools, 'blender_scene_inspect').handler(
      { blendPath: 'assets/hero.blend' },
      ctx,
    );
    expect(inspectRes.ok).toBe(true);
    expect(inspectRes.data).toMatchObject({
      blendPath: 'assets/hero.blend',
      scenes: ['Scene'],
      objects: [
        expect.objectContaining({
          name: 'Pedestal',
          type: 'MESH',
          scale: [2, 2, 0.5],
          materials: ['GoldPBR'],
          uvLayers: ['UVMap'],
        }),
      ],
      materials: [
        expect.objectContaining({
          name: 'GoldPBR',
          metallic: 0.9,
          roughness: 0.2,
        }),
      ],
      cameras: [expect.objectContaining({ name: 'MainCam', focalLengthMm: 35, isActive: true })],
      lights: [expect.objectContaining({ name: 'KeySun', lightType: 'SUN', energy: 3.5 })],
    });

    // Render preview -> ArtifactStore + inline base64 image block
    const renderRes = await getTool(tools, 'blender_render_preview').handler(
      {
        blendPath: 'assets/hero.blend',
        outputPngPath: 'renders/preview.png',
        engine: 'CYCLES',
        width: 64,
        height: 48,
        samples: 16,
      },
      ctx,
    );
    expect(renderRes.ok).toBe(true);
    const renderData = renderRes.data as {
      outputPngPath: string;
      width: number;
      height: number;
      engineUsed: string;
      artifact: { id: string; width: number; height: number; mimeType: string };
    };
    expect(renderData.outputPngPath).toBe('renders/preview.png');
    expect(renderData.width).toBe(64);
    expect(renderData.height).toBe(48);
    expect(renderData.engineUsed).toBe('CYCLES');
    expect(renderData.artifact.id).toMatch(/^art_[a-f0-9]{64}$/);
    expect(renderData.artifact.width).toBe(64);
    expect(renderData.artifact.height).toBe(48);
    expect(artifacts.read(renderData.artifact.id).data.byteLength).toBeGreaterThan(33);

    expect(renderRes.content).toHaveLength(1);
    const imgBlock = renderRes.content?.[0];
    expect(imgBlock).toMatchObject({ kind: 'image', mimeType: 'image/png' });
    if (imgBlock?.kind === 'image') {
      const diskPng = readFileSync(join(projectRoot, 'renders/preview.png'));
      expect(Buffer.from(imgBlock.data, 'base64').equals(diskPng)).toBe(true);
    }

    // Export .glb asset
    const exportRes = await getTool(tools, 'blender_export_asset').handler(
      {
        blendPath: 'assets/hero.blend',
        outputPath: 'dist/hero.glb',
        format: 'glb',
        selectedObjectsOnly: ['Pedestal'],
      },
      ctx,
    );
    expect(exportRes.ok).toBe(true);
    const glbDisk = readFileSync(join(projectRoot, 'dist/hero.glb'));
    expect(exportRes.data).toEqual({
      blendPath: 'assets/hero.blend',
      outputPath: 'dist/hero.glb',
      format: 'glb',
      bytes: glbDisk.byteLength,
      sha256: createHash('sha256').update(glbDisk).digest('hex'),
    });
  });

  it('rejects workspace path traversal across all Blender tools', async () => {
    const { ctx } = createTempWorkspace();
    const tools = blenderTools({
      execFile: async () => {
        throw new Error('Should never invoke Blender on escaped paths');
      },
    });

    const escapeInspect = await getTool(tools, 'blender_scene_inspect').handler(
      { blendPath: '../outside.blend' },
      ctx,
    );
    expect(escapeInspect.ok).toBe(false);
    expect(escapeInspect.error).toMatch(/outside allowed directories/i);

    const escapeEdit = await getTool(tools, 'blender_scene_edit').handler(
      {
        blendPath: '../../escape.blend',
        createIfMissing: true,
        operations: [{ op: 'add_primitive', primitive: 'cube', name: 'Box' }],
      },
      ctx,
    );
    expect(escapeEdit.ok).toBe(false);
    expect(escapeEdit.error).toMatch(/outside allowed directories/i);

    const escapeRender = await getTool(tools, 'blender_render_preview').handler(
      {
        blendPath: 'scene.blend',
        outputPngPath: '../escape.png',
      },
      ctx,
    );
    expect(escapeRender.ok).toBe(false);
    expect(escapeRender.error).toMatch(/outside allowed directories/i);

    const escapeExport = await getTool(tools, 'blender_export_asset').handler(
      {
        blendPath: 'scene.blend',
        outputPath: '../escape.glb',
        format: 'glb',
      },
      ctx,
    );
    expect(escapeExport.ok).toBe(false);
    expect(escapeExport.error).toMatch(/outside allowed directories/i);
  });

  it('returns actionable BLENDER_UNAVAILABLE error on ENOENT, honors AbortSignal, and clamps timeout', async () => {
    const { projectRoot } = createTempWorkspace();
    const blendFile = join(projectRoot, 'sample.blend');
    writeFileSync(blendFile, '{}', 'utf8');

    const missingRunner = new BlenderRunner({
      env: { BLENDER_BIN: 'missing-blender-4x' },
      execFile: async () => {
        const enoent = Object.assign(new Error('spawn missing-blender-4x ENOENT'), {
          code: 'ENOENT',
        });
        throw enoent;
      },
    });
    await expect(missingRunner.inspectScene({ blendPath: blendFile })).rejects.toThrow(
      /BLENDER_UNAVAILABLE: Blender 3\.6\+\/4\.x binary not found on PATH or BLENDER_BIN/,
    );

    const abortController = new AbortController();
    abortController.abort();
    await expect(
      missingRunner.inspectScene({ blendPath: blendFile }, { signal: abortController.signal }),
    ).rejects.toThrow(/BLENDER_ABORTED/);

    let observedTimeout = 0;
    const clampedRunner = new BlenderRunner({
      execFile: async (_bin, _args, opts) => {
        observedTimeout = opts.timeout;
        return {
          stdout: wrapSentinel({
            ok: true,
            scenes: ['Scene'],
            objects: [],
            materials: [],
            cameras: [],
            lights: [],
            frameStart: 1,
            frameEnd: 250,
          }),
          stderr: '',
        };
      },
    });
    await clampedRunner.inspectScene({ blendPath: blendFile }, { timeoutMs: 999_999 });
    expect(observedTimeout).toBe(MAX_BLENDER_TIMEOUT_MS);
  });
});
