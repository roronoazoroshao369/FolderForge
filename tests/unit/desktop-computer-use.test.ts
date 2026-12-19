import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ArtifactStore } from '../../src/artifacts/artifact-store.js';
import type { FolderForgeConfig, ToolContext, ToolPrincipal } from '../../src/core/types.js';
import {
  DesktopController,
  type ExecFileBufferOptions,
  type ExecFileBufferResult,
} from '../../src/desktop/desktop-controller.js';
import { VirtualDisplayPool } from '../../src/desktop/display-pool.js';
import { ScopedCapabilityBroker } from '../../src/operator/capability-broker.js';
import { SecretPolicy } from '../../src/policy/secret-policy.js';
import {
  DESKTOP_FROZEN_TOOLS,
  DESKTOP_TOOL_METADATA,
  desktopTools,
} from '../../src/tools/desktop-tools.js';

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]!;
    for (let bit = 0; bit < 8; bit += 1) {
      const mask = -(crc & 1);
      crc = (crc >>> 1) ^ (0xedb88320 & mask);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.byteLength, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

/** Build a genuine non-interlaced 1x1 RGBA PNG accepted by strictScreenshotPngDimensions + pngjs. */
function buildValid1x1Png(): Buffer {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0); // width = 1
  ihdr.writeUInt32BE(1, 4); // height = 1
  ihdr[8] = 8; // bit depth = 8
  ihdr[9] = 6; // color type = RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace = 0 (non-interlaced)
  const rawScanline = Buffer.from([0, 34, 139, 34, 255]); // filter byte 0 + 1 RGBA pixel
  const idat = deflateSync(rawScanline);
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function makeToolContext(
  projectRoot: string,
  container: Record<string, unknown>,
  principal: ToolPrincipal = { id: 'agent:alpha', role: 'agent' },
): ToolContext {
  return {
    config: {} as FolderForgeConfig,
    projectRoot,
    control: { principal },
    container,
  };
}

describe('Wave 3 Desktop Computer-Use & VirtualDisplayPool', () => {
  let tempRoot: string;

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'ff-desktop-test-'));
  });

  afterEach(() => {
    rmSync(tempRoot, { recursive: true, force: true });
  });

  describe('VirtualDisplayPool', () => {
    it('allocates isolated :100 and :101 Xvfb displays for concurrent principals with 0o600 cookies', async () => {
      let nextPid = 4100;
      const spawnedCalls: Array<{ cmd: string; args: readonly string[] }> = [];
      const killedPids: number[] = [];
      let clockMs = Date.parse('2026-12-19T10:00:00.000Z');

      const pool = new VirtualDisplayPool({
        platform: 'linux',
        baseTmpDir: tempRoot,
        now: () => clockMs,
        whichBinary: (name) => (name === 'Xvfb' ? '/usr/bin/Xvfb' : null),
        spawnProcess: (cmd, args) => {
          spawnedCalls.push({ cmd, args });
          nextPid += 1;
          return {
            pid: nextPid,
            exitCode: null,
            killed: false,
            unref: () => undefined,
          };
        },
        killProcess: (pid) => {
          killedPids.push(pid);
        },
      });

      const [leaseA, leaseB] = await Promise.all([
        pool.allocate({ ownerId: 'agent:alpha', width: 1280, height: 720, ttlMs: 60_000 }),
        pool.allocate({ ownerId: 'agent:beta', width: 1920, height: 1080, ttlMs: 60_000 }),
      ]);

      expect(leaseA.display).toBe(':100');
      expect(leaseB.display).toBe(':101');
      expect(leaseA.kind).toBe('xvfb');
      expect(leaseB.kind).toBe('xvfb');
      expect(leaseA.runtimeDir).not.toBe(leaseB.runtimeDir);
      expect(leaseA.env.DISPLAY).toBe(':100');
      expect(leaseB.env.DISPLAY).toBe(':101');
      expect(leaseA.env.XAUTHORITY).toBeDefined();

      if (process.platform !== 'win32') {
        const cookieStat = statSync(leaseA.env.XAUTHORITY!);
        expect(cookieStat.mode & 0o777).toBe(0o600);
      }

      expect(spawnedCalls).toHaveLength(2);
      expect(spawnedCalls[0]?.args).toContain('-nolisten');
      expect(spawnedCalls[0]?.args).toContain('tcp');
      expect(spawnedCalls[0]?.args).toContain('-auth');

      expect(pool.list()).toHaveLength(2);
      expect(pool.list('agent:alpha')).toHaveLength(1);

      // Cross-principal release is forbidden
      await expect(pool.release(leaseA.id, 'agent:beta')).rejects.toThrow(/owned by/i);

      // Owner release cleans up runtimeDir and kills Xvfb PID
      const released = await pool.release(leaseA.id, 'agent:alpha');
      expect(released).toBe(true);
      expect(killedPids).toContain(leaseA.pid);
      expect(existsSync(leaseA.runtimeDir)).toBe(false);

      // Advance clock past TTL to verify pruneExpired()
      clockMs += 61_000;
      const pruned = await pool.pruneExpired();
      expect(pruned).toBe(1);
      expect(pool.list()).toHaveLength(0);

      await pool.closeAll();
    });

    it('enforces single-seat mutual exclusion lock on macOS and Windows native displays', async () => {
      for (const platform of ['darwin', 'win32'] as const) {
        const pool = new VirtualDisplayPool({
          platform,
          baseTmpDir: tempRoot,
        });

        const firstLease = await pool.allocate({ ownerId: 'agent:alpha', ttlMs: 30_000 });
        expect(firstLease.kind).toBe('native');
        expect(firstLease.display).toBe('native:0');

        await expect(
          pool.allocate({ ownerId: 'agent:beta', ttlMs: 30_000 }),
        ).rejects.toThrow(/Native display seat lock is already held/i);

        await pool.release(firstLease.id, 'agent:alpha');

        const secondLease = await pool.allocate({ ownerId: 'agent:beta', ttlMs: 30_000 });
        expect(secondLease.ownerId).toBe('agent:beta');
        await pool.closeAll();
      }
    });
  });

  describe('DesktopController', () => {
    it('blocks disallowed windowId immediately on focusWindow and captureScreenshot', async () => {
      let execCount = 0;
      const controller = new DesktopController({
        platform: 'linux',
        env: { DISPLAY: ':100' },
        tmpDir: tempRoot,
        execFileBuffer: async () => {
          execCount += 1;
          return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
        },
      });

      await expect(
        controller.focusWindow('0x04000099', {
          allowedWindowIds: ['0x04000001', '0x04000002'],
        }),
      ).rejects.toThrow(/allowedWindowIds/i);

      await expect(
        controller.captureScreenshot({
          windowId: '0x04000099',
          allowedWindowIds: ['0x04000001'],
        }),
      ).rejects.toThrow(/allowedWindowIds/i);

      expect(execCount).toBe(0);
    });

    it('rejects malformed key chords and NUL/oversized key_type without invoking execFile', async () => {
      const invocations: Array<{ file: string; args: readonly string[] }> = [];
      const controller = new DesktopController({
        platform: 'linux',
        env: { DISPLAY: ':100' },
        tmpDir: tempRoot,
        execFileBuffer: async (file, args) => {
          invocations.push({ file, args });
          return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
        },
      });

      const badChords = [
        'ctrl+c; rm -rf /',
        '$(whoami)',
        'alt+F4\n',
        '`id`',
        'ctrl + s',
        '--help',
        '',
        'a'.repeat(65),
      ];
      for (const combo of badChords) {
        await expect(
          controller.sendInput({ type: 'key_press', combo }),
        ).rejects.toThrow(/Invalid key_press combo/i);
      }

      await expect(
        controller.sendInput({ type: 'key_type', text: 'hello\0world' }),
      ).rejects.toThrow(/NUL/i);

      await expect(
        controller.sendInput({ type: 'key_type', text: 'x'.repeat(2001) }),
      ).rejects.toThrow(/1\.\.2000/i);

      expect(invocations).toHaveLength(0);

      // Valid key chord uses fixed argv with '--' separator
      await controller.sendInput({ type: 'key_press', combo: 'ctrl+shift+T' });
      expect(invocations).toHaveLength(1);
      expect(invocations[0]).toEqual({
        file: 'xdotool',
        args: ['key', '--clearmodifiers', '--', 'ctrl+shift+T'],
      });
    });

    it('redacts secrets on clipboard read and streams clipboard write via stdin', async () => {
      let capturedInput: Buffer | string | undefined;
      const secretPolicy = new SecretPolicy();
      const rawClipboard = 'copied token sk-proj1234567890abcdefghijklmnop and safe note';

      const controller = new DesktopController({
        platform: 'linux',
        env: { DISPLAY: ':100' },
        tmpDir: tempRoot,
        execFileBuffer: async (
          _file: string,
          args: readonly string[],
          options?: ExecFileBufferOptions,
        ): Promise<ExecFileBufferResult> => {
          if (args.includes('-o')) {
            return { stdout: Buffer.from(rawClipboard, 'utf8'), stderr: Buffer.alloc(0) };
          }
          capturedInput = options?.input;
          return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
        },
      });

      const readRes = await controller.clipboard(
        { op: 'read' },
        { redact: (s) => secretPolicy.redact(s) },
      );
      expect(readRes.op).toBe('read');
      if (readRes.op === 'read') {
        expect(readRes.redacted).toBe(true);
        expect(readRes.text).not.toContain('sk-proj1234567890abcdefghijklmnop');
        expect(readRes.text).toContain('[REDACTED]');
        expect(readRes.text).toContain('safe note');
      }

      const writeRes = await controller.clipboard({ op: 'write', text: 'hello clipboard' });
      expect(writeRes).toEqual({ op: 'write', bytes: 15 });
      expect(capturedInput).toBe('hello clipboard');
    });
  });

  describe('desktopTools() & ArtifactStore / CapabilityBroker integration', () => {
    it('exports strict JSON schemas and frozen metadata for all 9 desktop tools', () => {
      const tools = desktopTools();
      expect(tools).toHaveLength(9);
      expect(DESKTOP_FROZEN_TOOLS).toHaveLength(9);
      expect(DESKTOP_TOOL_METADATA).toHaveLength(9);

      for (const tool of tools) {
        expect(tool.group).toBe('desktop');
        expect(tool.audience).toBe('agent');
        expect(tool.inputSchema.type).toBe('object');
        expect(tool.inputSchema.additionalProperties).toBe(false);
        const frozen = DESKTOP_FROZEN_TOOLS.find((f) => f.name === tool.name);
        expect(frozen).toEqual({
          name: tool.name,
          mutates: tool.mutates,
          risk: tool.risk,
        });
      }
    });

    it('stores a valid 1x1 PNG screenshot in ArtifactStore and attaches inline base64 image content', async () => {
      const validPng = buildValid1x1Png();
      const artifacts = new ArtifactStore(tempRoot);
      const desktop = new DesktopController({
        platform: 'linux',
        env: { DISPLAY: ':100' },
        tmpDir: tempRoot,
        execFileBuffer: async () => ({
          stdout: validPng,
          stderr: Buffer.alloc(0),
        }),
      });

      const tools = desktopTools();
      const screenshotTool = tools.find((t) => t.name === 'desktop_screenshot')!;
      const ctx = makeToolContext(tempRoot, { artifacts, desktop });

      const result = await screenshotTool.handler({ display: ':100', label: 'unit-shot' }, ctx);
      expect(result.ok).toBe(true);
      const payload = result.data as {
        artifact: { id: string; mimeType: string; width: number; height: number };
        display: string;
      };
      expect(payload.display).toBe(':100');
      expect(payload.artifact.id).toMatch(/^art_[a-f0-9]{64}$/);
      expect(payload.artifact.mimeType).toBe('image/png');
      expect(payload.artifact.width).toBe(1);
      expect(payload.artifact.height).toBe(1);

      // Stored in ArtifactStore on disk
      const stored = artifacts.read(payload.artifact.id);
      expect(stored.data.equals(validPng)).toBe(true);

      // Attached as MCP vision image block
      expect(result.content).toEqual([
        {
          kind: 'image',
          mimeType: 'image/png',
          data: validPng.toString('base64'),
        },
      ]);
    });

    it('enforces capabilityBroker window constraints and clipboard redaction through desktop tools', async () => {
      const validPng = buildValid1x1Png();
      const artifacts = new ArtifactStore(tempRoot);
      const capabilityBroker = new ScopedCapabilityBroker(tempRoot);
      const secretPolicy = new SecretPolicy();

      capabilityBroker.grant({
        principalId: 'agent:alpha',
        capabilities: ['display', 'desktop-input'],
        ttlMs: 60_000,
        constraints: {
          allowedWindowIds: ['0x0100'],
        },
      });

      const desktop = new DesktopController({
        platform: 'linux',
        env: { DISPLAY: ':100' },
        tmpDir: tempRoot,
        execFileBuffer: async (file) => {
          if (file === 'import') {
            return { stdout: validPng, stderr: Buffer.alloc(0) };
          }
          if (file === 'xclip') {
            return {
              stdout: Buffer.from('ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456', 'utf8'),
              stderr: Buffer.alloc(0),
            };
          }
          return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
        },
      });

      const container = {
        artifacts,
        desktop,
        capabilityBroker,
        policy: { secret: secretPolicy },
      };

      const tools = desktopTools();
      const focusTool = tools.find((t) => t.name === 'desktop_window_focus')!;
      const shotTool = tools.find((t) => t.name === 'desktop_screenshot')!;
      const clipboardTool = tools.find((t) => t.name === 'desktop_clipboard')!;

      const alphaCtx = makeToolContext(tempRoot, container, { id: 'agent:alpha', role: 'agent' });
      const rogueCtx = makeToolContext(tempRoot, container, { id: 'agent:rogue', role: 'agent' });

      // Permitted window succeeds
      const allowedFocus = await focusTool.handler({ windowId: '0x0100' }, alphaCtx);
      expect(allowedFocus.ok).toBe(true);

      // Wrong window is denied by capabilityBroker
      const deniedFocus = await focusTool.handler({ windowId: '0x0999' }, alphaCtx);
      expect(deniedFocus.ok).toBe(false);
      expect(deniedFocus.error).toMatch(/not permitted|allowedWindowIds/i);

      const deniedShot = await shotTool.handler({ windowId: '0x0999' }, alphaCtx);
      expect(deniedShot.ok).toBe(false);
      expect(deniedShot.error).toMatch(/not permitted|allowedWindowIds/i);

      // Unauthenticated/ungranted principal is denied
      const rogueFocus = await focusTool.handler({ windowId: '0x0100' }, rogueCtx);
      expect(rogueFocus.ok).toBe(false);
      expect(rogueFocus.error).toMatch(/Capability broker denied/i);

      // Clipboard read redacts GitHub PAT
      const clipRes = await clipboardTool.handler({ op: 'read' }, alphaCtx);
      expect(clipRes.ok).toBe(true);
      expect((clipRes.data as { text: string }).text).toBe('[REDACTED]');
    });
  });
});
