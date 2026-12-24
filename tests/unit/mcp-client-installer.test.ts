import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { inflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

import {
  ALL_LOCAL_MCP_CLIENT_IDS,
  autoInstallLocalMcpClients,
  buildBookmarkletScript,
  buildClaudeDesktopMcpbBundle,
  buildMcpProtocolDeeplinks,
  buildWebBridgeExtensionFiles,
  buildWebBridgeExtensionZip,
  buildZipArchive,
  inspectLocalMcpClients,
  materializeWebBridgeExtensionDir,
  resolveMcpClientConfigPath,
  type HostEnvContext,
  type LocalMcpClientId,
  type McpConnectionTarget,
} from '../../src/setup/mcp-client-installer.js';

const SAMPLE_TARGET: McpConnectionTarget = {
  serverName: 'folderforge',
  mcpUrl: 'https://mcp.folderforge.example.com/mcp/k_secret_123',
  geminiMcpUrl: 'https://mcp.folderforge.example.com/mcp/gemini',
  bearerToken: 'tok_live_abc987',
  builtinOAuth: {
    clientId: 'ff_client_01',
    clientSecret: 'ff_secret_02',
    authorizationUrl: 'https://mcp.folderforge.example.com/oauth/authorize',
    tokenUrl: 'https://mcp.folderforge.example.com/oauth/token',
    registrationUrl: 'https://mcp.folderforge.example.com/oauth/register',
    discoveryUrl:
      'https://mcp.folderforge.example.com/.well-known/oauth-authorization-server',
    scopes: 'mcp:tools offline_access',
    approvalPin: '849201',
  },
};

function parseZipEntriesFromBuffer(zipBuf: Buffer): Map<string, Buffer> {
  expect(zipBuf.length).toBeGreaterThanOrEqual(22);
  expect(zipBuf.readUInt32LE(0)).toBe(0x04034b50); // PK\x03\x04

  let eocdOffset = -1;
  for (let i = zipBuf.length - 22; i >= 0; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  expect(eocdOffset).toBeGreaterThanOrEqual(0);

  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const centralDirOffset = zipBuf.readUInt32LE(eocdOffset + 16);

  const extracted = new Map<string, Buffer>();
  let ptr = centralDirOffset;

  for (let idx = 0; idx < totalEntries; idx++) {
    expect(zipBuf.readUInt32LE(ptr)).toBe(0x02014b50);
    const flags = zipBuf.readUInt16LE(ptr + 8);
    expect(flags & 0x0800).toBe(0x0800); // UTF-8 flag set

    const method = zipBuf.readUInt16LE(ptr + 10);
    const compSize = zipBuf.readUInt32LE(ptr + 20);
    const uncompSize = zipBuf.readUInt32LE(ptr + 24);
    const nameLen = zipBuf.readUInt16LE(ptr + 28);
    const extraLen = zipBuf.readUInt16LE(ptr + 30);
    const commentLen = zipBuf.readUInt16LE(ptr + 32);
    const localHeaderOffset = zipBuf.readUInt32LE(ptr + 42);

    const entryName = zipBuf
      .subarray(ptr + 46, ptr + 46 + nameLen)
      .toString('utf8');

    expect(zipBuf.readUInt32LE(localHeaderOffset)).toBe(0x04034b50);
    const localNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const compSlice = zipBuf.subarray(dataStart, dataStart + compSize);

    let contentBuf: Buffer;
    if (method === 0) {
      contentBuf = Buffer.from(compSlice);
    } else if (method === 8) {
      contentBuf = Buffer.from(inflateRawSync(compSlice));
    } else {
      throw new Error(`Unsupported ZIP method: ${method}`);
    }

    expect(contentBuf.length).toBe(uncompSize);
    extracted.set(entryName, contentBuf);

    ptr += 46 + nameLen + extraLen + commentLen;
  }

  return extracted;
}

describe('mcp-client-installer', () => {
  describe('resolveMcpClientConfigPath (win32, darwin, linux across all 11 clients)', () => {
    it('resolves deterministic Windows paths with default APPDATA fallback and explicit APPDATA', () => {
      const winDefaultCtx: HostEnvContext = {
        platform: 'win32',
        homeDir: 'C:\\Users\\Alice',
        env: {},
      };

      const expectedWinDefaults: Record<LocalMcpClientId, string> = {
        'claude-desktop':
          'C:\\Users\\Alice\\AppData\\Roaming\\Claude\\claude_desktop_config.json',
        cursor: 'C:\\Users\\Alice\\.cursor\\mcp.json',
        vscode: 'C:\\Users\\Alice\\AppData\\Roaming\\Code\\User\\mcp.json',
        windsurf: 'C:\\Users\\Alice\\.codeium\\windsurf\\mcp_config.json',
        'claude-code': 'C:\\Users\\Alice\\.claude.json',
        'gemini-cli': 'C:\\Users\\Alice\\.gemini\\settings.json',
        'codex-cli': 'C:\\Users\\Alice\\.codex\\config.toml',
        cline:
          'C:\\Users\\Alice\\AppData\\Roaming\\Code\\User\\globalStorage\\saoudrizwan.claude-dev\\settings\\cline_mcp_settings.json',
        'roo-code':
          'C:\\Users\\Alice\\AppData\\Roaming\\Code\\User\\globalStorage\\rooveterinaryinc.roo-cline\\settings\\mcp_settings.json',
        zed: 'C:\\Users\\Alice\\AppData\\Roaming\\Zed\\settings.json',
        antigravity: 'C:\\Users\\Alice\\.gemini\\antigravity\\mcp_config.json',
      };

      for (const clientId of ALL_LOCAL_MCP_CLIENT_IDS) {
        expect(resolveMcpClientConfigPath(clientId, winDefaultCtx)).toBe(
          expectedWinDefaults[clientId],
        );
      }

      const winCustomEnvCtx: HostEnvContext = {
        platform: 'win32',
        homeDir: 'C:\\Users\\Alice',
        env: { APPDATA: 'D:\\RoamingProfiles\\Alice' },
      };
      expect(resolveMcpClientConfigPath('claude-desktop', winCustomEnvCtx)).toBe(
        'D:\\RoamingProfiles\\Alice\\Claude\\claude_desktop_config.json',
      );
      expect(resolveMcpClientConfigPath('vscode', winCustomEnvCtx)).toBe(
        'D:\\RoamingProfiles\\Alice\\Code\\User\\mcp.json',
      );
      expect(resolveMcpClientConfigPath('zed', winCustomEnvCtx)).toBe(
        'D:\\RoamingProfiles\\Alice\\Zed\\settings.json',
      );
    });

    it('resolves deterministic macOS paths for all 11 clients', () => {
      const macCtx: HostEnvContext = {
        platform: 'darwin',
        homeDir: '/Users/alice',
        env: {},
      };

      const expectedMac: Record<LocalMcpClientId, string> = {
        'claude-desktop':
          '/Users/alice/Library/Application Support/Claude/claude_desktop_config.json',
        cursor: '/Users/alice/.cursor/mcp.json',
        vscode: '/Users/alice/Library/Application Support/Code/User/mcp.json',
        windsurf: '/Users/alice/.codeium/windsurf/mcp_config.json',
        'claude-code': '/Users/alice/.claude.json',
        'gemini-cli': '/Users/alice/.gemini/settings.json',
        'codex-cli': '/Users/alice/.codex/config.toml',
        cline:
          '/Users/alice/Library/Application Support/Code/User/globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json',
        'roo-code':
          '/Users/alice/Library/Application Support/Code/User/globalStorage/rooveterinaryinc.roo-cline/settings/mcp_settings.json',
        zed: '/Users/alice/.config/zed/settings.json',
        antigravity: '/Users/alice/.gemini/antigravity/mcp_config.json',
      };

      for (const clientId of ALL_LOCAL_MCP_CLIENT_IDS) {
        expect(resolveMcpClientConfigPath(clientId, macCtx)).toBe(
          expectedMac[clientId],
        );
      }
    });

    it('resolves deterministic Linux paths with ~/.config fallback and XDG_CONFIG_HOME override', () => {
      const linuxDefaultCtx: HostEnvContext = {
        platform: 'linux',
        homeDir: '/home/alice',
        env: {},
      };

      const expectedLinux: Record<LocalMcpClientId, string> = {
        'claude-desktop':
          '/home/alice/.config/Claude/claude_desktop_config.json',
        cursor: '/home/alice/.cursor/mcp.json',
        vscode: '/home/alice/.config/Code/User/mcp.json',
        windsurf: '/home/alice/.codeium/windsurf/mcp_config.json',
        'claude-code': '/home/alice/.claude.json',
        'gemini-cli': '/home/alice/.gemini/settings.json',
        'codex-cli': '/home/alice/.codex/config.toml',
        cline:
          '/home/alice/.config/Code/User/globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json',
        'roo-code':
          '/home/alice/.config/Code/User/globalStorage/rooveterinaryinc.roo-cline/settings/mcp_settings.json',
        zed: '/home/alice/.config/zed/settings.json',
        antigravity: '/home/alice/.gemini/antigravity/mcp_config.json',
      };

      for (const clientId of ALL_LOCAL_MCP_CLIENT_IDS) {
        expect(resolveMcpClientConfigPath(clientId, linuxDefaultCtx)).toBe(
          expectedLinux[clientId],
        );
      }

      const linuxXdgCtx: HostEnvContext = {
        platform: 'linux',
        homeDir: '/home/alice',
        env: { XDG_CONFIG_HOME: '/home/alice/.custom-xdg' },
      };
      expect(resolveMcpClientConfigPath('claude-desktop', linuxXdgCtx)).toBe(
        '/home/alice/.custom-xdg/Claude/claude_desktop_config.json',
      );
      expect(resolveMcpClientConfigPath('vscode', linuxXdgCtx)).toBe(
        '/home/alice/.custom-xdg/Code/User/mcp.json',
      );
      expect(resolveMcpClientConfigPath('zed', linuxXdgCtx)).toBe(
        '/home/alice/.custom-xdg/zed/settings.json',
      );
    });
  });

  describe('buildMcpProtocolDeeplinks encoding & decoding roundtrip', () => {
    it('encodes and decodes cursor://, vscode:, and webBridgeAutoFillHash payloads accurately', () => {
      const links = buildMcpProtocolDeeplinks(SAMPLE_TARGET);

      expect(links.claudeWebConnectorsUrl).toBe(
        'https://claude.ai/settings/connectors',
      );
      expect(links.chatgptConnectorsUrl).toBe(
        'https://chatgpt.com/#settings/Connectors',
      );
      expect(links.geminiWebExtensionsUrl).toBe(
        'https://gemini.google.com/app',
      );

      // Verify Cursor deeplink roundtrip
      expect(
        links.cursorDeeplink.startsWith(
          'cursor://anysphere.cursor-deeplink/mcp/install?',
        ),
      ).toBe(true);
      const cursorQuery = links.cursorDeeplink.split('?')[1];
      expect(cursorQuery).toBeDefined();
      const cursorParams = new URLSearchParams(cursorQuery ?? '');
      expect(cursorParams.get('name')).toBe('folderforge');
      const cursorConfigB64 = cursorParams.get('config') ?? '';
      const decodedCursor = JSON.parse(
        Buffer.from(cursorConfigB64, 'base64').toString('utf8'),
      ) as Record<string, unknown>;
      expect(decodedCursor).toEqual({
        url: SAMPLE_TARGET.mcpUrl,
        headers: { Authorization: `Bearer ${SAMPLE_TARGET.bearerToken}` },
      });

      // Verify VS Code deeplink roundtrip
      expect(links.vscodeDeeplink.startsWith('vscode:mcp/install?')).toBe(true);
      const vscodeEncoded = links.vscodeDeeplink.slice(
        'vscode:mcp/install?'.length,
      );
      const decodedVscode = JSON.parse(
        decodeURIComponent(vscodeEncoded),
      ) as Record<string, unknown>;
      expect(decodedVscode).toEqual({
        name: 'folderforge',
        type: 'http',
        url: SAMPLE_TARGET.mcpUrl,
        headers: { Authorization: `Bearer ${SAMPLE_TARGET.bearerToken}` },
      });

      // Verify Web Bridge trigger hash contains zero secrets
      expect(links.webBridgeAutoFillHash).toBe('ff_bridge=1');
      expect(links.webBridgeAutoFillHash).not.toContain('ff_secret_02');
      expect(links.webBridgeAutoFillHash).not.toContain('k_secret_123');
      expect(links.webBridgeAutoFillHash).not.toContain('849201');

      // Verify secret-path target without bearerToken omits headers cleanly
      const secretPathLinks = buildMcpProtocolDeeplinks({
        serverName: 'ff-local',
        mcpUrl: 'http://127.0.0.1:7421/mcp/k_secret',
      });
      const noAuthVscode = JSON.parse(
        decodeURIComponent(
          secretPathLinks.vscodeDeeplink.slice('vscode:mcp/install?'.length),
        ),
      ) as Record<string, unknown>;
      expect(noAuthVscode['headers']).toBeUndefined();
    });
  });

  describe('inspectLocalMcpClients & autoInstallLocalMcpClients safe merge + .folderforge.bak', () => {
    it('preserves existing JSON & TOML keys (including quoted TOML headers), writes .folderforge.bak backups, and configures all 11 clients cleanly', () => {
      const tempHome = mkdtempSync(path.join(tmpdir(), 'ff-mcp-installer-'));
      try {
        const ctx: HostEnvContext = {
          platform: process.platform === 'win32' ? 'win32' : 'linux',
          homeDir: tempHome,
          env: {},
        };

        // Pre-populate existing configs with other MCP servers & custom user settings
        const vscodePath = resolveMcpClientConfigPath('vscode', ctx);
        mkdirSync(path.dirname(vscodePath), { recursive: true });
        const initialVscodeJson = JSON.stringify(
          {
            inputs: [{ id: 'apiKey', type: 'promptString' }],
            servers: {
              existingGithub: {
                type: 'http',
                url: 'https://api.githubcopilot.com/mcp/',
              },
            },
          },
          null,
          2,
        );
        writeFileSync(vscodePath, initialVscodeJson, 'utf8');

        const codexPath = resolveMcpClientConfigPath('codex-cli', ctx);
        mkdirSync(path.dirname(codexPath), { recursive: true });
        const initialCodexToml = [
          'model = "gpt-5-codex"',
          'approval_policy = "on-request"',
          '',
          '[mcp_servers.github]',
          'url = "https://api.githubcopilot.com/mcp/"',
          '',
          '[mcp_servers."folderforge"]',
          'url = "http://127.0.0.1:7421/mcp/old_key"',
          '',
          '[projects."/workspace/app"]',
          'trust_level = "trusted"',
          '',
        ].join('\n');
        writeFileSync(codexPath, initialCodexToml, 'utf8');

        // Also create empty parent dir for cursor so default auto-install detects it
        const cursorPath = resolveMcpClientConfigPath('cursor', ctx);
        mkdirSync(path.dirname(cursorPath), { recursive: true });

        // Inspect before install
        const beforeStatuses = inspectLocalMcpClients(SAMPLE_TARGET, ctx);
        expect(beforeStatuses).toHaveLength(11);
        const codexBefore = beforeStatuses.find((s) => s.id === 'codex-cli');
        expect(codexBefore?.configFileExists).toBe(true);
        expect(codexBefore?.alreadyConfigured).toBe(false);
        expect(codexBefore?.currentUrl).toBe(
          'http://127.0.0.1:7421/mcp/old_key',
        );

        // Run default auto-install (without explicit clients)
        const defaultResults = autoInstallLocalMcpClients(SAMPLE_TARGET, {
          ctx,
        });
        expect(defaultResults).toHaveLength(11);

        const vscodeRes = defaultResults.find((r) => r.id === 'vscode');
        expect(vscodeRes?.ok).toBe(true);
        expect(vscodeRes?.action).toBe('installed');
        expect(vscodeRes?.backupPath).toBe(`${vscodePath}.folderforge.bak`);
        expect(readFileSync(`${vscodePath}.folderforge.bak`, 'utf8')).toBe(
          initialVscodeJson,
        );

        const codexRes = defaultResults.find((r) => r.id === 'codex-cli');
        expect(codexRes?.ok).toBe(true);
        expect(codexRes?.action).toBe('updated');
        expect(codexRes?.backupPath).toBe(`${codexPath}.folderforge.bak`);
        expect(readFileSync(`${codexPath}.folderforge.bak`, 'utf8')).toBe(
          initialCodexToml,
        );

        const windsurfRes = defaultResults.find((r) => r.id === 'windsurf');
        expect(windsurfRes?.action).toBe('skipped');
        expect(
          existsSync(resolveMcpClientConfigPath('windsurf', ctx)),
        ).toBe(false);

        // Verify VS Code merged JSON preserved inputs + existingGithub
        const updatedVscode = JSON.parse(
          readFileSync(vscodePath, 'utf8'),
        ) as Record<string, unknown>;
        expect(updatedVscode['inputs']).toEqual([
          { id: 'apiKey', type: 'promptString' },
        ]);
        const vscodeServers = updatedVscode['servers'] as Record<
          string,
          unknown
        >;
        expect(vscodeServers['existingGithub']).toEqual({
          type: 'http',
          url: 'https://api.githubcopilot.com/mcp/',
        });
        expect(vscodeServers['folderforge']).toEqual({
          type: 'http',
          url: SAMPLE_TARGET.mcpUrl,
          headers: { Authorization: `Bearer ${SAMPLE_TARGET.bearerToken}` },
        });

        // Verify Codex TOML preserved model, github server, and projects section without duplicate [mcp_servers."folderforge"]
        const updatedCodex = readFileSync(codexPath, 'utf8');
        expect(updatedCodex).toContain('model = "gpt-5-codex"');
        expect(updatedCodex).toContain('[mcp_servers.github]');
        expect(updatedCodex).toContain('[projects."/workspace/app"]');
        expect(updatedCodex).not.toContain('old_key');
        expect(updatedCodex).not.toContain('[mcp_servers."folderforge"]');
        expect(updatedCodex).toContain(
          `[mcp_servers.folderforge]\nurl = "${SAMPLE_TARGET.mcpUrl}"`,
        );

        // Explicitly install remaining clients (claude-desktop, windsurf, gemini-cli, cline, roo-code, zed, antigravity)
        const explicitResults = autoInstallLocalMcpClients(SAMPLE_TARGET, {
          clients: [
            'claude-desktop',
            'windsurf',
            'gemini-cli',
            'cline',
            'roo-code',
            'zed',
            'antigravity',
          ],
          createIfMissing: true,
          ctx,
        });
        expect(explicitResults.every((r) => r.ok && r.action === 'installed')).toBe(
          true,
        );

        // Check Gemini CLI uses dedicated geminiMcpUrl under httpUrl
        const geminiPath = resolveMcpClientConfigPath('gemini-cli', ctx);
        const geminiCfg = JSON.parse(
          readFileSync(geminiPath, 'utf8'),
        ) as Record<string, Record<string, Record<string, unknown>>>;
        expect(geminiCfg['mcpServers']?.['folderforge']?.['httpUrl']).toBe(
          SAMPLE_TARGET.geminiMcpUrl,
        );

        // Check Windsurf uses serverUrl
        const windsurfPath = resolveMcpClientConfigPath('windsurf', ctx);
        const windsurfCfg = JSON.parse(
          readFileSync(windsurfPath, 'utf8'),
        ) as Record<string, Record<string, Record<string, unknown>>>;
        expect(windsurfCfg['mcpServers']?.['folderforge']?.['serverUrl']).toBe(
          SAMPLE_TARGET.mcpUrl,
        );

        // Check Zed uses context_servers container
        const zedPath = resolveMcpClientConfigPath('zed', ctx);
        const zedCfg = JSON.parse(
          readFileSync(zedPath, 'utf8'),
        ) as Record<string, Record<string, Record<string, unknown>>>;
        expect(zedCfg['context_servers']?.['folderforge']).toBeDefined();

        // Check Antigravity uses mcpServers container
        const antigravityPath = resolveMcpClientConfigPath('antigravity', ctx);
        const antigravityCfg = JSON.parse(
          readFileSync(antigravityPath, 'utf8'),
        ) as Record<string, Record<string, Record<string, unknown>>>;
        expect(antigravityCfg['mcpServers']?.['folderforge']).toBeDefined();

        // Check Claude Desktop bridge script exists and passes node --check
        const claudeDesktopPath = resolveMcpClientConfigPath(
          'claude-desktop',
          ctx,
        );
        const bridgeScriptPath = path.join(
          path.dirname(claudeDesktopPath),
          'folderforge-http-stdio-bridge.mjs',
        );
        expect(existsSync(bridgeScriptPath)).toBe(true);
        execFileSync(process.execPath, ['--check', bridgeScriptPath]);

        if (process.platform !== 'win32') {
          const mode = statSync(vscodePath).mode & 0o777;
          expect(mode).toBe(0o600);
        }

        // Verify inspectLocalMcpClients now reports all 11 clients as alreadyConfigured
        const afterStatuses = inspectLocalMcpClients(SAMPLE_TARGET, ctx);
        expect(afterStatuses).toHaveLength(11);
        expect(afterStatuses.every((s) => s.alreadyConfigured)).toBe(true);
      } finally {
        rmSync(tempHome, { recursive: true, force: true });
      }
    });

    it('safely refuses to overwrite corrupt JSON files and respects createIfMissing=false', () => {
      const tempHome = mkdtempSync(path.join(tmpdir(), 'ff-mcp-corrupt-'));
      try {
        const ctx: HostEnvContext = {
          platform: process.platform === 'win32' ? 'win32' : 'linux',
          homeDir: tempHome,
          env: {},
        };

        const cursorPath = resolveMcpClientConfigPath('cursor', ctx);
        mkdirSync(path.dirname(cursorPath), { recursive: true });
        const brokenRaw = '{ "mcpServers": { broken_json ';
        writeFileSync(cursorPath, brokenRaw, 'utf8');

        const results = autoInstallLocalMcpClients(SAMPLE_TARGET, {
          clients: ['cursor', 'windsurf'],
          createIfMissing: false,
          ctx,
        });

        const cursorRes = results.find((r) => r.id === 'cursor');
        expect(cursorRes?.ok).toBe(false);
        expect(cursorRes?.action).toBe('failed');
        expect(readFileSync(cursorPath, 'utf8')).toBe(brokenRaw);

        const windsurfRes = results.find((r) => r.id === 'windsurf');
        expect(windsurfRes?.ok).toBe(true);
        expect(windsurfRes?.action).toBe('skipped');
      } finally {
        rmSync(tempHome, { recursive: true, force: true });
      }
    });
  });

  describe('buildZipArchive & buildClaudeDesktopMcpbBundle (.mcpb validity)', () => {
    it('builds valid PKZIP .mcpb archive with manifest_version 0.2 and syntax-checked server/index.mjs', () => {
      const mcpbBuf = buildClaudeDesktopMcpbBundle(SAMPLE_TARGET);
      const entries = parseZipEntriesFromBuffer(mcpbBuf);

      expect(entries.has('manifest.json')).toBe(true);
      expect(entries.has('server/index.mjs')).toBe(true);
      expect(entries.has('README.md')).toBe(true);

      const manifestRaw = entries.get('manifest.json')?.toString('utf8') ?? '';
      const manifest = JSON.parse(manifestRaw) as Record<string, unknown>;
      expect(manifest['manifest_version']).toBe('0.2');
      expect(manifest['display_name']).toBe('FolderForge Full-Body AI Gateway');
      expect(manifest['version']).toBe('3.2.4');

      const serverBlock = manifest['server'] as Record<string, unknown>;
      expect(serverBlock['type']).toBe('node');
      expect(serverBlock['entry_point']).toBe('server/index.mjs');
      const mcpConfig = serverBlock['mcp_config'] as Record<string, unknown>;
      expect(mcpConfig['command']).toBe('node');
      expect(mcpConfig['args']).toEqual(['${__dirname}/server/index.mjs']);
      expect(mcpConfig['env']).toEqual({
        FOLDERFORGE_MCP_URL: SAMPLE_TARGET.mcpUrl,
        FOLDERFORGE_BEARER_TOKEN: SAMPLE_TARGET.bearerToken,
      });

      const tempDir = mkdtempSync(path.join(tmpdir(), 'ff-mcpb-check-'));
      try {
        const indexMjsPath = path.join(tempDir, 'index.mjs');
        writeFileSync(
          indexMjsPath,
          entries.get('server/index.mjs') ?? Buffer.alloc(0),
        );
        execFileSync(process.execPath, ['--check', indexMjsPath]);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }

      // Also test small & large entries in buildZipArchive directly
      const customZip = buildZipArchive([
        { path: 'tiny.txt', content: 'short' },
        { path: 'nested/compressible.txt', content: 'FolderForge '.repeat(200) },
      ]);
      const customEntries = parseZipEntriesFromBuffer(customZip);
      expect(customEntries.get('tiny.txt')?.toString('utf8')).toBe('short');
      expect(
        customEntries.get('nested/compressible.txt')?.toString('utf8'),
      ).toBe('FolderForge '.repeat(200));
    });

    it('proxies stdio JSON-RPC, Mcp-Session-Id, 202 notifications, and SSE over server/index.mjs live', async () => {
      const receivedHeaders: Array<Record<string, string | string[] | undefined>> = [];
      const server = createServer((req, res) => {
        receivedHeaders.push({ ...req.headers });
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
        });
        req.on('end', () => {
          const body = JSON.parse(
            Buffer.concat(chunks).toString('utf8'),
          ) as Record<string, unknown>;
          if (body['method'] === 'initialize') {
            res.writeHead(200, {
              'Content-Type': 'application/json',
              'Mcp-Session-Id': 'sess_live_42',
            });
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: body['id'],
                result: { protocolVersion: '2025-03-26' },
              }),
            );
            return;
          }
          if (body['method'] === 'notifications/initialized') {
            res.writeHead(202);
            res.end();
            return;
          }
          if (body['method'] === 'tools/list') {
            res.writeHead(200, {
              'Content-Type': 'text/event-stream',
            });
            res.end(
              `event: message\ndata: ${JSON.stringify({
                jsonrpc: '2.0',
                id: body['id'],
                result: { tools: [{ name: 'ff_ping' }] },
              })}\n\n`,
            );
            return;
          }
          res.writeHead(400);
          res.end('Unknown');
        });
      });

      await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve());
      });

      const tempDir = mkdtempSync(path.join(tmpdir(), 'ff-mcpb-live-'));
      try {
        const addr = server.address() as AddressInfo;
        const localMcpUrl = `http://127.0.0.1:${addr.port}/mcp`;
        const bundle = buildClaudeDesktopMcpbBundle({
          serverName: 'folderforge',
          mcpUrl: localMcpUrl,
          bearerToken: 'live_tok_99',
        });
        const entries = parseZipEntriesFromBuffer(bundle);
        const bridgePath = path.join(tempDir, 'index.mjs');
        writeFileSync(bridgePath, entries.get('server/index.mjs') ?? Buffer.alloc(0));

        const stdoutLines = await new Promise<string[]>((resolve, reject) => {
          const child = spawn(process.execPath, [bridgePath], {
            env: {
              ...process.env,
              FOLDERFORGE_MCP_URL: localMcpUrl,
              FOLDERFORGE_BEARER_TOKEN: 'live_tok_99',
            },
            stdio: ['pipe', 'pipe', 'pipe'],
          });

          let out = '';
          child.stdout.on('data', (d: Buffer) => {
            out += d.toString('utf8');
          });
          child.on('error', reject);
          child.on('close', (code) => {
            if (code !== 0) {
              reject(new Error(`Bridge exited with code ${String(code)}`));
              return;
            }
            resolve(
              out
                .split(/\r?\n/)
                .map((l) => l.trim())
                .filter((l) => l.length > 0),
            );
          });

          child.stdin.write(
            `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' })}\n`,
          );
          child.stdin.write(
            `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
          );
          child.stdin.write(
            `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`,
          );
          child.stdin.end();
        });

        expect(stdoutLines).toHaveLength(2);
        const firstReply = JSON.parse(stdoutLines[0] ?? '{}') as Record<string, unknown>;
        const secondReply = JSON.parse(stdoutLines[1] ?? '{}') as Record<string, unknown>;
        expect(firstReply['id']).toBe(1);
        expect(secondReply['id']).toBe(2);

        expect(receivedHeaders).toHaveLength(3);
        expect(receivedHeaders[0]?.['authorization']).toBe('Bearer live_tok_99');
        expect(receivedHeaders[0]?.['accept']).toContain('text/event-stream');
        expect(receivedHeaders[1]?.['mcp-session-id']).toBe('sess_live_42');
        expect(receivedHeaders[2]?.['mcp-session-id']).toBe('sess_live_42');
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });

  describe('Chrome/Edge Manifest V3 Web Bridge Extension & Bookmarklet', () => {
    it('generates hardened MV3 ZIP (no web_accessible_resources, no localhost host_permissions), 0o700/0o600 unpacked dir, and syntax-checked scripts', () => {
      const dashboardOrigin = 'https://forge.example.com:8443';
      const files = buildWebBridgeExtensionFiles(
        SAMPLE_TARGET,
        dashboardOrigin,
      );
      expect(files.map((f) => f.path)).toEqual([
        'manifest.json',
        'defaultConfig.json',
        'background.js',
        'content.js',
        'popup.html',
        'popup.js',
      ]);

      const extZip = buildWebBridgeExtensionZip(SAMPLE_TARGET, dashboardOrigin);
      const zipEntries = parseZipEntriesFromBuffer(extZip);
      expect(zipEntries.size).toBe(6);

      const tempExtDir = mkdtempSync(path.join(tmpdir(), 'ff-ext-mv3-'));
      try {
        const resolvedDir = materializeWebBridgeExtensionDir(
          tempExtDir,
          SAMPLE_TARGET,
          dashboardOrigin,
        );
        expect(resolvedDir).toBe(path.resolve(tempExtDir));

        const manifest = JSON.parse(
          readFileSync(path.join(resolvedDir, 'manifest.json'), 'utf8'),
        ) as Record<string, unknown>;
        expect(manifest['manifest_version']).toBe(3);
        expect(manifest['web_accessible_resources']).toBeUndefined();
        const hostPerms = manifest['host_permissions'] as string[];
        expect(hostPerms).toEqual([
          'https://gemini.google.com/*',
          'https://business.gemini.google/*',
          'https://claude.ai/*',
          'https://chatgpt.com/*',
        ]);
        expect(hostPerms).not.toContain('http://127.0.0.1/*');
        expect(hostPerms).not.toContain('http://localhost/*');

        if (process.platform !== 'win32') {
          expect(statSync(resolvedDir).mode & 0o777).toBe(0o700);
          expect(
            statSync(path.join(resolvedDir, 'defaultConfig.json')).mode & 0o777,
          ).toBe(0o600);
        }

        const defaultCfg = JSON.parse(
          readFileSync(path.join(resolvedDir, 'defaultConfig.json'), 'utf8'),
        ) as Record<string, unknown>;
        expect(defaultCfg['mcpUrl']).toBe(SAMPLE_TARGET.mcpUrl);
        expect(defaultCfg['geminiMcpUrl']).toBe(SAMPLE_TARGET.geminiMcpUrl);
        const fields = defaultCfg['fields'] as Record<string, string>;
        expect(fields['04_clientId']).toBe('ff_client_01');
        expect(fields['approvalPin']).toBe('849201');

        // Syntax-check all JS assets with node --check
        for (const scriptName of ['background.js', 'content.js', 'popup.js']) {
          const scriptPath = path.join(resolvedDir, scriptName);
          execFileSync(process.execPath, ['--check', scriptPath]);
        }

        const contentJs = readFileSync(
          path.join(resolvedDir, 'content.js'),
          'utf8',
        );
        expect(contentJs).toContain('FolderForge: Tự điền MCP (1-Click)');
        expect(contentJs).toContain('ff_bridge=1');
        expect(contentJs).toContain('replaceState');
        expect(contentJs).not.toContain('FOLDERFORGE_WEB_BRIDGE_SYNC');
        expect(contentJs).not.toContain('ff_mcp_bridge=');
        expect(contentJs).toContain('url máy chủ mcp');
        expect(contentJs).toContain('HTMLInputElement.prototype');

        const popupJs = readFileSync(
          path.join(resolvedDir, 'popup.js'),
          'utf8',
        );
        expect(popupJs).toContain('ff_bridge=1');
        expect(popupJs).not.toContain('ff_mcp_bridge=');

        // Verify Bookmarklet syntax & execution
        const bookmarklet = buildBookmarkletScript(SAMPLE_TARGET);
        expect(bookmarklet.startsWith('javascript:(function(){')).toBe(true);
        expect(bookmarklet.endsWith('})()')).toBe(true);
        const jsSource = bookmarklet.slice('javascript:'.length);
        expect(() => new vm.Script(jsSource)).not.toThrow();
      } finally {
        rmSync(tempExtDir, { recursive: true, force: true });
      }
    });
  });
});
