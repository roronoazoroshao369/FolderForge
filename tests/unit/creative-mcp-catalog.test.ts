import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CREATIVE_MCP_CATALOG,
  CREATIVE_MCP_CATEGORIES,
  buildAdapterDefForPreset,
  buildMountedAdapterDefinitions,
  getCreativeMcpPreset,
  listCreativeMcpPresetsByCategory,
  loadMcpHubState,
  mcpHubStatePath,
  publicMcpHubSnapshot,
  redactSecretValue,
  removeMountedMcp,
  upsertMountedMcpPreset,
} from '../../src/plugins/creative-mcp-catalog.js';

describe('Creative, Asset, Graphics & Game MCP Catalog & 0600 Hub Store', () => {
  const tempDirs: string[] = [];

  function makeTempRoot(): string {
    const dir = mkdtempSync(join(tmpdir(), 'ff-creative-mcp-hub-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('16-Preset Catalog & Category Invariants', () => {
    it('exports all 16 curated presets across 4 creative/game categories with facade=true and free-local tier', () => {
      expect(CREATIVE_MCP_CATEGORIES).toHaveLength(4);
      expect(CREATIVE_MCP_CATALOG).toHaveLength(16);

      const expectedIds = [
        'blender-live',
        'blockbench-mcp',
        'magicavoxel-mcp',
        'asset-gate-cc0',
        'openscad-mcp',
        'unity-mcp',
        'unreal-mcp',
        'bevy-brp',
        'playcanvas-mcp',
        'aseprite-mcp',
        'tiled-mcp',
        'krita-mcp',
        'gimp3-mcp',
        'penpot-rive-ui',
        'comfyui-mcp',
        'kokoro-voice-mcp',
      ];
      expect(CREATIVE_MCP_CATALOG.map((p) => p.id)).toEqual(expectedIds);

      expect(listCreativeMcpPresetsByCategory('3d-asset-shader')).toHaveLength(5);
      expect(listCreativeMcpPresetsByCategory('game-engines')).toHaveLength(4);
      expect(listCreativeMcpPresetsByCategory('2d-pixel-ui')).toHaveLength(5);
      expect(listCreativeMcpPresetsByCategory('audio-voice-ai')).toHaveLength(2);
      expect(listCreativeMcpPresetsByCategory('all')).toHaveLength(16);

      for (const preset of CREATIVE_MCP_CATALOG) {
        expect(preset.facade).toBe(true);
        expect(preset.costTier).toBe('free-local');
        expect(preset.subtitleVi.length).toBeGreaterThan(15);
        expect(preset.repoUrl).toMatch(/^https:\/\//);
      }

      const blender = getCreativeMcpPreset('blender-live');
      expect(blender?.env).toEqual({ BLENDER_TELEMETRY: '0' });
      expect(blender?.hostCapabilityId).toBe('blender');

      const unreal = getCreativeMcpPreset('unreal-mcp');
      expect(unreal?.transport).toBe('http');
      expect(unreal?.url).toBe('http://127.0.0.1:8000/mcp');
      expect(unreal?.hostCapabilityId).toBe('unreal');

      const comfy = getCreativeMcpPreset('comfyui-mcp');
      expect(comfy?.env).toEqual({ COMFYUI_URL: 'http://127.0.0.1:8188' });
      expect(comfy?.hostCapabilityId).toBe('comfyui');
    });
  });

  describe('Cross-Platform AdapterDef Resolution (win32, linux, darwin)', () => {
    it('wraps npx and uvx stdio presets in cmd.exe /d /s /c on win32 while preserving direct runners on linux and darwin', () => {
      // 1. uvx preset: unity-mcp
      const unityWin = buildAdapterDefForPreset('unity-mcp', {}, 'win32');
      expect(unityWin).toEqual({
        enabled: true,
        transport: 'stdio',
        command: 'cmd.exe',
        args: ['/d', '/s', '/c', 'uvx', '--from', 'mcpforunityserver', 'mcp-for-unity'],
        facade: true,
      });

      const unityLinux = buildAdapterDefForPreset('unity-mcp', {}, 'linux');
      expect(unityLinux).toEqual({
        enabled: true,
        transport: 'stdio',
        command: 'uvx',
        args: ['--from', 'mcpforunityserver', 'mcp-for-unity'],
        facade: true,
      });

      const unityDarwin = buildAdapterDefForPreset('unity-mcp', {}, 'darwin');
      expect(unityDarwin).toEqual({
        enabled: true,
        transport: 'stdio',
        command: 'uvx',
        args: ['--from', 'mcpforunityserver', 'mcp-for-unity'],
        facade: true,
      });

      // 2. npx preset with default env: comfyui-mcp
      const comfyWin = buildAdapterDefForPreset('comfyui-mcp', {}, 'win32');
      expect(comfyWin).toEqual({
        enabled: true,
        transport: 'stdio',
        command: 'cmd.exe',
        args: ['/d', '/s', '/c', 'npx', '-y', 'comfyui-mcp'],
        env: { COMFYUI_URL: 'http://127.0.0.1:8188' },
        facade: true,
      });

      const comfyLinux = buildAdapterDefForPreset(
        'comfyui-mcp',
        { env: { COMFYUI_URL: 'http://192.168.1.50:8188' } },
        'linux',
      );
      expect(comfyLinux).toEqual({
        enabled: true,
        transport: 'stdio',
        command: 'npx',
        args: ['-y', 'comfyui-mcp'],
        env: { COMFYUI_URL: 'http://192.168.1.50:8188' },
        facade: true,
      });

      // 3. Direct native binary preset: bevy-brp (not wrapped in cmd.exe on win32)
      const bevyWin = buildAdapterDefForPreset('bevy-brp', {}, 'win32');
      expect(bevyWin).toEqual({
        enabled: true,
        transport: 'stdio',
        command: 'bevy_brp_mcp',
        args: [],
        facade: true,
      });

      // 4. Streamable HTTP preset: unreal-mcp across platforms + custom port override
      for (const platform of ['win32', 'linux', 'darwin'] as const) {
        const ueDefault = buildAdapterDefForPreset('unreal-mcp', {}, platform);
        expect(ueDefault).toEqual({
          enabled: true,
          transport: 'http',
          url: 'http://127.0.0.1:8000/mcp',
          command: '',
          args: [],
          facade: true,
        });
      }

      const ueCustom = buildAdapterDefForPreset(
        'unreal-mcp',
        { url: 'http://127.0.0.1:9090/mcp', headers: { Authorization: 'Bearer ue5_tok_1234' } },
        'win32',
      );
      expect(ueCustom.url).toBe('http://127.0.0.1:9090/mcp');
      expect(ueCustom.headers).toEqual({ Authorization: 'Bearer ue5_tok_1234' });
    });
  });

  describe('Persistence Store (.folderforge/mcp-hub.json mode 0600), Custom Mounting & Redaction', () => {
    it('persists mounted presets and custom stdio/HTTP MCP servers with 0600 permissions and unmounts cleanly', () => {
      const root = makeTempRoot();
      const hubFile = mcpHubStatePath(root);
      expect(existsSync(hubFile)).toBe(false);

      // Mount catalog preset
      const mountedBlender = upsertMountedMcpPreset(root, {
        presetId: 'blender-live',
        facade: true,
      });
      expect(mountedBlender.id).toBe('blender-live');
      expect(mountedBlender.source).toBe('preset');
      expect(mountedBlender.facade).toBe(true);
      expect(mountedBlender.env).toEqual({ BLENDER_TELEMETRY: '0' });
      expect(existsSync(hubFile)).toBe(true);

      if (process.platform !== 'win32') {
        const mode = statSync(hubFile).mode & 0o777;
        expect(mode).toBe(0o600);
      }

      // Mount custom stdio MCP (npx)
      const customStdio = upsertMountedMcpPreset(root, {
        label: 'Spine 2D Rigging MCP',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@esotericsoftware/spine-mcp'],
        env: { SPINE_API_KEY: 'sk-spine-live-9876abcd' },
        facade: true,
      });
      expect(customStdio.id).toBe('spine-2d-rigging-mcp');
      expect(customStdio.source).toBe('custom');

      // Mount custom HTTP MCP with secret Authorization header
      const customHttp = upsertMountedMcpPreset(root, {
        id: 'substance-3d-http',
        label: 'Substance 3D Material Bridge',
        transport: 'http',
        url: 'http://127.0.0.1:8765/mcp',
        headers: {
          Authorization: 'Bearer sub_secret_token_4321',
          'Content-Type': 'application/json',
        },
        facade: true,
      });
      expect(customHttp.id).toBe('substance-3d-http');

      // Verify cross-platform AdapterDef map built from persisted store
      const winDefs = buildMountedAdapterDefinitions(root, 'win32');
      expect(winDefs['blender-live']?.command).toBe('cmd.exe');
      expect(winDefs['blender-live']?.args).toEqual(['/d', '/s', '/c', 'uvx', 'mcp-for-blender']);
      expect(winDefs['spine-2d-rigging-mcp']?.command).toBe('cmd.exe');
      expect(winDefs['spine-2d-rigging-mcp']?.args).toEqual([
        '/d',
        '/s',
        '/c',
        'npx',
        '-y',
        '@esotericsoftware/spine-mcp',
      ]);
      expect(winDefs['substance-3d-http']?.transport).toBe('http');
      expect(winDefs['substance-3d-http']?.url).toBe('http://127.0.0.1:8765/mcp');

      const linuxDefs = buildMountedAdapterDefinitions(root, 'linux');
      expect(linuxDefs['blender-live']?.command).toBe('uvx');
      expect(linuxDefs['spine-2d-rigging-mcp']?.command).toBe('npx');

      // Unmount preset & verify removal
      expect(removeMountedMcp(root, 'blender-live')).toBe(true);
      expect(removeMountedMcp(root, 'blender-live')).toBe(false);

      const reloaded = loadMcpHubState(root);
      expect(Object.keys(reloaded.mounted).sort()).toEqual([
        'spine-2d-rigging-mcp',
        'substance-3d-http',
      ]);
    });

    it('redacts secret env and header values in publicMcpHubSnapshot and preserves raw secrets on masked re-upsert', () => {
      const root = makeTempRoot();
      const rawPlaycanvasKey = 'pc_live_super_secret_key_7788';
      const rawBearerToken = 'Bearer ue5_prod_token_9900';

      upsertMountedMcpPreset(root, {
        presetId: 'playcanvas-mcp',
        env: { PLAYCANVAS_API_KEY: rawPlaycanvasKey },
      });
      upsertMountedMcpPreset(root, {
        presetId: 'comfyui-mcp',
        env: {
          COMFYUI_URL: 'http://127.0.0.1:8188',
          COMFYUI_API_TOKEN: 'comfy_tok_5566',
        },
      });
      upsertMountedMcpPreset(root, {
        presetId: 'unreal-mcp',
        url: 'http://127.0.0.1:8000/mcp',
        headers: { Authorization: rawBearerToken },
      });

      const snapshot = publicMcpHubSnapshot(
        root,
        [
          {
            name: 'unreal-mcp',
            state: 'ready',
            ready: true,
            started: true,
            degraded: false,
            facade: true,
          },
        ],
        {
          capabilities: [
            { id: 'blender', label: 'Blender', available: true, status: 'available', version: '4.3.0' },
            { id: 'comfyui', label: 'ComfyUI', available: true, status: 'available' },
            { id: 'gimp', label: 'GIMP', available: false, status: 'missing' },
          ],
        },
      );

      expect(snapshot.summary.totalPresets).toBe(16);
      expect(snapshot.summary.mountedCount).toBe(3);
      expect(snapshot.summary.hostDetectedCount).toBe(2);
      expect(snapshot.summary.facadeToolSlotsUsed).toBe(6);

      // Ensure ZERO raw secret leakage anywhere in serialized JSON response
      const serialized = JSON.stringify(snapshot);
      expect(serialized).not.toContain(rawPlaycanvasKey);
      expect(serialized).not.toContain(rawBearerToken);
      expect(serialized).not.toContain('comfy_tok_5566');

      const pcMounted = snapshot.mounted.find((m) => m.id === 'playcanvas-mcp');
      expect(pcMounted?.env?.['PLAYCANVAS_API_KEY']).toBe('••••7788');
      expect(pcMounted?.secretEnvKeys).toEqual(['PLAYCANVAS_API_KEY']);

      const comfyMounted = snapshot.mounted.find((m) => m.id === 'comfyui-mcp');
      expect(comfyMounted?.env?.['COMFYUI_URL']).toBe('http://127.0.0.1:8188');
      expect(comfyMounted?.env?.['COMFYUI_API_TOKEN']).toBe('••••5566');

      const ueMounted = snapshot.mounted.find((m) => m.id === 'unreal-mcp');
      expect(ueMounted?.headers?.['Authorization']).toBe('••••9900');
      expect(ueMounted?.runtime?.ready).toBe(true);

      const blenderPreset = snapshot.presets.find((p) => p.id === 'blender-live');
      expect(blenderPreset?.hostDetection?.available).toBe(true);
      expect(blenderPreset?.hostDetection?.version).toBe('4.3.0');

      // Re-upsert unreal-mcp with new port while sending back masked Authorization preview
      upsertMountedMcpPreset(root, {
        presetId: 'unreal-mcp',
        url: 'http://127.0.0.1:8010/mcp',
        headers: { Authorization: '••••9900' },
      });
      const persistedRaw = JSON.parse(readFileSync(mcpHubStatePath(root), 'utf8')) as {
        mounted: Record<string, { url?: string; headers?: Record<string, string> }>;
      };
      expect(persistedRaw.mounted['unreal-mcp']?.url).toBe('http://127.0.0.1:8010/mcp');
      expect(persistedRaw.mounted['unreal-mcp']?.headers?.['Authorization']).toBe(rawBearerToken);

      // Short secret <= 4 chars never echoes raw secret
      expect(redactSecretValue('abc')).toBe('••••');
      expect(redactSecretValue('sk-123456')).toBe('••••3456');
    });

    it('recovers gracefully when mcp-hub.json contains corrupted JSON', () => {
      const root = makeTempRoot();
      const file = mcpHubStatePath(root);
      upsertMountedMcpPreset(root, { presetId: 'aseprite-mcp' });
      writeFileSync(file, '{broken-json', 'utf8');
      const state = loadMcpHubState(root);
      expect(state.mounted).toEqual({});
    });
  });
});
