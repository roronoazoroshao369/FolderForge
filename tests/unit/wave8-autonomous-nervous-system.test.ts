import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import type { Server as HttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { AuditLog } from '../../src/audit/audit-log.js';
import {
  prepareCrossPlatformShellCommand,
  resolvePreferredShell,
} from '../../src/core/shell.js';
import type {
  ToolContext,
  ToolPrincipal,
} from '../../src/core/types.js';
import { startDashboard } from '../../src/dashboard/server.js';
import { DesktopController } from '../../src/desktop/desktop-controller.js';
import { healDoctorIssues } from '../../src/doctor/index.js';
import {
  CREATIVE_MCP_CATALOG,
  CREATIVE_MCP_CATEGORIES,
  UNIVERSAL_MCP_CATALOG,
  UNIVERSAL_MCP_CATEGORIES,
  publicMcpHubSnapshot,
  upsertMountedMcpPreset,
} from '../../src/plugins/creative-mcp-catalog.js';
import { PolicyEngine } from '../../src/policy/policy-engine.js';
import { loadConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import { deriveWebMcpCredentials } from '../../src/server/auth/builtin-oauth.js';
import {
  createMcpServer,
  GEMINI_MAX_ADVERTISED_TOOLS,
} from '../../src/server/mcp-server.js';
import { createModernMcpServer } from '../../src/server/protocol/modern-adapter.js';
import { startHttpTransport } from '../../src/server/transports/http.js';
import { buildGatewayTools } from '../../src/tools/adaptive-surface.js';
import {
  cancelAutonomyScheduleDirect,
  disposeAllAutonomySchedules,
  disposeAllBrainSqliteDbs,
  embodimentAudioAutonomyTools,
  getAutonomyDashboardSnapshot,
  rehydrateAutonomySchedules,
} from '../../src/tools/embodiment-audio-autonomy-tools.js';
import { buildRegistry } from '../../src/tools/index.js';
import { defineTool, ToolRegistry } from '../../src/tools/registry.js';
import { wave8EmbodiedOsTools } from '../../src/tools/wave8-embodied-os-tools.js';

const servers: HttpServer[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  disposeAllAutonomySchedules();
  disposeAllBrainSqliteDbs();
  await Promise.all(
    servers.splice(0).map(
      (srv) =>
        new Promise<void>((resolve) => {
          srv.close(() => resolve());
          srv.closeAllConnections?.();
        }),
    ),
  );
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function freePort(): Promise<number> {
  const srv = createNetServer();
  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', resolve);
  });
  const addr = srv.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind ephemeral port');
  }
  await new Promise<void>((resolve, reject) =>
    srv.close((err) => (err ? reject(err) : resolve())),
  );
  return addr.port;
}

function parseRpcPayload(text: string, contentType: string): Record<string, unknown> {
  if (contentType.includes('text/event-stream')) {
    const lines = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    return JSON.parse(lines.at(-1) ?? '{}') as Record<string, unknown>;
  }
  return JSON.parse(text) as Record<string, unknown>;
}

