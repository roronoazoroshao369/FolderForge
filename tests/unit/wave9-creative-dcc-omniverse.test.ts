import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import type { ToolContext, ToolPrincipal } from '../../src/core/types.js';
import {
  detectCreativeHostCapabilities,
  detectHostCapabilities,
} from '../../src/doctor/capability-manifest.js';
import {
  CREATIVE_GAME_OMNIVERSE_CATEGORIES,
  CREATIVE_GAME_OMNIVERSE_PRESETS,
} from '../../src/plugins/creative-game-omniverse-presets.js';
import {
  buildAdapterDefForPreset,
  CREATIVE_MCP_CATALOG,
  CREATIVE_MCP_CATEGORIES,
  listCreativeMcpPresetsByCategory,
  mcpHubStatePath,
  publicMcpHubSnapshot,
  UNIVERSAL_MCP_CATALOG,
  UNIVERSAL_MCP_CATEGORIES,
  upsertMountedMcpPreset,
} from '../../src/plugins/creative-mcp-catalog.js';
import { loadConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import {
  curateGeminiSurfaceTools,
  GEMINI_MAX_ADVERTISED_TOOLS,
} from '../../src/server/mcp-server.js';
import { decodeRgbaPng } from '../../src/tools/creative-game-2d-tools.js';
import { buildRegistry } from '../../src/tools/index.js';
import { defineTool } from '../../src/tools/registry.js';
import { FROZEN_TOOLS } from '../../src/tools/schema-lock.js';
import { wave9CreativeDccTools } from '../../src/tools/wave9-creative-dcc-tools.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeToolContext(projectRoot: string): { ctx: ToolContext; container: Container } {
  const config = loadConfig({ projectRoot });
  config.policy.defaultMode = 'dev';
  const container = new Container(config);
  const principal: ToolPrincipal = {
    kind: 'owner',
    id: 'test-owner',
    scopes: ['mcp:tools'],
  };
  const ctx: ToolContext = {
    projectRoot,
    config,
    container,
    principal,
  };
  return { ctx, container };
}

/**
 * PackBits RLE encoder for synthesizing real Photoshop Compression=1 channel data in tests.
 */
function encodePackBitsRow(row: Uint8Array): Buffer {
  const out: number[] = [];
  let i = 0;
  while (i < row.length) {
    // Check run of identical bytes
    let runLen = 1;
    while (i + runLen < row.length && runLen < 128 && row[i + runLen] === row[i]) {
      runLen += 1;
    }
    if (runLen >= 3) {
      out.push((257 - runLen) & 0xff, row[i] ?? 0);
      i += runLen;
      continue;
    }
    // Literal chunk
    const litStart = i;
    let litLen = 0;
    while (i < row.length && litLen < 128) {
      let aheadRun = 1;
      while (i + aheadRun < row.length && aheadRun < 4 && row[i + aheadRun] === row[i]) {
        aheadRun += 1;
      }
      if (aheadRun >= 3 && litLen > 0) break;
      i += 1;
      litLen += 1;
    }
    out.push(litLen - 1);
    for (let k = 0; k < litLen; k++) {
      out.push(row[litStart + k] ?? 0);
    }
  }
  return Buffer.from(out);
}

/**
 * Synthesizes a valid binary Adobe Photoshop `.psd` (`8BPS` v1, 8-bit RGB) with:
 * - Layer 0: Visible full-canvas Raw background (`top=0, left=0, 16x16`, RGBA = [20, 40, 80, 255])
 * - Layer 1: Visible UTF-16BE `luni` Vietnamese UI button layer `"Nút Bắt Đầu Game"`
 *   (`top=4, left=4, bottom=12, right=12`, PackBits RLE Compression=1, `scrn` Screen mode, RGBA = [240, 120, 40, 255])
 * - Layer 2: Hidden guide layer (`flags = 0x02`)
 */
