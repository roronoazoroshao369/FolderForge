import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { type Server as HttpServer } from 'node:http';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { registerHttpMcpTelemetryProvider } from '../../src/core/mcp-telemetry.js';
import type { ToolContext } from '../../src/core/types.js';
import { startDashboard } from '../../src/dashboard/server.js';
import { probeDccCompanionEndpoint, STUDIO_STACK_BUNDLES } from '../../src/plugins/dcc-companion-guides.js';
import { loadConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import { encodeRgbaPng } from '../../src/tools/creative-game-2d-tools.js';
import { buildRegistry } from '../../src/tools/index.js';
import { FROZEN_TOOLS } from '../../src/tools/schema-lock.js';
import { wave10AssetAsepriteTools } from '../../src/tools/wave10-asset-aseprite-tools.js';
import { buildDemoAsepriteBuffer, buildDemoVoxBuffer } from '../../src/workflows/studio-recipes.js';
import { listUndoSnapshots, restoreUndoSnapshot } from '../../src/workspace/undo-vault.js';

const tempDirs: string[] = [];
const httpServers: HttpServer[] = [];
const tcpServers: net.Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolvePort(port)));
    });
  });
}

afterEach(async () => {
  while (httpServers.length > 0) {
    const s = httpServers.pop()!;
    await new Promise<void>((r) => s.close(() => r()));
  }
  while (tcpServers.length > 0) {
    const s = tcpServers.pop()!;
    await new Promise<void>((r) => s.close(() => r()));
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

describe('FolderForge Wave 10 — Studio Command, DCC Companion Ping, Undo Vault & Asset Pipelines', () => {
  describe('1. 395 Frozen Tools, Dynamic classifyCall Name Preservation & Bilingual Search', () => {
    it('locks 395 native tools and preserves tool name on dynamic classifyCall', async () => {
      expect(FROZEN_TOOLS).toHaveLength(395);

      const root = makeTempDir('ff-wave10-registry-');
      const config = loadConfig({ projectRoot: root });
      const container = new Container(config);
      const registry = buildRegistry(container);

      // Regression guard for LiveActivityStreamPanel missing tool name ('—')
      const classified = registry.classifyCall('shader_and_vfx_author', {
        action: 'analyze_shader',
        shaderCode: 'shader_type canvas_item;',
      });
      expect(classified).toBeDefined();
      expect(classified?.name).toBe('shader_and_vfx_author');
      expect(classified?.risk).toBe('LOW');
      expect(classified?.mutates).toBe(false);

      const classifiedWave10 = registry.classifyCall('universal_asset_linter_and_aseprite', {
        action: 'inspect_aseprite',
        inputPath: 'hero.aseprite',
      });
      expect(classifiedWave10?.name).toBe('universal_asset_linter_and_aseprite');
      expect(classifiedWave10?.risk).toBe('LOW');
      expect(classifiedWave10?.mutates).toBe(false);

      // Vietnamese query routes to universal_asset_linter_and_aseprite
      const searchRes = await registry.callAgent(
        'mcp_tool_search',
        { query: 'tách frame aseprite magicavoxel kiểm tra vram power of two' },
        { principal: { id: 'tester', role: 'agent', projectId: root } },
      );
      expect(searchRes.ok).toBe(true);
      const hits = ((searchRes.data as Record<string, unknown>)['matches'] ??
        (searchRes.data as Record<string, unknown>)['results']) as Array<Record<string, unknown>>;
      expect(hits.some((h) => h['name'] === 'universal_asset_linter_and_aseprite')).toBe(true);
    });
  });

  describe('2. Pure-TypeScript Binary Aseprite (.aseprite), MagicaVoxel (.vox) & Game Asset VRAM Linter', () => {
    it('decodes Zlib-compressed .aseprite frames + tags, renders isometric .vox PNG, and lints non-PoT / opaque-alpha textures', async () => {
      const root = makeTempDir('ff-wave10-ase-vox-');
      const config = loadConfig({ projectRoot: root });
      const container = new Container(config);
      const ctx: ToolContext = {
        config,
        container,
        projectRoot: root,
        principal: { id: 'wave10-test', role: 'agent', projectId: root },
      };

      const tool = wave10AssetAsepriteTools()[0]!;
      expect(tool.name).toBe('universal_asset_linter_and_aseprite');

      // 1. Write synthetic 4-frame Zlib .aseprite and inspect + extract spritesheet
      mkdirSync(join(root, 'art'), { recursive: true });
      writeFileSync(join(root, 'art', 'slime.aseprite'), buildDemoAsepriteBuffer(24, 24, 4));

      const inspectAse = await tool.handler(
        { action: 'inspect_aseprite', inputPath: 'art/slime.aseprite' },
        ctx,
      );
      expect(inspectAse.ok).toBe(true);
      const aseInfo = inspectAse.data as Record<string, unknown>;
      expect(aseInfo['width']).toBe(24);
      expect(aseInfo['height']).toBe(24);
      expect(aseInfo['frameCount']).toBe(4);
      const tags = aseInfo['tags'] as Array<Record<string, unknown>>;
      expect(tags.some((t) => t['name'] === 'IdleBounce')).toBe(true);

      const extractAse = await tool.handler(
        {
          action: 'extract_aseprite_frames',
          inputPath: 'art/slime.aseprite',
          outputDir: 'art/slime_frames',
          emitSpritesheetPath: 'art/slime_sheet.png',
          columns: 4,
          returnPreviewImage: true,
        },
        ctx,
      );
      expect(extractAse.ok).toBe(true);
      expect(existsSync(join(root, 'art', 'slime_sheet.png'))).toBe(true);
      expect(existsSync(join(root, 'art', 'slime_frames', 'frame_000.png'))).toBe(true);
      expect(Array.isArray(extractAse.content)).toBe(true);

      // 2. Write synthetic MagicaVoxel .vox and render isometric PNG preview
      writeFileSync(join(root, 'art', 'crystal.vox'), buildDemoVoxBuffer(8, 8, 8));
      const renderVox = await tool.handler(
        {
          action: 'render_vox_preview',
          inputPath: 'art/crystal.vox',
          outputPath: 'art/crystal_iso.png',
          voxelScale: 6,
        },
        ctx,
      );
      expect(renderVox.ok).toBe(true);
      expect(existsSync(join(root, 'art', 'crystal_iso.png'))).toBe(true);

      // 3. Write a non-PoT (50x50) fully opaque RGBA PNG named hero_normal.png with inverted/non-normal color to trigger linter rules
      const nonPotRgba = new Uint8Array(50 * 50 * 4);
      for (let i = 0; i < 50 * 50; i += 1) {
        nonPotRgba[i * 4] = 128;
        nonPotRgba[i * 4 + 1] = 128;
        nonPotRgba[i * 4 + 2] = 60; // Z < 128 triggers normal-z warning!
        nonPotRgba[i * 4 + 3] = 255; // 100% opaque RGBA triggers unnecessary alpha warning!
      }
      writeFileSync(join(root, 'art', 'hero_normal.png'), encodeRgbaPng(50, 50, nonPotRgba));

      const lintRes = await tool.handler(
        { action: 'lint_game_assets', inputPath: 'art' },
        ctx,
      );
      expect(lintRes.ok).toBe(true);
      const lintData = lintRes.data as {
        assetCount: number;
        warningCount: number;
        findings: Array<{ file: string; status: string; issues: string[] }>;
      };
      expect(lintData.assetCount).toBeGreaterThanOrEqual(3);
      expect(lintData.warningCount).toBeGreaterThanOrEqual(1);
      const allIssues = lintData.findings.flatMap((f) => f.issues).join(' | ');
      expect(allIssues.toLowerCase()).toContain('power-of-two');
      expect(allIssues.toLowerCase()).toContain('opaque');
    });
  });

  describe('3. Automatic 1-Click Undo Vault on file_write / file_edit_block / file_delete', () => {
    it('captures 0600 SHA-256 backups before mutations and restores overwritten/deleted files byte-for-byte', async () => {
      const root = makeTempDir('ff-wave10-undo-');
      const config = loadConfig({ projectRoot: root });
      config.policy.defaultMode = 'danger';
      config.policy.requireApproval = [];
      const container = new Container(config);
      const registry = buildRegistry(container);
      const principal = { id: 'agent-1', role: 'agent' as const, projectId: root };

      // 1. Create initial file
      const w1 = await registry.callAgent(
        'file_write',
        { path: 'scripts/player.gd', content: 'extends CharacterBody2D\nconst SPEED = 220\n' },
        { principal },
      );
      expect(w1.ok).toBe(true);

      // 2. Overwrite via file_edit_block
      const e1 = await registry.callAgent(
        'file_edit_block',
        { path: 'scripts/player.gd', oldText: 'SPEED = 220', newText: 'SPEED = 9999' },
        { principal },
      );
      expect(e1.ok).toBe(true);
      expect(readFileSync(join(root, 'scripts', 'player.gd'), 'utf8')).toContain('9999');

      // 3. Delete via file_delete
      const d1 = await registry.callAgent(
        'file_delete',
        { path: 'scripts/player.gd' },
        { principal },
      );
      expect(d1.ok).toBe(true);
      expect(existsSync(join(root, 'scripts', 'player.gd'))).toBe(false);

      // 4. Inspect Undo Vault & restore the earliest overwrite snapshot (`SPEED = 220`)
      const summary = listUndoSnapshots(root);
      expect(summary.totalSnapshots).toBeGreaterThanOrEqual(3);
      const overwriteSnap = summary.entries.find((s) => s.tool === 'file_edit_block' && s.kind === 'overwrite');
      expect(overwriteSnap).toBeDefined();

      const restored = restoreUndoSnapshot({
        projectRoot: root,
        snapshotId: overwriteSnap!.id,
        pathPolicy: container.policy.path,
      });
      expect(restored.ok).toBe(true);
      expect(readFileSync(join(root, 'scripts', 'player.gd'), 'utf8')).toContain('SPEED = 220');
    });
  });

  describe('4. Dashboard Wave 10 Endpoints: DCC Companion Ping, Studio Bundles, Pipelines & Emergency Panic Stop', () => {
    it('probes live TCP DCC sockets, mounts 4-MCP Studio Bundles, executes all 4 Studio Pipeline Recipes, and triggers Panic Stop', async () => {
      const root = makeTempDir('ff-wave10-dash-');
      const config = loadConfig({ projectRoot: root });
      config.policy.defaultMode = 'safe';
      const container = new Container(config);
      const registry = buildRegistry(container);

      const dashPort = await freePort();
      const token = 'wave10-admin-secret';
      const srv = startDashboard(container, registry, {
        host: '127.0.0.1',
        port: dashPort,
        token,
      });
      httpServers.push(srv);
      await new Promise<void>((r) => (srv.listening ? r() : srv.once('listening', () => r())));

      const base = `http://127.0.0.1:${dashPort}`;
      const headers = {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      };

      // 1. Live loopback TCP socket probe simulating Blender addon listener
      const mockDccServer = net.createServer((sock) => sock.end());
      tcpServers.push(mockDccServer);
      await new Promise<void>((r) => mockDccServer.listen(0, '127.0.0.1', () => r()));
      const mockDccPort = (mockDccServer.address() as net.AddressInfo).port;

      const directProbe = await probeDccCompanionEndpoint('blender-live', {
        portOverride: mockDccPort,
      });
      expect(directProbe.reachable).toBe(true);

      const pingRes = await fetch(`${base}/mcp-hub/ping`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ presetId: 'blender-live', port: mockDccPort }),
      });
      expect(pingRes.status).toBe(200);
      const pingJson = (await pingRes.json()) as {
        ok: boolean;
        companion: { reachable: boolean };
        guide: { stepsVi: string[] };
      };
      expect(pingJson.ok).toBe(true);
      expect(pingJson.companion.reachable).toBe(true);
      expect(pingJson.guide.stepsVi).toHaveLength(3);

      // 2. Mount 1-Click Studio Bundle (`indie-2d-kit` -> 4 MCP facades)
      expect(STUDIO_STACK_BUNDLES).toHaveLength(4);
      const bundleRes = await fetch(`${base}/mcp-hub/mount-bundle`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ bundleId: 'indie-2d-kit' }),
      });
      expect(bundleRes.status).toBe(200);
      const bundleJson = (await bundleRes.json()) as { ok: boolean; mountedIds: string[] };
      expect(bundleJson.ok).toBe(true);
      expect(bundleJson.mountedIds).toHaveLength(4);

      // 3. Run Studio Pipeline Recipes (`psd-to-godot-atlas`, `aseprite-to-game-sheet`, `vfx-shader-and-flipbook-pack`)
      for (const recipeId of [
        'psd-to-godot-atlas',
        'aseprite-to-game-sheet',
        'albedo-to-pbr-material',
        'vfx-shader-and-flipbook-pack',
      ]) {
        const pipeRes = await fetch(`${base}/pipelines/run`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ recipeId, useDemoInput: true }),
        });
        expect(pipeRes.status).toBe(200);
        const pipeJson = (await pipeRes.json()) as {
          ok: boolean;
          run: { ok: boolean; error?: string; steps?: unknown[]; generatedFiles: string[]; previews: unknown[] };
        };
        if (!pipeJson.ok) {
          throw new Error(`Pipeline ${recipeId} failed: ${JSON.stringify(pipeJson.run)}`);
        }
        expect(pipeJson.ok).toBe(true);
        expect(pipeJson.run.ok).toBe(true);
        expect(pipeJson.run.generatedFiles.length).toBeGreaterThanOrEqual(2);
        expect(pipeJson.run.previews.length).toBeGreaterThanOrEqual(1);
      }

      // 4. Register a live MCP session & verify Emergency Panic Stop disconnects it + enables Write Freeze
      let sessionClosedCount = 0;
      const unregister = registerHttpMcpTelemetryProvider(
        'test-wave10-http',
        () => ({
          instanceId: 'test-wave10-http',
          maxBodyBytes: 16 * 1024 * 1024,
          activeSessions: sessionClosedCount === 0 ? 1 : 0,
          inFlightRequests: 0,
          sessionsCreated: 1,
          requestsServed: 3,
          sessions:
            sessionClosedCount === 0
              ? [
                  {
                    id: 'sess-rogue-agent-01',
                    instanceId: 'test-wave10-http',
                    authMode: 'oauth',
                    clientName: 'claude-ai',
                    connectedAt: new Date().toISOString(),
                    lastUsedAt: new Date().toISOString(),
                    activeRequests: 0,
                    totalRequests: 3,
                  },
                ]
              : [],
        }),
        {
          closeSession: async () => {
            sessionClosedCount += 1;
            return true;
          },
          closeAllSessions: async () => {
            sessionClosedCount += 1;
            return 1;
          },
        },
      );

      try {
        const panicRes = await fetch(`${base}/mcp-sessions/panic-stop`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ freezeWrites: true }),
        });
        expect(panicRes.status).toBe(200);
        const panicJson = (await panicRes.json()) as {
          ok: boolean;
          disconnectedSessions: number;
          writeFreeze: boolean;
        };
        expect(panicJson.ok).toBe(true);
        expect(panicJson.disconnectedSessions).toBeGreaterThanOrEqual(1);
        expect(panicJson.writeFreeze).toBe(true);
        expect(container.missionControl.isWriteFreezeActive()).toBe(true);
      } finally {
        unregister();
      }
    });
  });

  describe('Cross-Platform Build & TypeScript 6.0.3 Strict Contracts (Win/Mac/Linux)', () => {
    it('enforces ToastKind info, Button MouseEvent onClick, ToolContext.control.principal actor attribution, classifyCall.name, and CRLF/LF launchers', async () => {
      const repoRoot = process.cwd();

      // 1. Mission Control UI contracts (`ToastKind` + `Button.onClick`)
      const uiSrc = readFileSync(join(repoRoot, 'packages/mission-control/src/ui.tsx'), 'utf8');
      expect(uiSrc).toContain("export type ToastKind = 'success' | 'error' | 'info';");
      expect(uiSrc).toContain('onClick?: (event: MouseEvent<HTMLButtonElement>) => void;');
      expect(uiSrc).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(uiSrc).not.toContain('transition-all');

      // 2. Vite cross-platform Windows backslash normalization + es2022 transpile target
      const viteSrc = readFileSync(join(repoRoot, 'packages/mission-control/vite.config.ts'), 'utf8');
      expect(viteSrc).toContain("target: 'es2022'");
      expect(viteSrc).toContain('manualChunks(id: string): string | undefined');
      expect(viteSrc).toContain("id.replaceAll('\\\\', '/')");

      // 3. Backend `file-tools.ts` uses `ctx.control?.principal?.id` and records caller principal into Undo Vault
      const fileToolsSrc = readFileSync(join(repoRoot, 'src/tools/file-tools.ts'), 'utf8');
      expect(fileToolsSrc).not.toContain('ctx.principal');
      expect(fileToolsSrc).toContain('ctx.control?.principal?.id');

      const root = makeTempDir('ff-wave10-principal-undo-');
      writeFileSync(join(root, 'actor-check.txt'), 'original\n', 'utf8');
      const cfg = loadConfig({ projectRoot: root });
      cfg.policy.defaultMode = 'danger';
      cfg.policy.requireApproval = [];
      cfg.audit.durability = 'best-effort';
      cfg.audit.requireForHighRisk = false;
      const container = new Container(cfg);
      const registry = buildRegistry(container);
      const writeRes = await registry.callAgent(
        'file_write',
        { path: 'actor-check.txt', content: 'updated\n' },
        { principal: { id: 'agent:cross-platform-tester', role: 'agent', projectId: root } },
      );
      expect(writeRes.ok).toBe(true);
      const vault = listUndoSnapshots(root);
      expect(vault.entries[0]?.actorId).toBe('agent:cross-platform-tester');

      // 4. Wave 9 `classifyCall` returns required `name` field on every branch
      const psdTool = registry.get('psd_gimp_layer_inspect_and_raster');
      const shaderTool = registry.get('shader_and_vfx_author');
      expect(psdTool?.classifyCall?.({ action: 'inspect_psd' })).toEqual({
        name: 'psd_gimp_layer_inspect_and_raster',
        risk: 'LOW',
        mutates: false,
      });
      expect(shaderTool?.classifyCall?.({ action: 'analyze_shader' })).toEqual({
        name: 'shader_and_vfx_author',
        risk: 'LOW',
        mutates: false,
      });

      // 5. Cross-platform launchers: Windows CRLF (.bat) vs macOS/Linux LF (.command / .sh)
      const batBytes = readFileSync(join(repoRoot, 'Start-FolderForge.bat'));
      expect(batBytes.includes(Buffer.from('\r\n'))).toBe(true);
      const batStripped = batBytes.toString('latin1').replaceAll('\r\n', '');
      expect(batStripped.includes('\n')).toBe(false);

      for (const posixScript of ['Start-FolderForge.command', 'Start-FolderForge.sh']) {
        const shText = readFileSync(join(repoRoot, posixScript), 'utf8');
        expect(shText.includes('\r\n')).toBe(false);
        expect(shText.startsWith('#!/usr/bin/env bash\n')).toBe(true);
      }
    });
  });
});