function buildZipWithCustomEntryName(entryName: string, content: Buffer): Buffer {
  const nameBuf = Buffer.from(entryName, 'utf8');
  let crc = 0xffffffff;
  for (const byte of content) {
    crc ^= byte;
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  crc = (crc ^ 0xffffffff) >>> 0;

  const localHeader = Buffer.alloc(30);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(0x0800, 6);
  localHeader.writeUInt16LE(0, 8);
  localHeader.writeUInt32LE(crc, 14);
  localHeader.writeUInt32LE(content.length, 18);
  localHeader.writeUInt32LE(content.length, 22);
  localHeader.writeUInt16LE(nameBuf.length, 26);

  const centralOffset = localHeader.length + nameBuf.length + content.length;
  const centralHeader = Buffer.alloc(46);
  centralHeader.writeUInt32LE(0x02014b50, 0);
  centralHeader.writeUInt16LE(20, 4);
  centralHeader.writeUInt16LE(20, 6);
  centralHeader.writeUInt16LE(0x0800, 8);
  centralHeader.writeUInt16LE(0, 10);
  centralHeader.writeUInt32LE(crc, 16);
  centralHeader.writeUInt32LE(content.length, 20);
  centralHeader.writeUInt32LE(content.length, 24);
  centralHeader.writeUInt16LE(nameBuf.length, 28);
  centralHeader.writeUInt32LE(0, 42);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(centralHeader.length + nameBuf.length, 12);
  eocd.writeUInt32LE(centralOffset, 16);

  const chunks: Buffer[] = [localHeader, nameBuf, content, centralHeader, nameBuf, eocd];
  return Buffer.concat(chunks);
}

describe('FolderForge Wave 8 — Autonomous Nervous System & Universal Hub', () => {
  describe('P0-1: Web AI Stale-Session Auto-Recovery, SSE Keepalive & /mcp/gemini Mounted Facade Priority', () => {
    it('emits SSE : keepalive comments on open streams and auto-recovers stale mcp-session-id on Web AI surfaces for read-only calls while rejecting mutating stale calls', async () => {
      const root = makeTempDir('ff-wave8-http-recover-');
      const config = loadConfig({ projectRoot: root });
      config.policy.defaultMode = 'danger';
      const policy = new PolicyEngine(config);
      const audit = new AuditLog(root, config.audit);
      const registry = new ToolRegistry({
        config,
        audit,
        policy,
        projectRoot: () => root,
      });

      registry.registerAll([
        defineTool({
          name: 'safe_ping_read',
          description: 'Read-only status check',
          group: 'workspace',
          mutates: false,
          risk: 'LOW',
          inputSchema: { type: 'object', properties: { msg: { type: 'string' } } },
          handler: async (args) => ({ ok: true, data: { echoed: args['msg'] ?? 'alive' } }),
        }),
        defineTool({
          name: 'mutating_file_op',
          description: 'Mutating file operation',
          group: 'file',
          mutates: true,
          risk: 'MEDIUM',
          inputSchema: { type: 'object', properties: {} },
          handler: async () => ({ ok: true, data: { written: true } }),
        }),
      ]);
      registry.registerAll(buildGatewayTools(registry));

      const canAutoRecoverToolCall = (toolName: string, args: Record<string, unknown>): boolean => {
        if (toolName === 'call_runtime_tool') {
          const inner = typeof args['name'] === 'string' ? args['name'] : '';
          const innerDef = registry.get(inner);
          return Boolean(innerDef && !innerDef.mutates && innerDef.risk === 'LOW');
        }
        const def = registry.get(toolName);
        return Boolean(def && !def.mutates && def.risk === 'LOW');
      };

      const port = await freePort();
      const token = 'wave8-session-recover-token';
      const derived = deriveWebMcpCredentials(token);
      const httpSrv = await startHttpTransport(
        (principal: ToolPrincipal, _guard, options) =>
          createMcpServer(registry, {
            name: 'ff-wave8',
            version: '3.2.4',
            principal,
            ...(options?.surfaceProfile ? { surfaceProfile: options.surfaceProfile } : {}),
          }),
        {
          host: '127.0.0.1',
          port,
          protocolMode: 'dual',
          modernServerFactory: (principal, _guard, options) =>
            createModernMcpServer(registry, {
              name: 'ff-wave8',
              version: '3.2.4',
              principal,
              ...(options?.surfaceProfile ? { surfaceProfile: options.surfaceProfile } : {}),
            }),
          authMode: 'token',
          token,
          sseKeepaliveMs: 40,
          canAutoRecoverToolCall,
        },
      );
      servers.push(httpSrv);
      const base = `http://127.0.0.1:${port}`;

      // 0. Verify SSE `: keepalive` comment frame on open GET stream!
      const sseAc = new AbortController();
      const sseGet = await fetch(`${base}/mcp/${derived.secretPathSegment}`, {
        method: 'GET',
        headers: { accept: 'text/event-stream' },
        signal: sseAc.signal,
      });
      expect(sseGet.status).toBe(200);
      const sseReader = sseGet.body!.getReader();
      const keepaliveChunk = new TextDecoder().decode((await sseReader.read()).value);
      expect(keepaliveChunk).toContain(': keepalive');
      sseAc.abort();

      // 1. Web AI Secret-Path with stale/expired Mcp-Session-Id auto-recovers tools/list!
      const staleListRes = await fetch(`${base}/mcp/gemini/${derived.secretPathSegment}`, {
        method: 'POST',
        headers: {
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          'mcp-session-id': 'expired-gemini-web-session-999',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/list', params: {} }),
      });
      expect(staleListRes.status).toBe(200);
      expect(staleListRes.headers.get('x-folderforge-session-recovered')).toBe('stateless-read');
      const listPayload = parseRpcPayload(
        await staleListRes.text(),
        staleListRes.headers.get('content-type') ?? '',
      );
      expect(Array.isArray((listPayload['result'] as { tools?: unknown[] })?.tools)).toBe(true);

      // 2. Web AI Secret-Path with stale session auto-recovers read-only call_runtime_tool!
      const staleReadCall = await fetch(`${base}/mcp/gemini/${derived.secretPathSegment}`, {
        method: 'POST',
        headers: {
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          'mcp-session-id': 'expired-gemini-web-session-999',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/call',
          params: {
            name: 'call_runtime_tool',
            arguments: { name: 'safe_ping_read', arguments: { msg: 'recovered-ok' } },
          },
        }),
      });
      expect(staleReadCall.status).toBe(200);
      const readPayload = parseRpcPayload(
        await staleReadCall.text(),
        staleReadCall.headers.get('content-type') ?? '',
      );
      expect(JSON.stringify(readPayload['result'])).toContain('recovered-ok');

      // 3. Mutating tools/call with stale Mcp-Session-Id MUST still return strict 404 Session not found!
      const staleMutateCall = await fetch(`${base}/mcp/gemini/${derived.secretPathSegment}`, {
        method: 'POST',
        headers: {
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          'mcp-session-id': 'expired-gemini-web-session-999',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 12,
          method: 'tools/call',
          params: { name: 'mutating_file_op', arguments: {} },
        }),
      });
      expect(staleMutateCall.status).toBe(404);

      // 4. Standard local /mcp with raw Bearer token keeps strict MCP spec 404 on unknown session
      const localBearerStale = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          'mcp-session-id': 'unknown-desktop-session',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 13, method: 'tools/list', params: {} }),
      });
      expect(localBearerStale.status).toBe(404);
    });

    it('prioritizes mounted Child MCP Facade tools (*__list_tools, *__call_tool) ahead of secondary native tools on /mcp/gemini (<= 85 cap)', async () => {
      const root = makeTempDir('ff-wave8-facade-priority-');
      const config = loadConfig({ projectRoot: root });
      const container = new Container(config);
      const registry = buildRegistry(container);

      const facadeNames: string[] = [];
      for (let i = 1; i <= 10; i++) {
        const prefix = `hub_server_${String(i).padStart(2, '0')}`;
        for (const suffix of ['list_tools', 'call_tool']) {
          const name = `${prefix}__${suffix}`;
          facadeNames.push(name);
          registry.register(
            defineTool({
              name,
              description: `Facade ${suffix} for ${prefix}`,
              group: 'plugin',
              mutates: suffix === 'call_tool',
              risk: suffix === 'call_tool' ? 'MEDIUM' : 'LOW',
              inputSchema: { type: 'object', properties: {} },
              handler: async () => ({ ok: true, data: {} }),
            }),
          );
        }
      }

      const port = await freePort();
      const token = 'wave8-facade-priority-tok';
      const derived = deriveWebMcpCredentials(token);
      const httpSrv = await startHttpTransport(
        (principal: ToolPrincipal, _guard, options) =>
          createMcpServer(registry, {
            name: 'ff-wave8-gemini',
            version: '3.2.4',
            principal,
            ...(options?.surfaceProfile ? { surfaceProfile: options.surfaceProfile } : {}),
          }),
        {
          host: '127.0.0.1',
          port,
          protocolMode: 'legacy',
          authMode: 'token',
          token,
        },
      );
      servers.push(httpSrv);

      const res = await fetch(`http://127.0.0.1:${port}/mcp/gemini/${derived.secretPathSegment}`, {
        method: 'POST',
        headers: {
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      expect(res.status).toBe(200);
      const payload = parseRpcPayload(await res.text(), res.headers.get('content-type') ?? '');
      const tools = (payload['result'] as { tools: Array<{ name: string }> }).tools;

      expect(tools.length).toBe(GEMINI_MAX_ADVERTISED_TOOLS);
      const names = new Set(tools.map((t) => t.name));
      expect(names.has('mcp_tool_search')).toBe(true);
      expect(names.has('call_runtime_tool')).toBe(true);
      expect(names.has('archive_bundle')).toBe(true);
      expect(names.has('desktop_ground_and_act')).toBe(true);
      for (const facadeTool of facadeNames) {
        expect(names.has(facadeTool), `Expected mounted facade ${facadeTool} on /mcp/gemini`).toBe(
          true,
        );
      }
    });
  });

  describe('P0-2: Autonomy Reflex Rehydration, Cross-Shell Windows UTF-8, archive_bundle & desktop_ground_and_act', () => {
    it('persists autonomy_schedule timers & watchers and rehydrates them cleanly across simulated restarts', async () => {
      const root = makeTempDir('ff-wave8-autonomy-');
      const config = loadConfig({ projectRoot: root });
      const container = new Container(config);
      const tools = embodimentAudioAutonomyTools();
      const scheduleTool = tools.find((t) => t.name === 'autonomy_schedule');
      expect(scheduleTool).toBeDefined();

      const ctx: ToolContext = {
        config,
        projectRoot: root,
        container,
      };

      const createRes = await scheduleTool!.handler(
        {
          action: 'create_timer',
          name: 'heartbeat-reflex',
          intervalSec: 10,
          noteOrCommandHint: 'Check build artifacts',
          notifyDesktop: false,
        },
        ctx,
      );
      expect(createRes.ok).toBe(true);
      const createdId = (createRes.data as { schedule: { id: string } }).schedule.id;

      // Simulate process shutdown (disposes in-memory timers, leaves .folderforge/autonomy-schedules.json)
      expect(disposeAllAutonomySchedules()).toBeGreaterThanOrEqual(1);
      expect(getAutonomyDashboardSnapshot(root).schedules.some((s) => s.activeInMemory)).toBe(
        false,
      );

      // Simulate server restart rehydration
      const rehydrated = rehydrateAutonomySchedules(root);
      expect(rehydrated.rehydratedCount).toBe(1);

      const snap = getAutonomyDashboardSnapshot(root);
      const found = snap.schedules.find((s) => s.id === createdId);
      expect(found?.activeInMemory).toBe(true);

      // Direct dashboard cancellation marks schedule disabled & removes active timer
      expect(cancelAutonomyScheduleDirect(root, createdId).ok).toBe(true);
      expect(
        getAutonomyDashboardSnapshot(root).schedules.filter((s) => s.enabled),
      ).toHaveLength(0);
    });

    it('normalizes PowerShell UTF-8 encoding and .cmd shims on win32 and supports detachedBackground in shell_exec', async () => {
      const normalized = prepareCrossPlatformShellCommand(
        'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
        'npm run build && npx tsc --noEmit',
        'win32',
      );
      expect(normalized).toContain('[System.Text.Encoding]::UTF8');
      expect(normalized).toContain('npm.cmd run build');
      expect(normalized).toContain('npx.cmd tsc --noEmit');

      expect(prepareCrossPlatformShellCommand('/bin/bash', 'npm test', 'linux')).toBe('npm test');
      expect(resolvePreferredShell('bash', '/bin/sh', 'linux')).toContain('bash');

      const root = makeTempDir('ff-wave8-detached-shell-');
      const config = loadConfig({ projectRoot: root });
      config.policy.defaultMode = 'danger';
      config.terminal.sandbox.requireInDanger = false;
      const container = new Container(config);
      const registry = buildRegistry(container);
      const res = await registry.callAgent(
        'shell_exec',
        {
          command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 80)"`,
          shellKind: 'bash',
          detachedBackground: true,
        },
        { principal: { id: 'agent:test', role: 'agent' } },
      );
      expect(res.ok).toBe(true);
      const out = res.data as { exitCode: number; stdout: string };
      expect(out.exitCode).toBe(0);
      const detachedMeta = JSON.parse(out.stdout) as { detached: boolean; sessionId: string };
      expect(detachedMeta.detached).toBe(true);
      expect(typeof detachedMeta.sessionId).toBe('string');
      await container.processes.stop(detachedMeta.sessionId);
    });

    it('executes archive_bundle zip/targz pack+unpack, rejects Zip-Slip traversal, and performs SHA-256 chunked staging roundtrip', async () => {
      const root = makeTempDir('ff-wave8-archive-');
      const config = loadConfig({ projectRoot: root });
      config.policy.defaultMode = 'danger';
      const container = new Container(config);
      const archiveTool = wave8EmbodiedOsTools().find((t) => t.name === 'archive_bundle')!;
      const ctx: ToolContext = {
        config,
        projectRoot: root,
        container,
      };

      mkdirSync(join(root, 'src-pkg', 'nested'), { recursive: true });
      writeFileSync(join(root, 'src-pkg', 'hello.txt'), 'Xin chào FolderForge Wave 8!', 'utf8');
      writeFileSync(join(root, 'src-pkg', 'nested', 'data.json'), '{"wave":8}', 'utf8');

      // 1. zip_pack -> list_entries -> zip_unpack
      const zipPack = await archiveTool.handler(
        {
          action: 'zip_pack',
          sourcePaths: ['src-pkg'],
          archivePath: 'out/bundle.zip',
        },
        ctx,
      );
      expect(zipPack.ok).toBe(true);

      const listZip = await archiveTool.handler(
        { action: 'list_entries', archivePath: 'out/bundle.zip' },
        ctx,
      );
      expect(listZip.ok).toBe(true);
      const listedEntries = (listZip.data as { entryCount: number; entries: Array<{ name: string }> });
      expect(listedEntries.entryCount).toBe(2);

      const zipUnpack = await archiveTool.handler(
        { action: 'zip_unpack', archivePath: 'out/bundle.zip', destDir: 'unpacked-zip' },
        ctx,
      );
      expect(zipUnpack.ok).toBe(true);
      const helloEntry = listedEntries.entries.find((e) => e.name.endsWith('hello.txt'))!;
      expect(readFileSync(join(root, 'unpacked-zip', helloEntry.name), 'utf8')).toBe(
        'Xin chào FolderForge Wave 8!',
      );

      // 2. Zip-Slip defense: archive containing "../evil.txt" MUST be rejected!
      const evilZipPath = join(root, 'out', 'evil-slip.zip');
      writeFileSync(
        evilZipPath,
        buildZipWithCustomEntryName('../../evil-escape.txt', Buffer.from('pwned', 'utf8')),
      );
      const evilUnpack = await archiveTool.handler(
        { action: 'zip_unpack', archivePath: 'out/evil-slip.zip', destDir: 'unpacked-evil' },
        ctx,
      );
      expect(evilUnpack.ok).toBe(false);
      expect(JSON.stringify(evilUnpack)).toMatch(/traversal|unsafe|escape|\.\./i);

      // 2b. Windows NTFS Alternate Data Stream ("note.txt:payload") & reserved device ("NUL.txt") MUST be rejected!
      writeFileSync(
        join(root, 'out', 'ads-slip.zip'),
        buildZipWithCustomEntryName('note.txt:Zone.Identifier', Buffer.from('ads', 'utf8')),
      );
      const adsUnpack = await archiveTool.handler(
        { action: 'zip_unpack', archivePath: 'out/ads-slip.zip', destDir: 'unpacked-ads' },
        ctx,
      );
      expect(adsUnpack.ok).toBe(false);

      writeFileSync(
        join(root, 'out', 'nul-device.zip'),
        buildZipWithCustomEntryName('sub/NUL.txt', Buffer.from('dev', 'utf8')),
      );
      const devUnpack = await archiveTool.handler(
        { action: 'zip_unpack', archivePath: 'out/nul-device.zip', destDir: 'unpacked-dev' },
        ctx,
      );
      expect(devUnpack.ok).toBe(false);

      // 3. targz_pack -> targz_unpack roundtrip
      const tgzPack = await archiveTool.handler(
        {
          action: 'targz_pack',
          sourcePaths: ['src-pkg'],
          archivePath: 'out/bundle.tar.gz',
        },
        ctx,
      );
      expect(tgzPack.ok).toBe(true);
      const tgzUnpack = await archiveTool.handler(
        { action: 'targz_unpack', archivePath: 'out/bundle.tar.gz', destDir: 'unpacked-tgz' },
        ctx,
      );
      expect(tgzUnpack.ok).toBe(true);
      const jsonEntry = listedEntries.entries.find((e) => e.name.endsWith('data.json'))!;
      expect(readFileSync(join(root, 'unpacked-tgz', jsonEntry.name), 'utf8')).toBe('{"wave":8}');

      // 4. WAF-safe base64 chunk staging + SHA-256 verification + read_chunk_base64
      const fullPayload = Buffer.from('ChunkZeroPayload::ChunkOnePayload::Wave8Verified', 'utf8');
      const expectedSha = createHash('sha256').update(fullPayload).digest('hex');
      const half = Math.floor(fullPayload.length / 2);
      const part0 = fullPayload.subarray(0, half).toString('base64');
      const part1 = fullPayload.subarray(half).toString('base64');

      const s0 = await archiveTool.handler(
        {
          action: 'stage_chunk_write',
          targetPath: 'staged/assembled.bin',
          chunkIndex: 0,
          totalChunks: 2,
          chunkBase64: part0,
        },
        ctx,
      );
      expect(s0.ok).toBe(true);

      const s1 = await archiveTool.handler(
        {
          action: 'stage_chunk_write',
          targetPath: 'staged/assembled.bin',
          chunkIndex: 1,
          totalChunks: 2,
          chunkBase64: part1,
          expectedSha256: expectedSha,
        },
        ctx,
      );
      expect(s1.ok).toBe(true);
      expect(readFileSync(join(root, 'staged', 'assembled.bin')).equals(fullPayload)).toBe(true);

      const sliceRead = await archiveTool.handler(
        {
          action: 'read_chunk_base64',
          sourcePath: 'staged/assembled.bin',
          offsetBytes: 0,
          maxChunkBytes: 16,
        },
        ctx,
      );
      expect(sliceRead.ok).toBe(true);
      const sliceData = sliceRead.data as { chunkBase64: string; eof: boolean; sha256: string };
      expect(sliceData.eof).toBe(false);
      expect(sliceData.sha256).toBe(expectedSha);
      expect(Buffer.from(sliceData.chunkBase64, 'base64').toString('utf8')).toBe(
        fullPayload.subarray(0, 16).toString('utf8'),
      );
    });

    it('grounds UI elements with Vietnamese diacritic-insensitive matching, 2x HiDPI scaling, and OCR fallback in desktop_ground_and_act', async () => {
      const root = makeTempDir('ff-wave8-desktop-ground-');
      const config = loadConfig({ projectRoot: root });
      config.policy.defaultMode = 'danger';
      const container = new Container(config);

      const recordedActions: Array<Record<string, unknown>> = [];
      const mockDesktop = {
        inspectAccessibilityTree: async () => ({
          backend: 'uia-mock',
          root: {
            id: 'win-main',
            role: 'Window',
            name: 'Cài đặt Hệ thống',
            bounds: { x: 0, y: 0, width: 800, height: 600 },
            children: [
              {
                role: 'Button',
                name: 'Phê duyệt nhanh',
                bounds: { x: 100, y: 200, width: 120, height: 40 },
                children: [],
              },
              {
                role: 'Edit',
                name: 'Ô tìm kiếm công cụ',
                bounds: { x: 300, y: 80, width: 200, height: 30 },
                children: [],
              },
            ],
          },
        }),
        captureScreenshot: async () => {
          const png = Buffer.alloc(33);
          Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(png, 0);
          png.writeUInt32BE(13, 8);
          png.write('IHDR', 12, 'ascii');
          png.writeUInt32BE(1600, 16);
          png.writeUInt32BE(1200, 20);
          return { png, width: 1600, height: 1200, backend: 'mock' };
        },
        sendInput: async (action: Record<string, unknown>) => {
          recordedActions.push(action);
        },
      } as unknown as DesktopController;

      const groundTool = wave8EmbodiedOsTools({
        desktopController: mockDesktop,
        ocrFallbackFn: async () => [
          { text: 'Nút Canvas Đồ Họa', x: 500, y: 400, width: 100, height: 50, confidence: 0.96 },
        ],
      }).find((t) => t.name === 'desktop_ground_and_act')!;

      const ctx: ToolContext = {
        config,
        projectRoot: root,
        container,
      };

      // 1. Diacritic-insensitive Accessibility match ("phe duyet nhanh" -> "Phê duyệt nhanh")
      // Logical center (160, 220) is preserved without double-dividing on 2.0x Retina!
      const clickRes = await groundTool.handler(
        {
          mode: 'click_target',
          windowId: 'win-main',
          targetQuery: 'phe duyet nhanh',
          targetRole: 'button',
        },
        ctx,
      );
      expect(clickRes.ok).toBe(true);
      expect(recordedActions).toHaveLength(1);
      expect(recordedActions[0]?.['x']).toBe(160);
      expect(recordedActions[0]?.['y']).toBe(220);

      // 2. Fallback to OCR physical pixel box (center 550, 425) -> divided by 2.0x HiDPI -> (275, 213)!
      recordedActions.length = 0;
      const ocrClickRes = await groundTool.handler(
        { mode: 'click_target', windowId: 'win-main', targetQuery: 'nut canvas do hoa' },
        ctx,
      );
      expect(ocrClickRes.ok).toBe(true);
      expect(JSON.stringify(ocrClickRes.data)).toContain('ocr');
      expect(recordedActions).toHaveLength(1);
      expect(recordedActions[0]?.['x']).toBe(275);
      expect(recordedActions[0]?.['y']).toBe(213);

      // 3. type_into_target clicks grounded input and types text + Return
      recordedActions.length = 0;
      const typeRes = await groundTool.handler(
        {
          mode: 'type_into_target',
          targetQuery: 'tim kiem cong cu',
          textToType: 'archive_bundle',
          pressEnterAfterType: true,
        },
        ctx,
      );
      expect(typeRes.ok).toBe(true);
      expect(recordedActions).toHaveLength(3);
      expect(JSON.stringify(recordedActions)).toContain('archive_bundle');
    });
  });

  describe('P1-5 & P1-6: 64-Preset Universal MCP Hub & Self-Healing Doctor', () => {
    it('preserves 16 Creative presets by default while exposing all 64 Universal presets across 12 categories with ?universal=1 and redacting embedded URI passwords', () => {
      expect(CREATIVE_MCP_CATEGORIES).toHaveLength(4);
      expect(CREATIVE_MCP_CATALOG).toHaveLength(16);
      expect(UNIVERSAL_MCP_CATEGORIES).toHaveLength(12);
      expect(UNIVERSAL_MCP_CATALOG).toHaveLength(64);

      const root = makeTempDir('ff-wave8-universal-hub-');
      upsertMountedMcpPreset(root, {
        presetId: 'postgres-supabase-mcp',
        env: {
          DATABASE_URL: 'postgresql://postgres:super_secret_pw_9876@db.example.com:5432/app',
          UPSTREAM_MCP_URL: '  https://relay.example.com/mcp/k_secret_path_778899  ',
          HASH_AUTH_URL: 'https://auth.example.com/cb#access_token=ffoa_hash_secret_112233',
          QUERY_VAL_URL: 'https://api.example.com/v1?u=sk-live-secret-query-445566',
        },
      });

      const legacySnap = publicMcpHubSnapshot(root);
      expect(legacySnap.summary.totalPresets).toBe(16);

      const universalSnap = publicMcpHubSnapshot(root, [], undefined, { includeUniversal: true });
      expect(universalSnap.summary.totalPresets).toBe(64);
      expect(universalSnap.presets).toHaveLength(64);
      const serialized = JSON.stringify(universalSnap);
      expect(serialized).not.toContain('super_secret_pw_9876');
      expect(serialized).not.toContain('k_secret_path_778899');
      expect(serialized).not.toContain('ffoa_hash_secret_112233');
      expect(serialized).not.toContain('sk-live-secret-query-445566');
    });

    it('heals orphaned .lock files, hardens 0700/0600 state permissions, and reconciles OS-Root allowedDirectories', async () => {
      const root = makeTempDir('ff-wave8-doctor-heal-');
      const stateDir = join(root, '.folderforge');
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(
        join(stateDir, 'config.yaml'),
        `workspace:\n  allowedDirectories:\n    - ${JSON.stringify(root)}\n`,
        'utf8',
      );

      const orphanLock = join(stateDir, 'orphan.lock');
      writeFileSync(orphanLock, JSON.stringify({ pid: 99999999 }), 'utf8');
      const past = new Date(Date.now() - 3600_000);
      utimesSync(orphanLock, past, past);

      const secretFile = join(stateDir, 'quickstart-auth.json');
      writeFileSync(secretFile, '{"token":"sec"}', 'utf8');
      if (process.platform !== 'win32') {
        chmodSync(stateDir, 0o755);
        chmodSync(secretFile, 0o644);
      }

      const reconciledRoots: string[] = [];
      const healReport = await healDoctorIssues({
        projectRoot: root,
        reconcileOsRoot: true,
        onReconcileAllowedDirs: (roots) => reconciledRoots.push(...roots),
      });

      expect(healReport.healedCount).toBeGreaterThanOrEqual(2);
      expect(existsSync(orphanLock)).toBe(false);
      if (process.platform !== 'win32') {
        expect(statSync(stateDir).mode & 0o777).toBe(0o700);
        expect(statSync(secretFile).mode & 0o777).toBe(0o600);
      }
      expect(healReport.osRoots.length).toBeGreaterThanOrEqual(1);
      expect(reconciledRoots.length).toBeGreaterThanOrEqual(1);
    });
  });

  describe('P0-3, P1-4, P1-6, P2-7: Dashboard Wave 8 Endpoints (SSE /events, Quick-Approve HMAC, /tools/invoke, /brain/memories, /autonomy/schedules)', () => {
    it('serves live SSE /events, governed /tools/invoke, CSRF-safe one-time /approvals/quick/:token, /brain/memories, and /autonomy/schedules', async () => {
      const root = makeTempDir('ff-wave8-dashboard-e2e-');
      const config = loadConfig({ projectRoot: root });
      config.policy.defaultMode = 'safe';
      const container = new Container(config);
      const registry = buildRegistry(container);

      const port = await freePort();
      const dashToken = 'wave8-dash-admin-secret';
      const dashSrv = startDashboard(container, registry, {
        host: '127.0.0.1',
        port,
        token: dashToken,
      });
      servers.push(dashSrv);
      await new Promise<void>((resolve) => {
        if (dashSrv.listening) resolve();
        else dashSrv.once('listening', () => resolve());
      });

      const base = `http://127.0.0.1:${port}`;
      const authHeaders = {
        authorization: `Bearer ${dashToken}`,
        'content-type': 'application/json',
      };

      // 1. Open GET /events SSE stream and verify initial snapshot + live audit push
      const sseAbort = new AbortController();
      const sseRes = await fetch(`${base}/events`, {
        headers: { authorization: `Bearer ${dashToken}`, accept: 'text/event-stream' },
        signal: sseAbort.signal,
      });
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
      const reader = sseRes.body!.getReader();
      const firstChunk = new TextDecoder().decode((await reader.read()).value);
      expect(firstChunk).toContain('event: snapshot');

      // 2. Invoke LOW-risk read tool via POST /tools/invoke
      const lowInvoke = await fetch(`${base}/tools/invoke`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          name: 'mcp_tool_search',
          args: { query: 'archive zip' },
        }),
      });
      expect(lowInvoke.status).toBe(200);
      const lowBody = (await lowInvoke.json()) as {
        ok: boolean;
        status: string;
        result: Record<string, unknown>;
      };
      expect(lowBody.ok).toBe(true);
      expect(lowBody.status).toBe('ok');
      expect(lowBody.result).toBeDefined();

      // Read live audit event pushed over SSE!
      let combinedSse = '';
      for (let i = 0; i < 4; i++) {
        const piece = new TextDecoder().decode((await reader.read()).value);
        combinedSse += piece;
        if (combinedSse.includes('mcp_tool_search')) break;
      }
      expect(combinedSse).toContain('mcp_tool_search');
      sseAbort.abort();

      // 3. Trigger a HIGH-risk pending approval via governed POST /tools/invoke & test CSRF-safe Mobile Quick-Approval!
      container.policy.setMode('dev');
      const highInvoke = await fetch(`${base}/tools/invoke`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          name: 'shell_exec',
          args: { command: 'node migrate.mjs --secret=sk-should-be-redacted-123456' },
        }),
      });
      expect(highInvoke.status).toBe(200);
      const highBody = (await highInvoke.json()) as {
        ok: boolean;
        status: string;
        approvalRequired: boolean;
        approvalId?: string;
      };
      expect(highBody.approvalRequired).toBe(true);
      expect(highBody.status).toBe('awaiting_approval');
      expect(typeof highBody.approvalId).toBe('string');
      const pendingId = highBody.approvalId!;

      const approvalsRes = await fetch(`${base}/approvals`, { headers: authHeaders });
      expect(approvalsRes.status).toBe(200);
      const approvalsJson = (await approvalsRes.json()) as {
        pending: Array<{
          id: string;
          quickDecisionPath?: string;
          args?: Record<string, unknown>;
        }>;
      };
      const listed = approvalsJson.pending.find((item) => item.id === pendingId);
      expect(listed).toBeDefined();
      expect(listed?.quickDecisionPath).toMatch(/^\/approvals\/quick\//);
      expect(JSON.stringify(listed?.args)).not.toContain('sk-should-be-redacted-123456');

      // GET /approvals/quick/:token MUST NOT mutate state (CSRF-safe preview card + strict anti-clickjacking/no-referrer headers!)
      const quickGet = await fetch(`${base}${listed!.quickDecisionPath!}`);
      expect(quickGet.status).toBe(200);
      expect(quickGet.headers.get('x-frame-options')).toBe('DENY');
      expect(quickGet.headers.get('referrer-policy')).toBe('no-referrer');
      expect(quickGet.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
      const quickHtml = await quickGet.text();
      expect(quickHtml).toContain('shell_exec');
      expect(container.policy.approvals.get(pendingId)?.state).toBe('pending');

      // Cross-site form POST (Sec-Fetch-Site: cross-site) MUST be blocked with 403!
      const csrfAttempt = await fetch(`${base}${listed!.quickDecisionPath!}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'sec-fetch-site': 'cross-site',
          accept: 'application/json',
        },
        body: 'decision=approve_session',
      });
      expect(csrfAttempt.status).toBe(403);
      expect(container.policy.approvals.get(pendingId)?.state).toBe('pending');

      // Legitimate same-origin POST /approvals/quick/:token approves with session scope and invalidates replay!
      const quickPost = await fetch(`${base}${listed!.quickDecisionPath!}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: 'decision=approve&scope=session',
      });
      expect(quickPost.status).toBe(200);
      expect(container.policy.approvals.get(pendingId)?.state).toBe('approved');

      // Replay of consumed one-time token MUST fail!
      const quickReplay = await fetch(`${base}${listed!.quickDecisionPath!}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: 'decision=deny',
      });
      expect(quickReplay.status).toBeGreaterThanOrEqual(400);
      expect(container.policy.approvals.get(pendingId)?.state).toBe('approved');

      // 4. Semantic Brain API (/brain/memories POST -> GET -> DELETE)
      const saveMem = await fetch(`${base}/brain/memories`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          key: 'wave8-arch-rule',
          content: 'Luôn ưu tiên Facade MCP trên cổng /mcp/gemini để giữ <= 85 tools.',
          tags: ['wave8', 'gemini'],
        }),
      });
      expect(saveMem.status).toBe(200);

      const listMem = await fetch(`${base}/brain/memories?query=Facade`, {
        headers: authHeaders,
      });
      expect(listMem.status).toBe(200);
      const memJson = JSON.stringify(await listMem.json());
      expect(memJson).toContain('wave8-arch-rule');

      const delMem = await fetch(`${base}/brain/memories/wave8-arch-rule`, {
        method: 'DELETE',
        headers: authHeaders,
      });
      expect(delMem.status).toBe(200);

      // 5. Autonomy Schedules API (/autonomy/schedules POST -> GET -> DELETE) + /mcp-hub/catalog?universal=1
      const createSched = await fetch(`${base}/autonomy/schedules`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          action: 'create_timer',
          name: 'ui-reflex-timer',
          intervalSec: 30,
          noteOrCommandHint: 'Inspect workspace health',
          notifyDesktop: false,
        }),
      });
      expect(createSched.status).toBe(200);
      const getScheds = await fetch(`${base}/autonomy/schedules`, { headers: authHeaders });
      expect(getScheds.status).toBe(200);
      const schedSnap = (await getScheds.json()) as { schedules: Array<{ id: string; name: string }> };
      const createdSched = schedSnap.schedules.find((s) => s.name === 'ui-reflex-timer');
      expect(createdSched).toBeDefined();

      const delSched = await fetch(
        `${base}/autonomy/schedules/${encodeURIComponent(createdSched!.id)}`,
        {
          method: 'DELETE',
          headers: authHeaders,
        },
      );
      expect(delSched.status).toBe(200);

      const universalRes = await fetch(`${base}/mcp-hub/catalog?universal=1`, {
        headers: authHeaders,
      });
      expect(universalRes.status).toBe(200);
      const universalJson = (await universalRes.json()) as { summary: { totalPresets: number } };
      expect(universalJson.summary.totalPresets).toBe(64);
    });

    it('enforces TypeScript 6.0.3 strict build contracts across Mission Control UI and backend module exports', () => {
      const candidateRoot = join(import.meta.dirname, '..', '..');
      const repoRoot = existsSync(join(candidateRoot, 'package.json')) ? candidateRoot : process.cwd();
      const uiSrc = readFileSync(join(repoRoot, 'packages', 'mission-control', 'src', 'ui.tsx'), 'utf8');
      expect(uiSrc).toMatch(/export\s+function\s+Code\([^)]*title\?:\s*string/);
      expect(uiSrc).toContain('break-words');

      const launcherSrc = readFileSync(
        join(repoRoot, 'packages', 'mission-control', 'src', 'OneClickMcpLauncher.tsx'),
        'utf8',
      );
      expect(launcherSrc).not.toContain('CallableApi & ObjectMethodApi');
      expect(launcherSrc).not.toContain('CallableToast & ObjectToast');

      const capSrc = readFileSync(join(repoRoot, 'src', 'doctor', 'capability-manifest.ts'), 'utf8');
      expect(capSrc).toContain('export type CapabilityEntry = HostCapabilityEntry;');

      const auditEventsSrc = readFileSync(join(repoRoot, 'src', 'audit', 'event-types.ts'), 'utf8');
      expect(auditEventsSrc).toContain('"mcp_web_bridge_materialized"');
      expect(auditEventsSrc).toContain('"mcp_client_auto_install"');

      const installerSrc = readFileSync(join(repoRoot, 'src', 'setup', 'mcp-client-installer.ts'), 'utf8');
      expect(installerSrc).not.toContain('path.PlatformPath');

      const wave8ToolsSrc = readFileSync(join(repoRoot, 'src', 'tools', 'wave8-embodied-os-tools.ts'), 'utf8');
      expect(wave8ToolsSrc).not.toContain('ReturnType<typeof lstatSync>');

      const workflowSrc = readFileSync(join(repoRoot, 'src', 'workflows', 'workflow-manager.ts'), 'utf8');
      expect(workflowSrc).toContain("block.kind === 'audio'");

      const catalogSrc = readFileSync(join(repoRoot, 'src', 'plugins', 'creative-mcp-catalog.ts'), 'utf8');
      expect(catalogSrc).toContain('readonly spawnError?: string | undefined');
    });
  });
});