function buildSyntheticPsdBuffer(): Buffer {
  const width = 16;
  const height = 16;

  // 1. File Header (26 bytes)
  const header = Buffer.alloc(26);
  header.write('8BPS', 0, 4, 'ascii');
  header.writeUInt16BE(1, 4); // Version 1 (PSD)
  header.writeUInt16BE(4, 12); // 4 channels
  header.writeUInt32BE(height, 14);
  header.writeUInt32BE(width, 18);
  header.writeUInt16BE(8, 22); // 8-bit
  header.writeUInt16BE(3, 24); // RGB = 3

  // 2. Color Mode Data (4 bytes = 0) & 3. Image Resources (4 bytes = 0)
  const emptySection = Buffer.alloc(4);

  function buildRawChannel(w: number, h: number, fillByte: number): Buffer {
    const plane = Buffer.alloc(2 + w * h);
    plane.writeUInt16BE(0, 0); // Compression 0 = Raw
    plane.fill(fillByte, 2);
    return plane;
  }

  function buildRleChannel(w: number, h: number, fillByte: number): Buffer {
    const row = new Uint8Array(w);
    row.fill(fillByte);
    const compressedRows: Buffer[] = [];
    const counts = Buffer.alloc(h * 2);
    for (let y = 0; y < h; y++) {
      const packed = encodePackBitsRow(row);
      counts.writeUInt16BE(packed.length, y * 2);
      compressedRows.push(packed);
    }
    const compHeader = Buffer.alloc(2);
    compHeader.writeUInt16BE(1, 0); // Compression 1 = PackBits RLE
    return Buffer.concat([compHeader, counts, ...compressedRows]);
  }

  function buildLuniAdditionalBlock(unicodeName: string): Buffer {
    const utf16Le = Buffer.from(unicodeName, 'utf16le');
    const utf16Be = Buffer.alloc(utf16Le.length);
    for (let i = 0; i + 1 < utf16Le.length; i += 2) {
      utf16Be[i] = utf16Le[i + 1] ?? 0;
      utf16Be[i + 1] = utf16Le[i] ?? 0;
    }
    const charCount = utf16Be.length / 2;
    const payloadLen = 4 + utf16Be.length;
    const paddedPayloadLen = payloadLen % 2 === 1 ? payloadLen + 1 : payloadLen;
    const block = Buffer.alloc(12 + paddedPayloadLen);
    block.write('8BIM', 0, 4, 'ascii');
    block.write('luni', 4, 4, 'ascii');
    block.writeUInt32BE(payloadLen, 8);
    block.writeUInt32BE(charCount, 12);
    utf16Be.copy(block, 16);
    return block;
  }

  function buildLayerRecord(opts: {
    top: number;
    left: number;
    bottom: number;
    right: number;
    channels: ReadonlyArray<{ id: number; data: Buffer }>;
    blendKey: string;
    opacity: number;
    visible: boolean;
    asciiName: string;
    unicodeName?: string;
  }): { record: Buffer; channelBlob: Buffer } {
    const pascalBytes = Buffer.from(opts.asciiName.slice(0, 31), 'latin1');
    const pascalTotal = Math.ceil((1 + pascalBytes.length) / 4) * 4;
    const pascalBuf = Buffer.alloc(pascalTotal);
    pascalBuf[0] = pascalBytes.length;
    pascalBytes.copy(pascalBuf, 1);

    const addBlock = opts.unicodeName ? buildLuniAdditionalBlock(opts.unicodeName) : Buffer.alloc(0);
    const maskAndRanges = Buffer.alloc(8); // mask len=0 (4B) + blending ranges len=0 (4B)
    const extraData = Buffer.concat([maskAndRanges, pascalBuf, addBlock]);

    const recHead = Buffer.alloc(18 + opts.channels.length * 6 + 16);
    recHead.writeInt32BE(opts.top, 0);
    recHead.writeInt32BE(opts.left, 4);
    recHead.writeInt32BE(opts.bottom, 8);
    recHead.writeInt32BE(opts.right, 12);
    recHead.writeUInt16BE(opts.channels.length, 16);

    let pos = 18;
    for (const ch of opts.channels) {
      recHead.writeInt16BE(ch.id, pos);
      recHead.writeUInt32BE(ch.data.length, pos + 2);
      pos += 6;
    }

    recHead.write('8BIM', pos, 4, 'ascii');
    recHead.write(opts.blendKey, pos + 4, 4, 'ascii');
    recHead[pos + 8] = opts.opacity;
    recHead[pos + 9] = 0; // clipping
    recHead[pos + 10] = opts.visible ? 0x00 : 0x02;
    recHead[pos + 11] = 0;
    recHead.writeUInt32BE(extraData.length, pos + 12);

    return {
      record: Buffer.concat([recHead, extraData]),
      channelBlob: Buffer.concat(opts.channels.map((c) => c.data)),
    };
  }

  const layer0 = buildLayerRecord({
    top: 0,
    left: 0,
    bottom: 16,
    right: 16,
    channels: [
      { id: -1, data: buildRawChannel(16, 16, 255) },
      { id: 0, data: buildRawChannel(16, 16, 20) },
      { id: 1, data: buildRawChannel(16, 16, 40) },
      { id: 2, data: buildRawChannel(16, 16, 80) },
    ],
    blendKey: 'norm',
    opacity: 255,
    visible: true,
    asciiName: 'Background',
  });

  const layer1 = buildLayerRecord({
    top: 4,
    left: 4,
    bottom: 12,
    right: 12,
    channels: [
      { id: -1, data: buildRleChannel(8, 8, 255) },
      { id: 0, data: buildRleChannel(8, 8, 240) },
      { id: 1, data: buildRleChannel(8, 8, 120) },
      { id: 2, data: buildRleChannel(8, 8, 40) },
    ],
    blendKey: 'scrn',
    opacity: 230,
    visible: true,
    asciiName: 'StartBtn',
    unicodeName: 'Nút Bắt Đầu Game',
  });

  const layer2 = buildLayerRecord({
    top: 0,
    left: 0,
    bottom: 4,
    right: 4,
    channels: [
      { id: -1, data: buildRawChannel(4, 4, 128) },
      { id: 0, data: buildRawChannel(4, 4, 255) },
      { id: 1, data: buildRawChannel(4, 4, 0) },
      { id: 2, data: buildRawChannel(4, 4, 255) },
    ],
    blendKey: 'norm',
    opacity: 128,
    visible: false,
    asciiName: 'HiddenGuide',
  });

  const layerCountBuf = Buffer.alloc(2);
  layerCountBuf.writeInt16BE(-3, 0); // negative => merged result has alpha

  const layerInfoBodyRaw = Buffer.concat([
    layerCountBuf,
    layer0.record,
    layer1.record,
    layer2.record,
    layer0.channelBlob,
    layer1.channelBlob,
    layer2.channelBlob,
  ]);
  const layerInfoBody =
    layerInfoBodyRaw.length % 2 === 1
      ? Buffer.concat([layerInfoBodyRaw, Buffer.alloc(1)])
      : layerInfoBodyRaw;

  const layerInfoLen = Buffer.alloc(4);
  layerInfoLen.writeUInt32BE(layerInfoBody.length, 0);
  const globalMaskLen = Buffer.alloc(4); // 0

  const layerMaskBody = Buffer.concat([layerInfoLen, layerInfoBody, globalMaskLen]);
  const layerMaskLen = Buffer.alloc(4);
  layerMaskLen.writeUInt32BE(layerMaskBody.length, 0);

  // 5. Merged Composite Image Data (Raw compression = 0, 4 planes of 16x16)
  const compositeHeader = Buffer.alloc(2);
  compositeHeader.writeUInt16BE(0, 0);
  const compR = Buffer.alloc(width * height, 30);
  const compG = Buffer.alloc(width * height, 60);
  const compB = Buffer.alloc(width * height, 110);
  const compA = Buffer.alloc(width * height, 255);

  return Buffer.concat([
    header,
    emptySection,
    emptySection,
    layerMaskLen,
    layerMaskBody,
    compositeHeader,
    compR,
    compG,
    compB,
    compA,
  ]);
}

describe('FolderForge Wave 9 — Creative, Adobe, AAA 3D DCC, CAD, VFX & Game Omniverse', () => {
  describe('1. 64-Preset / 12-Category Universal MCP Hub & Backward Compatibility', () => {
    it('preserves 16-preset CREATIVE_MCP_CATALOG while expanding UNIVERSAL_MCP_CATALOG to 64 presets across 12 categories', () => {
      expect(CREATIVE_MCP_CATEGORIES).toHaveLength(4);
      expect(CREATIVE_MCP_CATALOG).toHaveLength(16);
      expect(CREATIVE_GAME_OMNIVERSE_CATEGORIES).toHaveLength(4);
      expect(CREATIVE_GAME_OMNIVERSE_PRESETS).toHaveLength(32);

      expect(UNIVERSAL_MCP_CATEGORIES).toHaveLength(12);
      expect(UNIVERSAL_MCP_CATALOG).toHaveLength(64);

      const seenIds = new Set<string>();
      for (const preset of UNIVERSAL_MCP_CATALOG) {
        expect(seenIds.has(preset.id), `duplicate preset id: ${preset.id}`).toBe(false);
        seenIds.add(preset.id);
        expect(preset.facade).toBe(true);
        expect(preset.subtitleVi.trim().length).toBeGreaterThan(15);
        expect(preset.technicalSubtitle.trim().length).toBeGreaterThan(5);
        expect(preset.repoUrl).toMatch(/^https:\/\//);
        expect(preset.tags.length).toBeGreaterThan(0);
      }

      // Key user-requested apps & engines are first-class presets
      for (const requiredId of [
        'blender-live',
        'unreal-mcp',
        'unreal-python-blueprint-mcp',
        'gimp3-mcp',
        'photoshop-mcp',
        'adobe-cc-suite-mcp',
        'illustrator-mcp',
        'figma-developer-mcp',
        'figma-remote-mcp',
        'inkscape-mcp',
        'spine2d-rig-mcp',
        'substance-painter-mcp',
        'substance-designer-mcp',
        'houdini-fx-mcp',
        'maya-dcc-mcp',
        'cinema4d-mcp',
        'zbrush-dcc-mcp',
        'freecad-mcp',
        'kicad-pcb-mcp',
        'roblox-studio-mcp',
        'godot-editor-mcp',
        'gamemaker-mcp',
        'davinci-resolve-mcp',
        'after-effects-mcp',
        'obs-studio-mcp',
        'reaper-daw-mcp',
        'ableton-live-mcp',
        'audacity-mcp',
        'wwise-waapi-mcp',
      ]) {
        expect(seenIds.has(requiredId), `missing required preset ${requiredId}`).toBe(true);
      }

      expect(
        listCreativeMcpPresetsByCategory('adobe-design-ui', { includeUniversal: true }),
      ).toHaveLength(8);
      expect(
        listCreativeMcpPresetsByCategory('aaa-dcc-cad', { includeUniversal: true }),
      ).toHaveLength(8);
      expect(
        listCreativeMcpPresetsByCategory('engines-metaverse-xr', { includeUniversal: true }),
      ).toHaveLength(8);
      expect(
        listCreativeMcpPresetsByCategory('vfx-video-daw-audio', { includeUniversal: true }),
      ).toHaveLength(8);
    });

    it('wraps Windows stdio commands cleanly and enforces 0600 secret redaction for Figma, Meshy & OBS while preserving ports/URLs', () => {
      const winPs = buildAdapterDefForPreset('photoshop-mcp', {}, 'win32');
      expect(winPs.command).toBe('cmd.exe');
      expect(winPs.args.slice(0, 4)).toEqual(['/d', '/s', '/c', 'npx']);
      expect(winPs.facade).toBe(true);

      const winHoudini = buildAdapterDefForPreset('houdini-fx-mcp', {}, 'win32');
      expect(winHoudini.command).toBe('cmd.exe');
      expect(winHoudini.args).toEqual(['/d', '/s', '/c', 'uvx', 'fxhoudinimcp']);

      const root = makeTempDir('ff-wave9-hub-secrets-');
      upsertMountedMcpPreset(root, {
        presetId: 'figma-remote-mcp',
        headers: { Authorization: 'Bearer figd_secret_token_99887766' },
      });
      upsertMountedMcpPreset(root, {
        presetId: 'meshy-3d-ai-mcp',
        env: { MESHY_API_KEY: 'msy_live_secret_key_55443322' },
      });
      upsertMountedMcpPreset(root, {
        presetId: 'obs-studio-mcp',
        env: {
          OBS_WEBSOCKET_URL: 'ws://127.0.0.1:4455',
          OBS_WEBSOCKET_PASSWORD: 'obs_super_secret_pw_1122',
        },
      });
      upsertMountedMcpPreset(root, {
        presetId: 'substance-painter-mcp',
      });

      const stateFile = mcpHubStatePath(root);
      if (process.platform !== 'win32') {
        expect(statSync(stateFile).mode & 0o777).toBe(0o600);
      }

      const snap = publicMcpHubSnapshot(root, [], undefined, { includeUniversal: true });
      expect(snap.summary.totalPresets).toBe(64);
      expect(snap.summary.mountedCount).toBe(4);
      expect(snap.summary.facadeToolSlotsUsed).toBe(8);

      const json = JSON.stringify(snap);
      expect(json).not.toContain('figd_secret_token_99887766');
      expect(json).not.toContain('msy_live_secret_key_55443322');
      expect(json).not.toContain('obs_super_secret_pw_1122');
      // Non-secret ports and local ws URLs stay readable
      expect(json).toContain('60041');
      expect(json).toContain('ws://127.0.0.1:4455');
    });
  });

  describe('2. Cross-Platform Host Capability Auto-Detection (`detectCreativeHostCapabilities`)', () => {
    it('keeps core detectHostCapabilities at 13 entries while probing Photoshop, Houdini, Substance, DaVinci, REAPER, FreeCAD & Roblox Studio', () => {
      const core = detectHostCapabilities({
        platform: 'linux',
        env: {},
        which: () => null,
        existsSync: () => false,
        readdirSync: () => [],
        exec: () => ({ ok: false, stdout: '', stderr: '', status: 1 }),
        resolvePackageVersion: () => null,
      });
      expect(core.capabilities).toHaveLength(13);

      const fakeFsPaths = new Set<string>([
        'C:\\Program Files\\Adobe',
        'C:\\Program Files\\Adobe\\Adobe Photoshop 2026\\Photoshop.exe',
        'C:\\Program Files\\Adobe\\Adobe Substance 3D Painter\\Adobe Substance 3D Painter.exe',
        'C:\\Program Files\\Side Effects Software',
        'C:\\Program Files\\Side Effects Software\\Houdini 20.5.410\\bin\\hython.exe',
        'C:\\Program Files\\Blackmagic Design\\DaVinci Resolve\\Resolve.exe',
        'C:\\Program Files\\REAPER (x64)\\reaper.exe',
        'C:\\Users\\Dev\\AppData\\Local\\Roblox\\Versions',
        'C:\\Users\\Dev\\AppData\\Local\\Roblox\\Versions\\version-99f8e7d6\\RobloxStudioBeta.exe',
      ]);

      const extended = detectCreativeHostCapabilities({
        platform: 'win32',
        env: {
          ProgramFiles: 'C:\\Program Files',
          LOCALAPPDATA: 'C:\\Users\\Dev\\AppData\\Local',
          APPDATA: 'C:\\Users\\Dev\\AppData\\Roaming',
        },
        homedir: () => 'C:\\Users\\Dev',
        which: () => null,
        existsSync: (p) => fakeFsPaths.has(p),
        readdirSync: (dir) => {
          if (dir === 'C:\\Program Files\\Adobe') return ['Adobe Photoshop 2026'];
          if (dir === 'C:\\Program Files\\Side Effects Software') return ['Houdini 20.5.410'];
          if (dir === 'C:\\Users\\Dev\\AppData\\Local\\Roblox\\Versions') {
            return ['version-99f8e7d6'];
          }
          return [];
        },
        exec: () => ({ ok: true, stdout: '2026.1.0', stderr: '', status: 0 }),
        resolvePackageVersion: () => null,
      });

      const byId = new Map(extended.map((c) => [c.id, c]));
      expect(byId.get('photoshop')?.available).toBe(true);
      expect(byId.get('substance_painter')?.available).toBe(true);
      expect(byId.get('houdini')?.available).toBe(true);
      expect(byId.get('davinci_resolve')?.available).toBe(true);
      expect(byId.get('reaper')?.available).toBe(true);
      expect(byId.get('roblox')?.available).toBe(true);

      // Every hostCapabilityId across all 64 presets resolves to a known capability probe ID
      const allKnownCapIds = new Set<string>([
        ...core.capabilities.map((c) => c.id),
        ...extended.map((c) => c.id),
      ]);
      for (const preset of UNIVERSAL_MCP_CATALOG) {
        if (preset.hostCapabilityId) {
          expect(
            allKnownCapIds.has(preset.hostCapabilityId),
            `preset ${preset.id} references unknown hostCapabilityId "${preset.hostCapabilityId}"`,
          ).toBe(true);
        }
      }
    });
  });

  describe('3. Pure-Node Photoshop `.psd` (`8BPS` + PackBits RLE + Unicode `luni`) & GIMP `.xcf` Tool', () => {
    it('inspects binary .psd layers, extracts lossless per-layer PNGs, composites preview PNG, inspects .xcf, and enforces PathPolicy', async () => {
      const root = makeTempDir('ff-wave9-psd-gimp-');
      const { ctx } = makeToolContext(root);

      let capturedGimpCall: { bin: string; args: readonly string[] } | null = null;
      const tools = wave9CreativeDccTools({
        execGimp: (bin, args) => {
          capturedGimpCall = { bin, args };
          return { status: 0, stdout: 'batch-execution-ok', stderr: '' };
        },
      });
      const psdTool = tools.find((t) => t.name === 'psd_gimp_layer_inspect_and_raster')!;
      expect(psdTool).toBeDefined();

      // Verify dynamic risk classification
      expect(psdTool.classifyCall?.({ action: 'inspect_psd', inputPath: 'ui.psd' })).toEqual({
        name: 'psd_gimp_layer_inspect_and_raster',
        risk: 'LOW',
        mutates: false,
      });
      expect(
        psdTool.classifyCall?.({ action: 'extract_psd_layers', inputPath: 'ui.psd' }),
      ).toEqual({
        name: 'psd_gimp_layer_inspect_and_raster',
        risk: 'MEDIUM',
        mutates: true,
      });
      expect(
        psdTool.classifyCall?.({ action: 'gimp_batch_script', inputPath: 'art.xcf' }),
      ).toEqual({
        name: 'psd_gimp_layer_inspect_and_raster',
        risk: 'HIGH',
        mutates: true,
      });

      const psdPath = join(root, 'assets', 'hud_mockup.psd');
      mkdirSync(join(root, 'assets'), { recursive: true });
      writeFileSync(psdPath, buildSyntheticPsdBuffer());

      // 1. inspect_psd
      const inspectRes = await psdTool.handler(
        { action: 'inspect_psd', inputPath: 'assets/hud_mockup.psd' },
        ctx,
      );
      expect(inspectRes.ok).toBe(true);
      const inspectData = inspectRes.data as {
        format: string;
        width: number;
        height: number;
        colorMode: string;
        layerCount: number;
        visibleLayerCount: number;
        layers: Array<{ name: string; blendMode: string; visible: boolean; width: number }>;
      };
      expect(inspectData.format).toBe('PSD');
      expect(inspectData.width).toBe(16);
      expect(inspectData.height).toBe(16);
      expect(inspectData.colorMode).toBe('RGB');
      expect(inspectData.layerCount).toBe(3);
      expect(inspectData.visibleLayerCount).toBe(2);
      expect(inspectData.layers[1]?.name).toBe('Nút Bắt Đầu Game');
      expect(inspectData.layers[1]?.blendMode).toBe('screen');
      expect(inspectData.layers[2]?.visible).toBe(false);

      // 2. extract_psd_layers (visible only -> 2 PNGs + manifest)
      const extractRes = await psdTool.handler(
        {
          action: 'extract_psd_layers',
          inputPath: 'assets/hud_mockup.psd',
          outputDir: 'assets/hud_layers',
          includeHidden: false,
        },
        ctx,
      );
      expect(extractRes.ok).toBe(true);
      const extractData = extractRes.data as {
        exportedCount: number;
        manifestPath: string;
        layers: Array<{ pngPath: string; width: number; height: number }>;
      };
      expect(extractData.exportedCount).toBe(2);
      expect(existsSync(join(root, extractData.manifestPath))).toBe(true);

      // Decode extracted PackBits RLE layer PNG and verify exact RGBA pixel values [240, 120, 40, 255]
      const btnPngBuf = readFileSync(join(root, extractData.layers[1]!.pngPath));
      const decodedBtn = decodeRgbaPng(btnPngBuf);
      expect(decodedBtn.width).toBe(8);
      expect(decodedBtn.height).toBe(8);
      expect(decodedBtn.rgba[0]).toBe(240);
      expect(decodedBtn.rgba[1]).toBe(120);
      expect(decodedBtn.rgba[2]).toBe(40);
      expect(decodedBtn.rgba[3]).toBe(255);

      // 3. flatten_psd_preview (layer stack Screen blend mode composite)
      const flattenRes = await psdTool.handler(
        {
          action: 'flatten_psd_preview',
          inputPath: 'assets/hud_mockup.psd',
          outputPath: 'assets/hud_preview.png',
          preferLayerComposite: true,
        },
        ctx,
      );
      expect(flattenRes.ok).toBe(true);
      expect(flattenRes.content?.some((b) => b.kind === 'image')).toBe(true);
      const decodedFlat = decodeRgbaPng(readFileSync(join(root, 'assets', 'hud_preview.png')));
      expect(decodedFlat.width).toBe(16);
      expect(decodedFlat.height).toBe(16);
      // Center pixel (8,8) has Screen blend over [20, 40, 80] -> brighter than background!
      const centerIdx = (8 * 16 + 8) * 4;
      expect(decodedFlat.rgba[centerIdx]!).toBeGreaterThan(200);

      // 4. inspect_xcf + gimp_batch_script
      const xcfBuf = Buffer.alloc(30);
      xcfBuf.write('gimp xcf v011', 0, 13, 'ascii');
      xcfBuf[13] = 0;
      xcfBuf.writeUInt32BE(512, 14);
      xcfBuf.writeUInt32BE(256, 18);
      xcfBuf.writeUInt32BE(0, 22); // RGB
      xcfBuf.writeUInt32BE(150, 26); // 8-bit linear/gamma precision
      writeFileSync(join(root, 'assets', 'sprite.xcf'), xcfBuf);

      const xcfRes = await psdTool.handler(
        { action: 'inspect_xcf', inputPath: 'assets/sprite.xcf' },
        ctx,
      );
      expect(xcfRes.ok).toBe(true);
      const xcfData = xcfRes.data as {
        xcf: { versionNumber: number; width: number; height: number; colorMode: string };
      };
      expect(xcfData.xcf.versionNumber).toBe(11);
      expect(xcfData.xcf.width).toBe(512);
      expect(xcfData.xcf.height).toBe(256);
      expect(xcfData.xcf.colorMode).toBe('RGB');

      const batchRes = await psdTool.handler(
        {
          action: 'gimp_batch_script',
          inputPath: 'assets/sprite.xcf',
          scriptFuExpression: '(gimp-message "ok")',
        },
        ctx,
      );
      expect(batchRes.ok).toBe(true);
      expect(capturedGimpCall).not.toBeNull();

      // 5. PathPolicy traversal defense
      const escapeRes = await psdTool.handler(
        { action: 'inspect_psd', inputPath: '../../etc/passwd' },
        ctx,
      );
      expect(escapeRes.ok).toBe(false);
    });
  });

  describe('4. Multi-Engine `shader_and_vfx_author` & 394-Tool Registry / `/mcp/gemini` Ceiling', () => {
    it('analyzes Godot/WGSL/HLSL shaders, generates shader templates, and renders VFX flipbook PNG + Godot .tres', async () => {
      const root = makeTempDir('ff-wave9-shader-vfx-');
      const { ctx } = makeToolContext(root);
      const shaderTool = wave9CreativeDccTools().find(
        (t) => t.name === 'shader_and_vfx_author',
      )!;

      // 1. analyze_shader catches Godot 3 -> 4 migration warning
      const auditRes = await shaderTool.handler(
        {
          action: 'analyze_shader',
          shaderCode: [
            'shader_type spatial;',
            'uniform vec4 tint : hint_albedo;',
            'void fragment() {',
            '  if (UV.x < 0.1) { discard; }',
            '  ALBEDO = tint.rgb;',
            '}',
          ].join('\n'),
        },
        ctx,
      );
      expect(auditRes.ok).toBe(true);
      const auditData = auditRes.data as {
        detectedDialect: string;
        warnings: string[];
      };
      expect(auditData.detectedDialect).toBe('godot4');
      expect(auditData.warnings.some((w) => w.includes('source_color'))).toBe(true);
      expect(auditData.warnings.some((w) => w.includes('discard'))).toBe(true);

      // 2. generate_shader_template across all 4 dialects
      for (const dialect of ['godot4', 'wgsl', 'hlsl', 'glsl'] as const) {
        const gen = await shaderTool.handler(
          {
            action: 'generate_shader_template',
            dialect,
            templatePreset: 'hologram_scanline',
            outputPath: `shaders/holo_${dialect}.shader`,
          },
          ctx,
        );
        expect(gen.ok).toBe(true);
        expect(existsSync(join(root, `shaders/holo_${dialect}.shader`))).toBe(true);
      }

      // 3. render_vfx_flipbook -> 4x4 32px PNG (128x128) + .vfx.json + Godot .tres
      const vfxRes = await shaderTool.handler(
        {
          action: 'render_vfx_flipbook',
          vfxPreset: 'fireball_explosion',
          outputPath: 'vfx/fireball.png',
          frameSize: 32,
          frameCount: 16,
          columns: 4,
          fps: 24,
          emitGodotSpriteFrames: true,
        },
        ctx,
      );
      expect(vfxRes.ok).toBe(true);
      const decodedSheet = decodeRgbaPng(readFileSync(join(root, 'vfx', 'fireball.png')));
      expect(decodedSheet.width).toBe(128);
      expect(decodedSheet.height).toBe(128);
      expect(existsSync(join(root, 'vfx', 'fireball.vfx.json'))).toBe(true);
      const tresText = readFileSync(join(root, 'vfx', 'fireball.tres'), 'utf8');
      expect(tresText).toContain('[gd_resource type="SpriteFrames"');
      expect(tresText).toContain('res://vfx/fireball.png');
    });

    it('locks >= 394 native tools, resolves Vietnamese PSD/VFX search queries, and keeps /mcp/gemini <= 85 with 6 DCC facades mounted', async () => {
      expect(FROZEN_TOOLS.length).toBeGreaterThanOrEqual(394);

      const root = makeTempDir('ff-wave9-gemini-cap-');
      const { ctx, container } = makeToolContext(root);
      const registry = buildRegistry(container);

      const searchTool = registry.get('mcp_tool_search')!;
      const psdSearch = await searchTool.handler(
        { query: 'tách layer file photoshop psd ra png' },
        ctx,
      );
      expect(JSON.stringify(psdSearch.data)).toContain('psd_gimp_layer_inspect_and_raster');

      const vfxSearch = await searchTool.handler(
        { query: 'viết shader hiệu ứng cháy nổ vfx flipbook' },
        ctx,
      );
      expect(JSON.stringify(vfxSearch.data)).toContain('shader_and_vfx_author');

      // Simulate mounting 6 DCC / Game Facade MCPs simultaneously (12 facade tools)
      for (const adapterId of [
        'photoshop-mcp',
        'houdini-fx-mcp',
        'substance-painter-mcp',
        'unreal-python-blueprint-mcp',
        'davinci-resolve-mcp',
        'reaper-daw-mcp',
      ]) {
        registry.registerAll([
          defineTool({
            name: `${adapterId}__list_tools`,
            description: `List tools in ${adapterId}`,
            group: `adapter:${adapterId}`,
            mutates: false,
            inputSchema: { type: 'object', properties: {} },
            handler: async () => ({ ok: true, data: {} }),
          }),
          defineTool({
            name: `${adapterId}__call_tool`,
            description: `Invoke tool in ${adapterId}`,
            group: `adapter:${adapterId}`,
            mutates: true,
            inputSchema: { type: 'object', properties: {} },
            handler: async () => ({ ok: true, data: {} }),
          }),
        ]);
      }

      const curated = curateGeminiSurfaceTools(registry, registry.listAgentActive());
      expect(curated.length).toBeLessThanOrEqual(GEMINI_MAX_ADVERTISED_TOOLS);
      const curatedNames = new Set(curated.map((t) => t.name));
      expect(curatedNames.has('psd_gimp_layer_inspect_and_raster')).toBe(true);
      expect(curatedNames.has('shader_and_vfx_author')).toBe(true);
      expect(curatedNames.has('photoshop-mcp__call_tool')).toBe(true);
      expect(curatedNames.has('houdini-fx-mcp__call_tool')).toBe(true);
    });
  });
});
