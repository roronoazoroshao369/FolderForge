import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';

export type LocalMcpClientId =
  | 'claude-desktop'
  | 'cursor'
  | 'vscode'
  | 'windsurf'
  | 'claude-code'
  | 'gemini-cli'
  | 'codex-cli'
  | 'cline'
  | 'roo-code'
  | 'zed'
  | 'antigravity';

export const ALL_LOCAL_MCP_CLIENT_IDS: readonly LocalMcpClientId[] = [
  'claude-desktop',
  'cursor',
  'vscode',
  'windsurf',
  'claude-code',
  'gemini-cli',
  'codex-cli',
  'cline',
  'roo-code',
  'zed',
  'antigravity',
] as const;

export interface McpBuiltinOAuthMetadata {
  clientId: string;
  clientSecret: string;
  authorizationUrl: string;
  tokenUrl: string;
  registrationUrl: string;
  discoveryUrl: string;
  scopes: string;
  approvalPin: string;
}

export interface McpConnectionTarget {
  /** Server key to register in mcpServers, e.g. "folderforge" */
  serverName: string;
  /** Streamable HTTP MCP URL, e.g. "http://127.0.0.1:7421/mcp/k_xxx" or "https://mcp.example.com/mcp/k_xxx" */
  mcpUrl: string;
  /** Dedicated <=100-tool Gemini endpoint, e.g. "https://mcp.example.com/mcp/gemini" */
  geminiMcpUrl?: string;
  /** Optional static bearer token if URL is not secret-path */
  bearerToken?: string;
  /** Optional Built-in OAuth 2.0 metadata for Web AI Auto-Fill Bridge */
  builtinOAuth?: {
    clientId: string;
    clientSecret: string;
    authorizationUrl: string;
    tokenUrl: string;
    registrationUrl: string;
    discoveryUrl: string;
    scopes: string;
    approvalPin: string;
  };
}

export interface HostEnvContext {
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

export interface DetectedMcpClientStatus {
  id: LocalMcpClientId;
  label: string;
  kind: 'desktop-ide' | 'cli';
  configPath: string;
  parentDirExists: boolean;
  configFileExists: boolean;
  alreadyConfigured: boolean;
  currentUrl?: string;
  supportsNativeDeeplink: boolean;
  deeplinkUrl?: string;
}

export interface AutoInstallClientResult {
  id: LocalMcpClientId;
  label: string;
  ok: boolean;
  action: 'installed' | 'updated' | 'skipped' | 'failed';
  configPath: string;
  backupPath?: string;
  messageVi: string;
  error?: string;
}

export interface McpProtocolDeeplinks {
  cursorDeeplink: string;
  vscodeDeeplink: string;
  claudeWebConnectorsUrl: string;
  chatgptConnectorsUrl: string;
  geminiWebExtensionsUrl: string;
  webBridgeAutoFillHash: string;
}

export interface AutoInstallLocalMcpOptions {
  clients?: LocalMcpClientId[];
  createIfMissing?: boolean;
  ctx?: HostEnvContext;
}

export interface ZipArchiveEntry {
  path: string;
  content: string | Buffer;
}

export interface WebBridgeExtensionFile {
  path: string;
  content: string;
}

interface ClientDescriptor {
  id: LocalMcpClientId;
  label: string;
  kind: 'desktop-ide' | 'cli';
  supportsNativeDeeplink: boolean;
}

const CLIENT_DESCRIPTORS: Record<LocalMcpClientId, ClientDescriptor> = {
  'claude-desktop': {
    id: 'claude-desktop',
    label: 'Claude Desktop',
    kind: 'desktop-ide',
    supportsNativeDeeplink: false,
  },
  cursor: {
    id: 'cursor',
    label: 'Cursor IDE',
    kind: 'desktop-ide',
    supportsNativeDeeplink: true,
  },
  vscode: {
    id: 'vscode',
    label: 'VS Code (Copilot MCP)',
    kind: 'desktop-ide',
    supportsNativeDeeplink: true,
  },
  windsurf: {
    id: 'windsurf',
    label: 'Windsurf IDE',
    kind: 'desktop-ide',
    supportsNativeDeeplink: false,
  },
  'claude-code': {
    id: 'claude-code',
    label: 'Claude Code CLI',
    kind: 'cli',
    supportsNativeDeeplink: false,
  },
  'gemini-cli': {
    id: 'gemini-cli',
    label: 'Gemini CLI',
    kind: 'cli',
    supportsNativeDeeplink: false,
  },
  'codex-cli': {
    id: 'codex-cli',
    label: 'OpenAI Codex CLI',
    kind: 'cli',
    supportsNativeDeeplink: false,
  },
  cline: {
    id: 'cline',
    label: 'Cline (VS Code Agent)',
    kind: 'desktop-ide',
    supportsNativeDeeplink: false,
  },
  'roo-code': {
    id: 'roo-code',
    label: 'Roo Code (VS Code Agent)',
    kind: 'desktop-ide',
    supportsNativeDeeplink: false,
  },
  zed: {
    id: 'zed',
    label: 'Zed Editor',
    kind: 'desktop-ide',
    supportsNativeDeeplink: false,
  },
  antigravity: {
    id: 'antigravity',
    label: 'Google Antigravity IDE',
    kind: 'desktop-ide',
    supportsNativeDeeplink: false,
  },
};

const CLAUDE_STDIO_BRIDGE_FILENAME = 'folderforge-http-stdio-bridge.mjs';
const BACKUP_SUFFIX = '.folderforge.bak';
const FOLDERFORGE_VERSION = '3.2.4';

type PlatformPathApi = Pick<typeof path.posix, 'join' | 'dirname'>;

function getPathApi(platform: NodeJS.Platform): PlatformPathApi {
  return platform === 'win32' ? path.win32 : path.posix;
}

function resolveHostContext(ctx?: HostEnvContext): {
  platform: NodeJS.Platform;
  homeDir: string;
  env: NodeJS.ProcessEnv;
  pathApi: PlatformPathApi;
} {
  const platform: NodeJS.Platform = ctx?.platform ?? process.platform;
  const homeDir: string =
    ctx?.homeDir !== undefined && ctx.homeDir.trim().length > 0
      ? ctx.homeDir
      : homedir();
  const env: NodeJS.ProcessEnv = ctx?.env ?? process.env;
  return {
    platform,
    homeDir,
    env,
    pathApi: getPathApi(platform),
  };
}

function nonEmptyEnv(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const raw = env[key];
  if (typeof raw === 'string' && raw.trim().length > 0) {
    return raw.trim();
  }
  return undefined;
}

function normalizeServerName(rawName: string): string {
  const trimmed = rawName.trim();
  return trimmed.length > 0 ? trimmed : 'folderforge';
}

function sanitizeTomlServerKey(rawName: string): string {
  const cleaned = normalizeServerName(rawName).replace(/[^A-Za-z0-9_-]+/g, '_');
  return cleaned.length > 0 ? cleaned : 'folderforge';
}

function escapeTomlBasicString(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t');
}

function unescapeTomlBasicString(value: string): string {
  return value.replace(/\\([\\"rnt])/g, (_full, ch: string) => {
    switch (ch) {
      case 'r':
        return '\r';
      case 'n':
        return '\n';
      case 't':
        return '\t';
      case '"':
        return '"';
      case '\\':
        return '\\';
      default:
        return ch;
    }
  });
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function safeIsDirectory(dirPath: string): boolean {
  try {
    return existsSync(dirPath) && statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function safeIsFile(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolves the exact configuration file path for any supported local MCP client
 * deterministically across Windows (`win32`), macOS (`darwin`), and Linux (`linux`).
 */
export function resolveMcpClientConfigPath(
  clientId: LocalMcpClientId,
  ctx?: HostEnvContext,
): string {
  const { platform, homeDir, env, pathApi } = resolveHostContext(ctx);

  switch (clientId) {
    case 'claude-desktop': {
      if (platform === 'win32') {
        const appData =
          nonEmptyEnv(env, 'APPDATA') ?? pathApi.join(homeDir, 'AppData', 'Roaming');
        return pathApi.join(appData, 'Claude', 'claude_desktop_config.json');
      }
      if (platform === 'darwin') {
        return pathApi.join(
          homeDir,
          'Library',
          'Application Support',
          'Claude',
          'claude_desktop_config.json',
        );
      }
      const xdgConfig =
        nonEmptyEnv(env, 'XDG_CONFIG_HOME') ?? pathApi.join(homeDir, '.config');
      return pathApi.join(xdgConfig, 'Claude', 'claude_desktop_config.json');
    }

    case 'cursor':
      return pathApi.join(homeDir, '.cursor', 'mcp.json');

    case 'vscode': {
      if (platform === 'win32') {
        const appData =
          nonEmptyEnv(env, 'APPDATA') ?? pathApi.join(homeDir, 'AppData', 'Roaming');
        return pathApi.join(appData, 'Code', 'User', 'mcp.json');
      }
      if (platform === 'darwin') {
        return pathApi.join(
          homeDir,
          'Library',
          'Application Support',
          'Code',
          'User',
          'mcp.json',
        );
      }
      const xdgConfig =
        nonEmptyEnv(env, 'XDG_CONFIG_HOME') ?? pathApi.join(homeDir, '.config');
      return pathApi.join(xdgConfig, 'Code', 'User', 'mcp.json');
    }

    case 'windsurf':
      return pathApi.join(homeDir, '.codeium', 'windsurf', 'mcp_config.json');

    case 'claude-code':
      return pathApi.join(homeDir, '.claude.json');

    case 'gemini-cli':
      return pathApi.join(homeDir, '.gemini', 'settings.json');

    case 'codex-cli':
      return pathApi.join(homeDir, '.codex', 'config.toml');

    case 'cline':
    case 'roo-code': {
      const extStorageSubpath =
        clientId === 'cline'
          ? ['saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json']
          : ['rooveterinaryinc.roo-cline', 'settings', 'mcp_settings.json'];
      if (platform === 'win32') {
        const appData =
          nonEmptyEnv(env, 'APPDATA') ?? pathApi.join(homeDir, 'AppData', 'Roaming');
        return pathApi.join(
          appData,
          'Code',
          'User',
          'globalStorage',
          ...extStorageSubpath,
        );
      }
      if (platform === 'darwin') {
        return pathApi.join(
          homeDir,
          'Library',
          'Application Support',
          'Code',
          'User',
          'globalStorage',
          ...extStorageSubpath,
        );
      }
      const xdgConfig =
        nonEmptyEnv(env, 'XDG_CONFIG_HOME') ?? pathApi.join(homeDir, '.config');
      return pathApi.join(
        xdgConfig,
        'Code',
        'User',
        'globalStorage',
        ...extStorageSubpath,
      );
    }

    case 'zed': {
      if (platform === 'win32') {
        const appData =
          nonEmptyEnv(env, 'APPDATA') ?? pathApi.join(homeDir, 'AppData', 'Roaming');
        return pathApi.join(appData, 'Zed', 'settings.json');
      }
      const xdgConfig =
        nonEmptyEnv(env, 'XDG_CONFIG_HOME') ?? pathApi.join(homeDir, '.config');
      return pathApi.join(xdgConfig, 'zed', 'settings.json');
    }

    case 'antigravity':
      return pathApi.join(homeDir, '.gemini', 'antigravity', 'mcp_config.json');
  }
}

/**
 * Builds native IDE protocol deeplinks (`cursor://`, `vscode:`), Web AI connector URLs,
 * and the base64url `#ff_mcp_bridge=<b64>` payload for 1-click browser synchronization.
 */
export function buildMcpProtocolDeeplinks(
  target: McpConnectionTarget,
): McpProtocolDeeplinks {
  const serverName = normalizeServerName(target.serverName);
  const bearer =
    target.bearerToken !== undefined && target.bearerToken.trim().length > 0
      ? target.bearerToken.trim()
      : undefined;

  const cursorEntry: Record<string, unknown> = {
    url: target.mcpUrl,
    ...(bearer !== undefined
      ? { headers: { Authorization: `Bearer ${bearer}` } }
      : {}),
  };
  const cursorConfigB64 = Buffer.from(JSON.stringify(cursorEntry), 'utf8').toString(
    'base64',
  );
  const cursorDeeplink = `cursor://anysphere.cursor-deeplink/mcp/install?name=${encodeURIComponent(serverName)}&config=${cursorConfigB64}`;

  const vscodeEntry: Record<string, unknown> = {
    name: serverName,
    type: 'http',
    url: target.mcpUrl,
    ...(bearer !== undefined
      ? { headers: { Authorization: `Bearer ${bearer}` } }
      : {}),
  };
  const vscodeDeeplink = `vscode:mcp/install?${encodeURIComponent(JSON.stringify(vscodeEntry))}`;

  // Security Mandate: NEVER serialize secret-path URLs, clientSecret, bearerToken, or approvalPin
  // into external URL hashes. `ff_bridge=1` is a pure non-secret trigger flag; the extension reads
  // credentials strictly from its private `chrome.storage.local` / internal `defaultConfig.json`.
  const webBridgeAutoFillHash = 'ff_bridge=1';

  return {
    cursorDeeplink,
    vscodeDeeplink,
    claudeWebConnectorsUrl: 'https://claude.ai/settings/connectors',
    chatgptConnectorsUrl: 'https://chatgpt.com/#settings/Connectors',
    geminiWebExtensionsUrl: 'https://gemini.google.com/app',
    webBridgeAutoFillHash,
  };
}

function buildNodeStdioToHttpBridgeScript(): string {
  return [
    '#!/usr/bin/env node',
    "import { createInterface } from 'node:readline';",
    '',
    'const targetUrl = process.argv[2] || process.env.FOLDERFORGE_MCP_URL || "";',
    'const bearerToken = process.env.FOLDERFORGE_BEARER_TOKEN || process.env.FF_MCP_BEARER || "";',
    '',
    'if (!targetUrl) {',
    '  process.stderr.write("[FolderForge MCP Bridge] Missing FOLDERFORGE_MCP_URL or CLI URL argument.\\n");',
    '  process.exit(1);',
    '}',
    '',
    'let mcpSessionId = "";',
    'let queue = Promise.resolve();',
    '',
    'function extractSseJsonPayloads(rawText) {',
    '  const outputs = [];',
    '  const blocks = rawText.split(/\\r?\\n\\r?\\n/);',
    '  for (const block of blocks) {',
    '    const dataLines = [];',
    '    for (const line of block.split(/\\r?\\n/)) {',
    '      if (line.startsWith("data:")) {',
    '        dataLines.push(line.slice(5).trimStart());',
    '      }',
    '    }',
    '    if (dataLines.length > 0) {',
    '      const joined = dataLines.join("\\n").trim();',
    '      if (joined && joined !== "[DONE]") {',
    '        outputs.push(joined);',
    '      }',
    '    }',
    '  }',
    '  return outputs;',
    '}',
    '',
    'async function forwardJsonRpcLine(line) {',
    '  const trimmed = line.trim();',
    '  if (!trimmed) return;',
    '  let parsed = null;',
    '  try {',
    '    parsed = JSON.parse(trimmed);',
    '  } catch {',
    '    return;',
    '  }',
    '  const hasRequestId = parsed && typeof parsed === "object" && "id" in parsed && parsed.id !== undefined && parsed.id !== null;',
    '  const headers = {',
    '    "Content-Type": "application/json",',
    '    "Accept": "application/json, text/event-stream",',
    '  };',
    '  if (bearerToken) {',
    '    headers["Authorization"] = `Bearer ${bearerToken}`;',
    '  }',
    '  if (mcpSessionId) {',
    '    headers["Mcp-Session-Id"] = mcpSessionId;',
    '  }',
    '  try {',
    '    const res = await fetch(targetUrl, {',
    '      method: "POST",',
    '      headers,',
    '      body: trimmed,',
    '    });',
    '    const sid = res.headers.get("mcp-session-id");',
    '    if (sid) {',
    '      mcpSessionId = sid;',
    '    }',
    '    if (res.status === 202 || res.status === 204) {',
    '      return;',
    '    }',
    '    const contentType = (res.headers.get("content-type") || "").toLowerCase();',
    '    const bodyText = await res.text();',
    '    if (!res.ok) {',
    '      if (hasRequestId) {',
    '        process.stdout.write(JSON.stringify({',
    '          jsonrpc: "2.0",',
    '          id: parsed.id,',
    '          error: { code: -32000, message: `FolderForge HTTP ${res.status}: ${bodyText.slice(0, 300)}` },',
    '        }) + "\\n");',
    '      }',
    '      return;',
    '    }',
    '    if (contentType.includes("text/event-stream")) {',
    '      for (const item of extractSseJsonPayloads(bodyText)) {',
    '        try {',
    '          process.stdout.write(JSON.stringify(JSON.parse(item)) + "\\n");',
    '        } catch {',
    '          // Ignore non-JSON SSE keepalive payloads',
    '        }',
    '      }',
    '      return;',
    '    }',
    '    if (bodyText.trim()) {',
    '      const normalized = JSON.stringify(JSON.parse(bodyText));',
    '      process.stdout.write(normalized + "\\n");',
    '    }',
    '  } catch (err) {',
    '    if (hasRequestId) {',
    '      const message = err instanceof Error ? err.message : String(err);',
    '      process.stdout.write(JSON.stringify({',
    '        jsonrpc: "2.0",',
    '        id: parsed.id,',
    '        error: { code: -32000, message: `FolderForge bridge network error: ${message}` },',
    '      }) + "\\n");',
    '    }',
    '  }',
    '}',
    '',
    'const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });',
    'rl.on("line", (line) => {',
    '  queue = queue.then(() => forwardJsonRpcLine(line));',
    '});',
    'rl.on("close", () => {',
    '  queue.finally(() => process.exit(0));',
    '});',
    '',
  ].join('\n');
}

function parseJsonObjectLenient(rawText: string): Record<string, unknown> {
  const withoutBom = rawText.replace(/^\uFEFF/, '').trim();
  if (withoutBom.length === 0) {
    return {};
  }
  const parsed: unknown = JSON.parse(withoutBom);
  if (!isPlainObject(parsed)) {
    throw new Error('Root JSON configuration must be an object.');
  }
  return parsed;
}

const TOML_SECTION_HEADER_RE =
  /^\s*\[(?:\[)?((?:[^\]"']|"[^"]*"|'[^']*')+)\](?:\])?\s*(?:#.*)?$/;

function matchesTomlMcpServerSection(
  rawSectionName: string,
  safeKey: string,
): { exact: boolean; exactOrChild: boolean } {
  const normalized = rawSectionName.trim().replace(/\s*\.\s*/g, '.');
  const candidates = [
    `mcp_servers.${safeKey}`,
    `mcp_servers."${safeKey}"`,
    `mcp_servers.'${safeKey}'`,
  ];
  const exact = candidates.includes(normalized);
  const exactOrChild =
    exact || candidates.some((prefix) => normalized.startsWith(`${prefix}.`));
  return { exact, exactOrChild };
}

function extractCodexTomlCurrentUrl(
  rawToml: string,
  serverName: string,
): { exists: boolean; url?: string } {
  const safeKey = sanitizeTomlServerKey(serverName);
  const lines = rawToml.split(/\r?\n/);
  let inTargetSection = false;
  let exists = false;

  for (const line of lines) {
    const headerMatch = TOML_SECTION_HEADER_RE.exec(line);
    if (headerMatch !== null && headerMatch[1] !== undefined) {
      const matchInfo = matchesTomlMcpServerSection(headerMatch[1], safeKey);
      if (matchInfo.exact) {
        inTargetSection = true;
        exists = true;
      } else {
        inTargetSection = false;
      }
      continue;
    }

    if (!inTargetSection) {
      continue;
    }

    const basicUrlMatch = /^\s*url\s*=\s*"((?:[^"\\]|\\.)*)"\s*(?:#.*)?$/.exec(line);
    if (basicUrlMatch !== null && basicUrlMatch[1] !== undefined) {
      return {
        exists: true,
        url: unescapeTomlBasicString(basicUrlMatch[1]),
      };
    }

    const literalUrlMatch = /^\s*url\s*=\s*'([^']*)'\s*(?:#.*)?$/.exec(line);
    if (literalUrlMatch !== null && literalUrlMatch[1] !== undefined) {
      return {
        exists: true,
        url: literalUrlMatch[1],
      };
    }
  }

  return { exists };
}

function upsertCodexTomlServerBlock(
  rawToml: string,
  target: McpConnectionTarget,
): { updatedToml: string; hadExistingEntry: boolean } {
  const safeKey = sanitizeTomlServerKey(target.serverName);
  const escapedUrl = escapeTomlBasicString(target.mcpUrl);
  const bearer =
    target.bearerToken !== undefined && target.bearerToken.trim().length > 0
      ? target.bearerToken.trim()
      : undefined;

  const blockLines: string[] = [
    `[mcp_servers.${safeKey}]`,
    `url = "${escapedUrl}"`,
  ];
  if (bearer !== undefined) {
    blockLines.push(
      `http_headers = { Authorization = "${escapeTomlBasicString(`Bearer ${bearer}`)}" }`,
    );
  }
  const newBlock = blockLines.join('\n');

  const withoutBom = rawToml.replace(/^\uFEFF/, '');
  if (withoutBom.trim().length === 0) {
    return {
      updatedToml: `${newBlock}\n`,
      hadExistingEntry: false,
    };
  }

  const lines = withoutBom.split(/\r?\n/);
  const keptLines: string[] = [];
  let skippingTarget = false;
  let hadExistingEntry = false;
  let inserted = false;

  for (const line of lines) {
    const headerMatch = TOML_SECTION_HEADER_RE.exec(line);
    if (headerMatch !== null && headerMatch[1] !== undefined) {
      const { exactOrChild: isTargetSection } = matchesTomlMcpServerSection(
        headerMatch[1],
        safeKey,
      );
      if (isTargetSection) {
        if (!inserted) {
          keptLines.push(...blockLines);
          inserted = true;
        }
        skippingTarget = true;
        hadExistingEntry = true;
        continue;
      }
      if (skippingTarget) {
        if (keptLines.length > 0 && keptLines[keptLines.length - 1] !== '') {
          keptLines.push('');
        }
        skippingTarget = false;
      }
    }

    if (!skippingTarget) {
      keptLines.push(line);
    }
  }

  if (!inserted) {
    while (keptLines.length > 0 && keptLines[keptLines.length - 1] === '') {
      keptLines.pop();
    }
    if (keptLines.length > 0) {
      keptLines.push('');
    }
    keptLines.push(...blockLines);
  }

  const joined = keptLines.join('\n').replace(/\n*$/, '\n');
  return {
    updatedToml: joined,
    hadExistingEntry,
  };
}

function readExistingClientServerInfo(
  clientId: LocalMcpClientId,
  configPath: string,
  serverName: string,
): { exists: boolean; currentUrl?: string } {
  if (!safeIsFile(configPath)) {
    return { exists: false };
  }

  try {
    const raw = readFileSync(configPath, 'utf8');
    if (clientId === 'codex-cli') {
      const parsed = extractCodexTomlCurrentUrl(raw, serverName);
      return {
        exists: parsed.exists,
        ...(parsed.url !== undefined ? { currentUrl: parsed.url } : {}),
      };
    }

    const root = parseJsonObjectLenient(raw);
    const containerKey =
      clientId === 'vscode'
        ? 'servers'
        : clientId === 'zed'
          ? 'context_servers'
          : 'mcpServers';
    const container = root[containerKey];
    if (!isPlainObject(container)) {
      return { exists: false };
    }

    const entry = container[serverName];
    if (!isPlainObject(entry)) {
      return { exists: false };
    }

    let detectedUrl: string | undefined;
    if (clientId === 'gemini-cli') {
      if (typeof entry['httpUrl'] === 'string') {
        detectedUrl = entry['httpUrl'];
      } else if (typeof entry['url'] === 'string') {
        detectedUrl = entry['url'];
      }
    } else if (clientId === 'windsurf' || clientId === 'antigravity') {
      if (typeof entry['serverUrl'] === 'string') {
        detectedUrl = entry['serverUrl'];
      } else if (typeof entry['url'] === 'string') {
        detectedUrl = entry['url'];
      }
    } else if (clientId === 'claude-desktop') {
      const args = entry['args'];
      if (Array.isArray(args)) {
        for (const arg of args) {
          if (
            typeof arg === 'string' &&
            (arg.startsWith('http://') || arg.startsWith('https://'))
          ) {
            detectedUrl = arg;
            break;
          }
        }
      }
      if (detectedUrl === undefined && isPlainObject(entry['env'])) {
        const envUrl = entry['env']['FOLDERFORGE_MCP_URL'];
        if (typeof envUrl === 'string') {
          detectedUrl = envUrl;
        }
      }
      if (detectedUrl === undefined && typeof entry['url'] === 'string') {
        detectedUrl = entry['url'];
      }
    } else if (typeof entry['url'] === 'string') {
      detectedUrl = entry['url'];
    }

    return {
      exists: true,
      ...(detectedUrl !== undefined ? { currentUrl: detectedUrl } : {}),
    };
  } catch {
    return { exists: false };
  }
}

/**
 * Inspects all 11 local MCP clients on the host (or simulated `ctx`) without mutating disk.
 */
export function inspectLocalMcpClients(
  target: McpConnectionTarget,
  ctx?: HostEnvContext,
): DetectedMcpClientStatus[] {
  const { pathApi } = resolveHostContext(ctx);
  const serverName = normalizeServerName(target.serverName);
  const deeplinks = buildMcpProtocolDeeplinks(target);

  return ALL_LOCAL_MCP_CLIENT_IDS.map((clientId): DetectedMcpClientStatus => {
    const desc = CLIENT_DESCRIPTORS[clientId];
    const configPath = resolveMcpClientConfigPath(clientId, ctx);
    const parentDir = pathApi.dirname(configPath);
    const parentDirExists = safeIsDirectory(parentDir);
    const configFileExists = safeIsFile(configPath);
    const existing = readExistingClientServerInfo(clientId, configPath, serverName);

    const expectedUrl =
      clientId === 'gemini-cli' || clientId === 'antigravity'
        ? (target.geminiMcpUrl ?? target.mcpUrl)
        : target.mcpUrl;
    const alreadyConfigured =
      existing.exists && existing.currentUrl === expectedUrl;

    let deeplinkUrl: string | undefined;
    if (clientId === 'cursor') {
      deeplinkUrl = deeplinks.cursorDeeplink;
    } else if (clientId === 'vscode') {
      deeplinkUrl = deeplinks.vscodeDeeplink;
    }

    return {
      id: clientId,
      label: desc.label,
      kind: desc.kind,
      configPath,
      parentDirExists,
      configFileExists,
      alreadyConfigured,
      ...(existing.currentUrl !== undefined
        ? { currentUrl: existing.currentUrl }
        : {}),
      supportsNativeDeeplink: desc.supportsNativeDeeplink,
      ...(deeplinkUrl !== undefined ? { deeplinkUrl } : {}),
    };
  });
}

function atomicWriteFile(
  filePath: string,
  content: string | Buffer,
  platform: NodeJS.Platform,
  pathApi: PlatformPathApi,
): void {
  const parentDir = pathApi.dirname(filePath);
  mkdirSync(parentDir, { recursive: true });

  const suffix = `${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
  const tmpPath = `${filePath}.folderforge.${suffix}`;

  try {
    writeFileSync(tmpPath, content, { mode: 0o600 });
    if (platform !== 'win32') {
      try {
        chmodSync(tmpPath, 0o600);
      } catch {
        // Ignore chmod errors on non-POSIX virtual filesystems
      }
    }
    try {
      renameSync(tmpPath, filePath);
    } catch (renameErr: unknown) {
      if (platform === 'win32') {
        copyFileSync(tmpPath, filePath);
        unlinkSync(tmpPath);
      } else {
        throw renameErr;
      }
    }
  } catch (err: unknown) {
    try {
      if (existsSync(tmpPath)) {
        unlinkSync(tmpPath);
      }
    } catch {
      // Ignore cleanup failure
    }
    throw err;
  }
}

function buildJsonClientUpdatedContent(
  clientId: Exclude<LocalMcpClientId, 'codex-cli'>,
  existingObj: Record<string, unknown>,
  target: McpConnectionTarget,
  configPath: string,
  ctx?: HostEnvContext,
): {
  serialized: string;
  hadExistingEntry: boolean;
  bridgeScript?: { path: string; content: string };
} {
  const { pathApi } = resolveHostContext(ctx);
  const serverName = normalizeServerName(target.serverName);
  const bearer =
    target.bearerToken !== undefined && target.bearerToken.trim().length > 0
      ? target.bearerToken.trim()
      : undefined;
  const authHeaders =
    bearer !== undefined ? { headers: { Authorization: `Bearer ${bearer}` } } : {};

  const containerKey =
    clientId === 'vscode'
      ? 'servers'
      : clientId === 'zed'
        ? 'context_servers'
        : 'mcpServers';
  const prevContainerRaw = existingObj[containerKey];
  if (prevContainerRaw !== undefined && !isPlainObject(prevContainerRaw)) {
    throw new Error(
      `Existing "${containerKey}" property in ${configPath} is not a JSON object.`,
    );
  }
  const prevContainer: Record<string, unknown> = isPlainObject(prevContainerRaw)
    ? { ...prevContainerRaw }
    : {};
  const hadExistingEntry = Object.prototype.hasOwnProperty.call(
    prevContainer,
    serverName,
  );

  let serverEntry: Record<string, unknown>;
  let bridgeScript: { path: string; content: string } | undefined;

  switch (clientId) {
    case 'vscode':
      serverEntry = {
        type: 'http',
        url: target.mcpUrl,
        ...authHeaders,
      };
      break;

    case 'cursor':
    case 'claude-code':
      serverEntry = {
        type: 'http',
        url: target.mcpUrl,
        ...authHeaders,
      };
      break;

    case 'cline':
      serverEntry = {
        type: 'streamableHttp',
        url: target.mcpUrl,
        disabled: false,
        alwaysAllow: [],
        ...authHeaders,
      };
      break;

    case 'roo-code':
      serverEntry = {
        type: 'streamable-http',
        url: target.mcpUrl,
        disabled: false,
        alwaysAllow: [],
        ...authHeaders,
      };
      break;

    case 'zed':
      serverEntry = {
        url: target.mcpUrl,
        ...authHeaders,
      };
      break;

    case 'gemini-cli': {
      const geminiUrl = target.geminiMcpUrl ?? target.mcpUrl;
      serverEntry = {
        httpUrl: geminiUrl,
        ...authHeaders,
      };
      break;
    }

    case 'antigravity': {
      const geminiUrl = target.geminiMcpUrl ?? target.mcpUrl;
      serverEntry = {
        serverUrl: geminiUrl,
        ...authHeaders,
      };
      break;
    }

    case 'windsurf':
      serverEntry = {
        serverUrl: target.mcpUrl,
        ...authHeaders,
      };
      break;

    case 'claude-desktop': {
      const bridgePath = pathApi.join(
        pathApi.dirname(configPath),
        CLAUDE_STDIO_BRIDGE_FILENAME,
      );
      const useCurrentExecPath =
        ctx?.platform === undefined || ctx.platform === process.platform;
      const nodeCommand = useCurrentExecPath ? process.execPath || 'node' : 'node';
      serverEntry = {
        command: nodeCommand,
        args: [bridgePath, target.mcpUrl],
        ...(bearer !== undefined
          ? { env: { FF_MCP_BEARER: bearer } }
          : {}),
      };
      bridgeScript = {
        path: bridgePath,
        content: buildNodeStdioToHttpBridgeScript(),
      };
      break;
    }
  }

  const nextRoot: Record<string, unknown> = {
    ...existingObj,
    [containerKey]: {
      ...prevContainer,
      [serverName]: serverEntry,
    },
  };

  return {
    serialized: `${JSON.stringify(nextRoot, null, 2)}\n`,
    hadExistingEntry,
    ...(bridgeScript !== undefined ? { bridgeScript } : {}),
  };
}

/**
 * Safely installs or updates the FolderForge MCP server entry across detected (or explicitly selected)
 * local MCP clients using `.folderforge.bak` backups and atomic `0o600` temp-file renames.
 */
export function autoInstallLocalMcpClients(
  target: McpConnectionTarget,
  options?: AutoInstallLocalMcpOptions,
): AutoInstallClientResult[] {
  const ctx = options?.ctx;
  const { platform, pathApi } = resolveHostContext(ctx);
  const explicitClients = options?.clients;
  const createIfMissing = options?.createIfMissing !== false;
  const clientIds: readonly LocalMcpClientId[] =
    explicitClients !== undefined ? explicitClients : ALL_LOCAL_MCP_CLIENT_IDS;

  return clientIds.map((clientId): AutoInstallClientResult => {
    const desc = CLIENT_DESCRIPTORS[clientId];
    const configPath = resolveMcpClientConfigPath(clientId, ctx);
    const parentDir = pathApi.dirname(configPath);
    const parentDirExists = safeIsDirectory(parentDir);
    const configFileExists = safeIsFile(configPath);

    if (explicitClients === undefined) {
      if (!parentDirExists && !configFileExists) {
        return {
          id: clientId,
          label: desc.label,
          ok: true,
          action: 'skipped',
          configPath,
          messageVi: `Bỏ qua ${desc.label} vì chưa phát hiện thư mục cấu hình trên máy.`,
        };
      }
    } else if (!parentDirExists && !configFileExists && !createIfMissing) {
      return {
        id: clientId,
        label: desc.label,
        ok: true,
        action: 'skipped',
        configPath,
        messageVi: `Bỏ qua ${desc.label} vì tệp cấu hình chưa tồn tại (createIfMissing=false).`,
      };
    }

    try {
      let rawExisting = '';
      if (configFileExists) {
        rawExisting = readFileSync(configPath, 'utf8');
      }

      let updatedContent: string;
      let hadExistingEntry = false;
      let bridgeScriptToWrite: { path: string; content: string } | undefined;

      if (clientId === 'codex-cli') {
        const tomlResult = upsertCodexTomlServerBlock(rawExisting, target);
        updatedContent = tomlResult.updatedToml;
        hadExistingEntry = tomlResult.hadExistingEntry;
      } else {
        const existingObj = configFileExists
          ? parseJsonObjectLenient(rawExisting)
          : {};
        const jsonResult = buildJsonClientUpdatedContent(
          clientId,
          existingObj,
          target,
          configPath,
          ctx,
        );
        updatedContent = jsonResult.serialized;
        hadExistingEntry = jsonResult.hadExistingEntry;
        bridgeScriptToWrite = jsonResult.bridgeScript;
      }

      let backupPath: string | undefined;
      if (configFileExists) {
        backupPath = `${configPath}${BACKUP_SUFFIX}`;
        copyFileSync(configPath, backupPath);
        if (platform !== 'win32') {
          try {
            chmodSync(backupPath, 0o600);
          } catch {
            // Ignore chmod errors
          }
        }
      }

      if (bridgeScriptToWrite !== undefined) {
        atomicWriteFile(
          bridgeScriptToWrite.path,
          bridgeScriptToWrite.content,
          platform,
          pathApi,
        );
      }

      atomicWriteFile(configPath, updatedContent, platform, pathApi);

      const action: 'installed' | 'updated' = hadExistingEntry
        ? 'updated'
        : 'installed';
      const verbVi = action === 'updated' ? 'Đã cập nhật' : 'Đã cài đặt';

      return {
        id: clientId,
        label: desc.label,
        ok: true,
        action,
        configPath,
        ...(backupPath !== undefined ? { backupPath } : {}),
        messageVi: `${verbVi} MCP "${normalizeServerName(target.serverName)}" cho ${desc.label} tại ${configPath}.`,
      };
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      return {
        id: clientId,
        label: desc.label,
        ok: false,
        action: 'failed',
        configPath,
        messageVi: `Không thể ghi cấu hình MCP cho ${desc.label}: ${errMsg}`,
        error: errMsg,
      };
    }
  });
}

const CRC32_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let crc = i;
    for (let bit = 0; bit < 8; bit++) {
      crc =
        (crc & 1) !== 0
          ? (0xedb88320 ^ (crc >>> 1)) >>> 0
          : (crc >>> 1) >>> 0;
    }
    table[i] = crc >>> 0;
  }
  return table;
})();

function computeCrc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    const byte = data[i] ?? 0;
    const lookup = CRC32_TABLE[(crc ^ byte) & 0xff] ?? 0;
    crc = (lookup ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function normalizeZipEntryPath(rawPath: string): string {
  const normalized = rawPath
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/^\.\//, '');
  const segments = normalized
    .split('/')
    .filter((seg) => seg.length > 0 && seg !== '.');
  for (const seg of segments) {
    if (seg === '..') {
      throw new Error(`Invalid relative traversal in ZIP entry path: "${rawPath}"`);
    }
  }
  if (segments.length === 0) {
    throw new Error(`Empty ZIP entry path: "${rawPath}"`);
  }
  return segments.join('/');
}

function getDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, Math.min(2107, date.getUTCFullYear()));
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const hours = date.getUTCHours();
  const minutes = date.getUTCMinutes();
  const seconds = Math.floor(date.getUTCSeconds() / 2);

  const dosTime = ((hours << 11) | (minutes << 5) | seconds) & 0xffff;
  const dosDate = (((year - 1980) << 9) | (month << 5) | day) & 0xffff;
  return { dosTime, dosDate };
}

/**
 * Pure TypeScript PKZIP builder supporting UTF-8 filenames (`0x0800`), CRC-32,
 * Store (`0`) and Deflate (`8`) compression with zero external dependencies.
 */
export function buildZipArchive(entries: Array<ZipArchiveEntry>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  const { dosTime, dosDate } = getDosDateTime(new Date());
  let currentOffset = 0;

  for (const entry of entries) {
    const cleanPath = normalizeZipEntryPath(entry.path);
    const nameBuf: Buffer = Buffer.from(cleanPath, 'utf8');
    const rawBuf: Buffer =
      typeof entry.content === 'string'
        ? Buffer.from(entry.content, 'utf8')
        : Buffer.from(entry.content);

    const crc = computeCrc32(rawBuf);
    let method = 0;
    let payloadBuf: Buffer = rawBuf;

    if (rawBuf.length > 64) {
      const deflated: Buffer = Buffer.from(deflateRawSync(rawBuf, { level: 9 }));
      if (deflated.length < rawBuf.length) {
        method = 8;
        payloadBuf = deflated;
      }
    }

    const localHeader: Buffer = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // Local File Header signature
    localHeader.writeUInt16LE(20, 4); // Version needed to extract (2.0)
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename bit flag
    localHeader.writeUInt16LE(method, 8); // Compression method (0=store, 8=deflate)
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payloadBuf.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // Extra field length

    const centralHeader: Buffer = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // Central Directory File Header signature
    centralHeader.writeUInt16LE(0x0314, 4); // Version made by UNIX / PKZIP 2.0
    centralHeader.writeUInt16LE(20, 6); // Version needed to extract
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 filename bit flag
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(payloadBuf.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // Extra field length
    centralHeader.writeUInt16LE(0, 32); // File comment length
    centralHeader.writeUInt16LE(0, 34); // Disk number start
    centralHeader.writeUInt16LE(0, 36); // Internal file attributes
    centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38); // External POSIX rw-r--r--
    centralHeader.writeUInt32LE(currentOffset, 42); // Offset of local header

    localParts.push(localHeader, nameBuf, payloadBuf);
    centralParts.push(centralHeader, nameBuf);

    currentOffset += localHeader.length + nameBuf.length + payloadBuf.length;
  }

  const centralDirBuf: Buffer = Buffer.concat(centralParts);
  const eocd: Buffer = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // End of Central Directory signature
  eocd.writeUInt16LE(0, 4); // Number of this disk
  eocd.writeUInt16LE(0, 6); // Disk where central directory starts
  eocd.writeUInt16LE(entries.length, 8); // Entries on this disk
  eocd.writeUInt16LE(entries.length, 10); // Total entries
  eocd.writeUInt32LE(centralDirBuf.length, 12); // Size of central directory
  eocd.writeUInt32LE(currentOffset, 16); // Offset of start of central directory
  eocd.writeUInt16LE(0, 20); // Comment length

  const archiveParts: Buffer[] = [...localParts, centralDirBuf, eocd];
  return Buffer.concat(archiveParts);
}

/**
 * Builds a ready-to-install `.mcpb` bundle (ZIP archive with MCPB v0.2 `manifest.json`,
 * zero-dependency Node >=22 Streamable HTTP proxy `server/index.mjs`, and bilingual `README.md`)
 * for Claude Desktop 1-click installation.
 */
export function buildClaudeDesktopMcpbBundle(
  target: McpConnectionTarget,
): Buffer {
  const serverName = normalizeServerName(target.serverName);
  const bearer =
    target.bearerToken !== undefined && target.bearerToken.trim().length > 0
      ? target.bearerToken.trim()
      : undefined;

  const envMap: Record<string, string> = {
    FOLDERFORGE_MCP_URL: target.mcpUrl,
    ...(bearer !== undefined ? { FOLDERFORGE_BEARER_TOKEN: bearer } : {}),
  };

  const manifest = {
    manifest_version: '0.2',
    name: serverName,
    display_name: 'FolderForge Full-Body AI Gateway',
    version: FOLDERFORGE_VERSION,
    description:
      'Cầu nối Streamable HTTP 1-Click kết nối Claude Desktop trực tiếp tới FolderForge Full-Body AI Gateway (không phụ thuộc npm/npx).',
    author: {
      name: 'FolderForge',
    },
    server: {
      type: 'node',
      entry_point: 'server/index.mjs',
      mcp_config: {
        command: 'node',
        args: ['${__dirname}/server/index.mjs'],
        env: envMap,
      },
    },
  };

  const readme = [
    '# FolderForge Full-Body AI Gateway (`.mcpb` Bundle)',
    '',
    '## Hướng dẫn cài đặt nhanh (Tiếng Việt)',
    '1. Mở **Claude Desktop** -> **Settings** -> **Extensions** (hoặc nhấp đúp trực tiếp vào tệp `.mcpb`).',
    '2. Chọn gói `.mcpb` này để cài đặt tức thì mà không cần gõ lệnh hay tải gói qua `npx`.',
    `3. Máy chủ MCP **${serverName}** sẽ tự động kết nối tới \`${target.mcpUrl}\`.`,
    '',
    '## Quick Install Guide (English)',
    '1. Open **Claude Desktop** -> **Settings** -> **Extensions** (or double-click this `.mcpb` archive).',
    '2. Confirm installation to activate the zero-dependency Node.js >=22 Streamable HTTP proxy.',
    `3. Connected endpoint: \`${target.mcpUrl}\`.`,
    '',
  ].join('\n');

  return buildZipArchive([
    {
      path: 'manifest.json',
      content: `${JSON.stringify(manifest, null, 2)}\n`,
    },
    {
      path: 'server/index.mjs',
      content: buildNodeStdioToHttpBridgeScript(),
    },
    {
      path: 'README.md',
      content: readme,
    },
  ]);
}

function buildExtensionDefaultConfigPayload(
  target: McpConnectionTarget,
  dashboardOrigin?: string,
): Record<string, unknown> {
  const serverName = normalizeServerName(target.serverName);
  const geminiMcpUrl = target.geminiMcpUrl ?? target.mcpUrl;
  const oauth = target.builtinOAuth;

  return {
    v: 1,
    serverName,
    mcpUrl: target.mcpUrl,
    geminiMcpUrl,
    ...(target.bearerToken !== undefined && target.bearerToken.trim().length > 0
      ? { bearerToken: target.bearerToken.trim() }
      : {}),
    ...(dashboardOrigin !== undefined && dashboardOrigin.trim().length > 0
      ? { dashboardOrigin: dashboardOrigin.trim() }
      : {}),
    ...(oauth !== undefined ? { oauth } : {}),
    fields: {
      '01_serverName': serverName,
      '02_mcpUrl': target.mcpUrl,
      '03_geminiMcpUrl': geminiMcpUrl,
      '04_clientId': oauth?.clientId ?? '',
      '05_clientSecret': oauth?.clientSecret ?? '',
      '06_authorizationUrl': oauth?.authorizationUrl ?? '',
      '07_tokenUrl': oauth?.tokenUrl ?? '',
      '08_scopes': oauth?.scopes ?? '',
      registrationUrl: oauth?.registrationUrl ?? '',
      discoveryUrl: oauth?.discoveryUrl ?? '',
      approvalPin: oauth?.approvalPin ?? '',
    },
  };
}

function buildExtensionBackgroundJs(): string {
  return `'use strict';

const STORAGE_KEY = 'ffBridgeConfig';

async function loadEmbeddedDefaultConfig() {
  try {
    const url = chrome.runtime.getURL('defaultConfig.json');
    const res = await fetch(url);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function getMergedConfig() {
  const defaults = (await loadEmbeddedDefaultConfig()) || {};
  const storedWrap = await chrome.storage.local.get(STORAGE_KEY);
  const stored = storedWrap && storedWrap[STORAGE_KEY] ? storedWrap[STORAGE_KEY] : {};
  return Object.assign({}, defaults, stored, {
    oauth: Object.assign({}, defaults.oauth || {}, stored.oauth || {}),
  });
}

chrome.runtime.onInstalled.addListener(async () => {
  const defaults = await loadEmbeddedDefaultConfig();
  if (defaults) {
    const existing = await chrome.storage.local.get(STORAGE_KEY);
    if (!existing || !existing[STORAGE_KEY]) {
      await chrome.storage.local.set({ [STORAGE_KEY]: defaults });
    }
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message !== 'object') {
    return false;
  }

  if (message.type === 'FF_GET_CONFIG') {
    getMergedConfig()
      .then((config) => sendResponse({ ok: true, config }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (message.type === 'FF_SAVE_CONFIG' && message.config && typeof message.config === 'object') {
    getMergedConfig()
      .then(async (current) => {
        const merged = Object.assign({}, current, message.config, {
          oauth: Object.assign({}, current.oauth || {}, message.config.oauth || {}),
          updatedAt: new Date().toISOString(),
        });
        await chrome.storage.local.set({ [STORAGE_KEY]: merged });
        sendResponse({ ok: true, config: merged });
      })
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  return false;
});
`;
}

function buildExtensionContentJs(): string {
  return `'use strict';

(function () {
  if (window.__FOLDERFORGE_WEB_BRIDGE_LOADED__) return;
  window.__FOLDERFORGE_WEB_BRIDGE_LOADED__ = true;

  const STORAGE_KEY = 'ffBridgeConfig';
  const PILL_HOST_ID = 'ff-tactical-bridge-host';
  const AI_HOSTS = [
    'gemini.google.com',
    'business.gemini.google',
    'claude.ai',
    'chatgpt.com',
  ];

  function consumeBridgeTriggerFromHash() {
    const rawHash = window.location.hash || '';
    if (!rawHash.includes('ff_bridge=1')) return false;
    try {
      const cleanedHash = rawHash
        .replace(/^#ff_bridge=1$/, '')
        .replace(/^#ff_bridge=1&/, '#')
        .replace(/&ff_bridge=1(?=&|$)/g, '');
      const nextUrl =
        window.location.pathname +
        window.location.search +
        (cleanedHash === '#' ? '' : cleanedHash);
      window.history.replaceState(window.history.state, '', nextUrl);
    } catch {
      // Ignore replaceState restrictions
    }
    return true;
  }

  async function fetchConfig() {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: 'FF_GET_CONFIG' }, (resp) => {
          if (resp && resp.ok && resp.config) {
            resolve(resp.config);
          } else {
            chrome.storage.local.get(STORAGE_KEY, (items) => {
              resolve((items && items[STORAGE_KEY]) || null);
            });
          }
        });
      } catch {
        resolve(null);
      }
    });
  }

  function isAiConnectorHost() {
    const host = window.location.hostname.toLowerCase();
    return AI_HOSTS.some((domain) => host === domain || host.endsWith('.' + domain));
  }

  function isGeminiHost() {
    const host = window.location.hostname.toLowerCase();
    return host.includes('gemini.google');
  }

  function setNativeFieldValue(el, value) {
    if (!el || value === undefined || value === null) return false;
    const strVal = String(value);
    if (!strVal) return false;

    const proto =
      el instanceof HTMLTextAreaElement
        ? window.HTMLTextAreaElement.prototype
        : window.HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    el.focus();
    if (descriptor && typeof descriptor.set === 'function') {
      descriptor.set.call(el, strVal);
    } else {
      el.value = strVal;
    }

    el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: strVal, inputType: 'insertText' }));
    el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    el.dispatchEvent(new FocusEvent('blur', { bubbles: true, composed: true }));
    return true;
  }

  function collectFieldContextText(el) {
    const parts = [];
    const attrs = ['aria-label', 'placeholder', 'name', 'id', 'data-testid'];
    for (const attr of attrs) {
      const val = el.getAttribute(attr);
      if (val) parts.push(val);
    }
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      for (const refId of labelledBy.split(/\\s+/)) {
        const labelNode = document.getElementById(refId);
        if (labelNode && labelNode.textContent) {
          parts.push(labelNode.textContent);
        }
      }
    }
    if (el.id) {
      try {
        const explicitLabel = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
        if (explicitLabel && explicitLabel.textContent) {
          parts.push(explicitLabel.textContent);
        }
      } catch {
        // Ignore selector escape edge cases
      }
    }
    const closestLabel = el.closest('label');
    if (closestLabel && closestLabel.textContent) {
      parts.push(closestLabel.textContent);
    }
    const fieldWrapper = el.closest('mat-form-field, [role="group"], .form-field, div');
    if (fieldWrapper && fieldWrapper.textContent && fieldWrapper.textContent.length < 220) {
      parts.push(fieldWrapper.textContent);
    }
    return parts.join(' | ').toLowerCase();
  }

  function queryAllEditableInputs(root) {
    const results = [];
    const nodes = root.querySelectorAll('input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([disabled]), textarea:not([disabled])');
    for (const node of nodes) {
      const rect = node.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        results.push(node);
      }
    }
    const allEls = root.querySelectorAll('*');
    for (const el of allEls) {
      if (el.shadowRoot && el.id !== PILL_HOST_ID) {
        results.push(...queryAllEditableInputs(el.shadowRoot));
      }
    }
    return results;
  }

  function autoFillMcpConnectorForm(config) {
    if (!config) return { filledCount: 0, targetUrl: '' };
    const effectiveUrl = isGeminiHost()
      ? (config.geminiMcpUrl || config.mcpUrl || '')
      : (config.mcpUrl || '');
    const oauth = config.oauth || {};

    const rules = [
      {
        value: oauth.clientId,
        keywords: ['id ứng dụng', 'client id', 'oauth client id', 'application id'],
      },
      {
        value: oauth.clientSecret,
        keywords: ['mật khẩu ứng dụng', 'bí mật ứng dụng', 'client secret', 'oauth client secret', 'app secret'],
      },
      {
        value: oauth.authorizationUrl,
        keywords: ['url uỷ quyền', 'url ủy quyền', 'authorization url', 'authorize url', 'auth url', 'authorization endpoint'],
      },
      {
        value: oauth.tokenUrl,
        keywords: ['url mã thông báo', 'token url', 'token endpoint', 'access token url'],
      },
      {
        value: oauth.registrationUrl,
        keywords: ['url đăng ký', 'registration url', 'register url'],
      },
      {
        value: oauth.discoveryUrl,
        keywords: ['url khám phá', 'discovery url', 'well-known', 'metadata url'],
      },
      {
        value: oauth.scopes,
        keywords: ['phạm vi', 'scopes', 'oauth scopes', 'scope'],
      },
      {
        value: effectiveUrl,
        keywords: ['url máy chủ mcp', 'url máy chủ', 'địa chỉ máy chủ', 'mcp server url', 'server url', 'remote mcp', 'endpoint url', 'streamable http', 'sse url'],
      },
      {
        value: config.serverName || 'FolderForge',
        keywords: ['tên máy chủ', 'tên kết nối', 'server name', 'connector name', 'integration name', 'display name'],
      },
    ];

    const inputs = queryAllEditableInputs(document);
    const usedInputs = new Set();
    let filledCount = 0;

    for (const rule of rules) {
      if (!rule.value) continue;
      for (const input of inputs) {
        if (usedInputs.has(input)) continue;
        const hint = collectFieldContextText(input);
        if (rule.keywords.some((kw) => hint.includes(kw))) {
          if (setNativeFieldValue(input, rule.value)) {
            usedInputs.add(input);
            filledCount++;
            break;
          }
        }
      }
    }

    if (filledCount === 0 && effectiveUrl) {
      for (const input of inputs) {
        if (usedInputs.has(input)) continue;
        const hint = collectFieldContextText(input);
        if (input.type === 'url' || hint.includes('https://') || hint.includes('mcp')) {
          if (setNativeFieldValue(input, effectiveUrl)) {
            usedInputs.add(input);
            filledCount++;
            break;
          }
        }
      }
    }

    for (const input of inputs) {
      if (usedInputs.has(input)) continue;
      const hint = collectFieldContextText(input);
      if (
        (hint.includes('tên') || hint === 'name' || hint.includes('| name |')) &&
        !hint.includes('url') &&
        !hint.includes('id')
      ) {
        if (setNativeFieldValue(input, config.serverName || 'FolderForge')) {
          usedInputs.add(input);
          filledCount++;
          break;
        }
      }
    }

    return { filledCount, targetUrl: effectiveUrl };
  }

  function hasMcpDialogSignals() {
    if ((window.location.hash || '').includes('ff_bridge=1')) return true;
    if ((window.location.hash || '').toLowerCase().includes('connector')) return true;
    if (window.location.pathname.toLowerCase().includes('connector')) return true;

    const dialogs = document.querySelectorAll('[role="dialog"], mat-dialog-container, dialog[open]');
    for (const dlg of dialogs) {
      const txt = (dlg.textContent || '').toLowerCase();
      if (
        txt.includes('mcp') ||
        txt.includes('connector') ||
        txt.includes('url máy chủ') ||
        txt.includes('server url') ||
        txt.includes('client id') ||
        txt.includes('id ứng dụng')
      ) {
        return true;
      }
    }
    return false;
  }

  let statusTimer = null;

  function renderFloatingPill(config) {
    let host = document.getElementById(PILL_HOST_ID);
    if (!host) {
      host = document.createElement('div');
      host.id = PILL_HOST_ID;
      host.style.cssText = 'position:fixed;right:20px;bottom:20px;z-index:2147483646;';
      const shadow = host.attachShadow({ mode: 'open' });
      const pinText = config && config.oauth && config.oauth.approvalPin ? config.oauth.approvalPin : '';
      shadow.innerHTML = [
        '<style>',
        ':host {',
        '  --ff-bg: #0c1016;',
        '  --ff-surface: #131a24;',
        '  --ff-border: #232f40;',
        '  --ff-accent: #3be29a;',
        '  --ff-accent-hover: #5cebb0;',
        '  --ff-accent-border: #267a56;',
        '  --ff-text: #eef3f9;',
        '  --ff-muted: #9baabd;',
        '  --ff-ok: #3be29a;',
        '  font-family: "Plus Jakarta Sans", system-ui, -apple-system, sans-serif;',
        '}',
        '.pill {',
        '  display: flex;',
        '  align-items: center;',
        '  gap: 8px;',
        '  background: var(--ff-bg);',
        '  color: var(--ff-text);',
        '  border: 1px solid var(--ff-accent-border);',
        '  border-left: 3px solid var(--ff-accent);',
        '  border-radius: 6px;',
        '  padding: 8px 12px;',
        '  box-shadow: 0 12px 28px rgba(0, 0, 0, 0.55);',
        '  transition: transform 150ms ease, opacity 150ms ease;',
        '}',
        '.btn {',
        '  appearance: none;',
        '  background: var(--ff-accent);',
        '  color: #080a0e;',
        '  border: none;',
        '  border-radius: 4px;',
        '  padding: 7px 12px;',
        '  font-weight: 700;',
        '  font-size: 12.5px;',
        '  cursor: pointer;',
        '  letter-spacing: 0.01em;',
        '  transition: transform 120ms ease, opacity 120ms ease;',
        '}',
        '.btn:hover { background: var(--ff-accent-hover); transform: translateY(-1px); }',
        '.pin {',
        '  font-family: "JetBrains Mono", ui-monospace, monospace;',
        '  font-size: 11px;',
        '  background: var(--ff-surface);',
        '  color: var(--ff-muted);',
        '  border: 1px solid var(--ff-border);',
        '  border-radius: 4px;',
        '  padding: 4px 7px;',
        '}',
        '.status {',
        '  font-size: 11.5px;',
        '  color: var(--ff-ok);',
        '  max-width: 220px;',
        '}',
        '.close {',
        '  background: transparent;',
        '  color: var(--ff-muted);',
        '  border: none;',
        '  cursor: pointer;',
        '  font-size: 14px;',
        '  padding: 2px 4px;',
        '}',
        '</style>',
        '<div class="pill" role="region" aria-label="FolderForge MCP Auto-Fill">',
        '  <button type="button" class="btn" id="ff-autofill-btn">\u26A1 FolderForge: Tự điền MCP (1-Click)</button>',
        pinText ? ('  <span class="pin" title="Mã PIN phê duyệt OAuth">PIN: ' + pinText.replace(/[<>&"']/g, '') + '</span>') : '',
        '  <span class="status" id="ff-status-msg" aria-live="polite"></span>',
        '  <button type="button" class="close" id="ff-close-btn" title="Ẩn thanh công cụ">\u00D7</button>',
        '</div>',
      ].join('\\n');

      document.documentElement.appendChild(host);

      const btn = shadow.getElementById('ff-autofill-btn');
      const statusEl = shadow.getElementById('ff-status-msg');
      const closeBtn = shadow.getElementById('ff-close-btn');

      if (btn) {
        btn.addEventListener('click', async () => {
          const latest = await fetchConfig();
          const res = autoFillMcpConnectorForm(latest || config);
          if (res.targetUrl && navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(res.targetUrl).catch(() => {});
          }
          if (statusEl) {
            statusEl.textContent =
              res.filledCount > 0
                ? ('Đã điền ' + res.filledCount + ' trường & chép URL!')
                : 'Đã chép URL MCP vào bộ nhớ tạm!';
            clearTimeout(statusTimer);
            statusTimer = setTimeout(() => {
              statusEl.textContent = '';
            }, 4500);
          }
        });
      }

      if (closeBtn) {
        closeBtn.addEventListener('click', () => {
          host.remove();
        });
      }
    }
    return host;
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message && message.type === 'FF_TRIGGER_AUTOFILL') {
      fetchConfig().then((cfg) => {
        const res = autoFillMcpConnectorForm(cfg);
        sendResponse({ ok: true, filledCount: res.filledCount, targetUrl: res.targetUrl });
      });
      return true;
    }
    return false;
  });

  async function syncAndEvaluatePage() {
    if (!isAiConnectorHost()) return;
    const triggeredByHash = consumeBridgeTriggerFromHash();

    const config = await fetchConfig();
    if (triggeredByHash || hasMcpDialogSignals()) {
      renderFloatingPill(config);
    }

    if (triggeredByHash && config) {
      let attempts = 0;
      const timer = setInterval(() => {
        attempts++;
        const result = autoFillMcpConnectorForm(config);
        if (result.filledCount > 0 || attempts >= 8) {
          clearInterval(timer);
        }
      }, 450);
    }
  }

  let debounceTimer = null;
  const observer = new MutationObserver(() => {
    if (!isAiConnectorHost()) return;
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      if (hasMcpDialogSignals() && !document.getElementById(PILL_HOST_ID)) {
        fetchConfig().then((cfg) => renderFloatingPill(cfg));
      }
    }, 300);
  });

  if (document.documentElement) {
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }
  window.addEventListener('hashchange', () => {
    syncAndEvaluatePage();
  });

  syncAndEvaluatePage();
})();
`;
}

function buildExtensionPopupHtml(): string {
  return `<!doctype html>
<html lang="vi">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>FolderForge 1-Click Web Bridge</title>
  <style>
    :root {
      --ff-bg: #0c1016;
      --ff-surface: #131a24;
      --ff-surface-alt: #080a0e;
      --ff-border: #232f40;
      --ff-accent: #3be29a;
      --ff-accent-hover: #5cebb0;
      --ff-accent-border: #267a56;
      --ff-text: #eef3f9;
      --ff-muted: #9baabd;
      --ff-ok: #3be29a;
      --ff-danger: #ff6b63;
      --font-display: 'Space Grotesk', system-ui, sans-serif;
      --font-ui: 'Plus Jakarta Sans', system-ui, sans-serif;
      --font-mono: 'JetBrains Mono', ui-monospace, monospace;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      width: 360px;
      background: var(--ff-bg);
      color: var(--ff-text);
      font-family: var(--font-ui);
      padding: 16px;
      line-height: 1.5;
    }
    .header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      border-bottom: 1px solid var(--ff-border);
      padding-bottom: 10px;
      margin-bottom: 12px;
    }
    .brand {
      font-family: var(--font-display);
      font-size: 13.5px;
      font-weight: 700;
      letter-spacing: 0.03em;
    }
    .badge {
      font-family: var(--font-mono);
      font-size: 11px;
      color: var(--ff-accent);
      border: 1px solid var(--ff-accent-border);
      background: rgba(59, 226, 154, 0.11);
      padding: 2px 7px;
      border-radius: 4px;
    }
    .card {
      background: var(--ff-surface);
      border: 1px solid var(--ff-border);
      border-left: 2px solid var(--ff-accent);
      border-radius: 8px;
      padding: 12px;
      margin-bottom: 12px;
    }
    .label {
      font-size: 11px;
      color: var(--ff-muted);
      margin-bottom: 4px;
    }
    .mono {
      font-family: var(--font-mono);
      font-size: 11.5px;
      word-break: break-all;
      color: var(--ff-text);
      background: var(--ff-surface-alt);
      padding: 7px 9px;
      border-radius: 4px;
      border: 1px solid var(--ff-border);
    }
    .primary-btn {
      width: 100%;
      background: var(--ff-accent);
      color: #080a0e;
      border: none;
      border-radius: 6px;
      padding: 9.5px 12px;
      font-weight: 700;
      font-size: 12.5px;
      cursor: pointer;
      margin-bottom: 10px;
      transition: transform 120ms ease, opacity 120ms ease;
    }
    .primary-btn:hover { background: var(--ff-accent-hover); transform: translateY(-1px); }
    .links {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 6px;
    }
    .secondary-btn {
      background: var(--ff-surface);
      color: var(--ff-text);
      border: 1px solid var(--ff-border);
      border-radius: 6px;
      padding: 7px 6px;
      font-size: 11.5px;
      cursor: pointer;
      transition: transform 120ms ease, opacity 120ms ease;
    }
    .secondary-btn:hover { border-color: var(--ff-accent-border); transform: translateY(-1px); }
    .status {
      margin-top: 8px;
      min-height: 18px;
      font-size: 11.5px;
      color: var(--ff-ok);
    }
    .status[data-error="true"] { color: var(--ff-danger); }
  </style>
</head>
<body>
  <header class="header">
    <span class="brand">FOLDERFORGE WEB BRIDGE</span>
    <span class="badge" id="server-name-badge">Đang tải...</span>
  </header>

  <section class="card" id="config-card">
    <div class="label">Endpoint MCP chính</div>
    <div class="mono" id="mcp-url-box">Đang đọc cấu hình...</div>
    <div class="label" style="margin-top:8px;">Gemini Endpoint (&lt;=100 tools) &amp; PIN</div>
    <div class="mono" id="gemini-pin-box">—</div>
  </section>

  <button type="button" class="primary-btn" id="fill-active-tab-btn">
    ⚡ FolderForge: Tự điền MCP (1-Click)
  </button>

  <div class="links">
    <button type="button" class="secondary-btn" data-open="https://gemini.google.com/app">Gemini Web</button>
    <button type="button" class="secondary-btn" data-open="https://claude.ai/settings/connectors">Claude Web</button>
    <button type="button" class="secondary-btn" data-open="https://chatgpt.com/#settings/Connectors">ChatGPT</button>
  </div>

  <div class="status" id="popup-status" role="status" aria-live="polite"></div>
  <script src="popup.js"></script>
</body>
</html>
`;
}

function buildExtensionPopupJs(): string {
  return `'use strict';

(function () {
  const badgeEl = document.getElementById('server-name-badge');
  const mcpUrlEl = document.getElementById('mcp-url-box');
  const geminiPinEl = document.getElementById('gemini-pin-box');
  const fillBtn = document.getElementById('fill-active-tab-btn');
  const statusEl = document.getElementById('popup-status');

  let activeConfig = null;

  function setStatus(msg, isError) {
    if (!statusEl) return;
    statusEl.textContent = msg;
    statusEl.setAttribute('data-error', isError ? 'true' : 'false');
  }

  chrome.runtime.sendMessage({ type: 'FF_GET_CONFIG' }, (resp) => {
    if (!resp || !resp.ok || !resp.config) {
      setStatus('Chưa tìm thấy cấu hình mặc định.', true);
      if (mcpUrlEl) mcpUrlEl.textContent = 'Chưa có cấu hình';
      return;
    }
    activeConfig = resp.config;
    if (badgeEl) badgeEl.textContent = activeConfig.serverName || 'folderforge';
    if (mcpUrlEl) mcpUrlEl.textContent = activeConfig.mcpUrl || '(Trống)';
    const pin = activeConfig.oauth && activeConfig.oauth.approvalPin
      ? (' | PIN: ' + activeConfig.oauth.approvalPin)
      : '';
    if (geminiPinEl) {
      geminiPinEl.textContent = (activeConfig.geminiMcpUrl || activeConfig.mcpUrl || '—') + pin;
    }
  });

  if (fillBtn) {
    fillBtn.addEventListener('click', async () => {
      try {
        const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
        const tab = tabs && tabs[0];
        if (!tab || !tab.id) {
          setStatus('Không tìm thấy tab đang mở.', true);
          return;
        }
        chrome.tabs.sendMessage(tab.id, { type: 'FF_TRIGGER_AUTOFILL' }, (res) => {
          if (chrome.runtime.lastError || !res) {
            if (activeConfig && activeConfig.mcpUrl && navigator.clipboard) {
              navigator.clipboard.writeText(activeConfig.mcpUrl).catch(() => {});
            }
            setStatus('Đã chép URL MCP! Hãy mở trang Gemini/Claude/ChatGPT rồi bấm lại.', false);
            return;
          }
          setStatus(
            res.filledCount > 0
              ? ('Đã tự điền ' + res.filledCount + ' trường cấu hình MCP!')
              : 'Chưa thấy hộp thoại nhập MCP trên trang này.',
            res.filledCount === 0,
          );
        });
      } catch (err) {
        setStatus('Lỗi khi tự điền: ' + String(err), true);
      }
    });
  }

  const openButtons = document.querySelectorAll('[data-open]');
  for (const btn of openButtons) {
    btn.addEventListener('click', () => {
      const baseUrl = btn.getAttribute('data-open');
      if (!baseUrl) return;
      if (!activeConfig) {
        chrome.tabs.create({ url: baseUrl });
        return;
      }
      const joiner = baseUrl.includes('#') ? '&' : '#';
      chrome.tabs.create({ url: baseUrl + joiner + 'ff_bridge=1' });
    });
  }
})();
`;
}

/**
 * Generates all files for the Chrome / Edge Manifest V3 "FolderForge 1-Click Web Bridge" extension.
 */
export function buildWebBridgeExtensionFiles(
  target: McpConnectionTarget,
  dashboardOrigin?: string,
): Array<WebBridgeExtensionFile> {
  // Security Mandate: restrict host_permissions and content_scripts strictly to the 4 HTTPS AI connector hosts;
  // NEVER inject into localhost/127.0.0.1 and NEVER expose `defaultConfig.json` via `web_accessible_resources`.
  const hostPermissions: string[] = [
    'https://gemini.google.com/*',
    'https://business.gemini.google/*',
    'https://claude.ai/*',
    'https://chatgpt.com/*',
  ];

  const manifest = {
    manifest_version: 3,
    name: 'FolderForge 1-Click Web Bridge',
    version: FOLDERFORGE_VERSION,
    description:
      'Tự điền cấu hình MCP & OAuth 2.0 (1-Click) cho Gemini Web, Claude Web và ChatGPT từ FolderForge.',
    permissions: ['storage', 'activeTab', 'clipboardWrite'],
    host_permissions: hostPermissions,
    background: {
      service_worker: 'background.js',
    },
    action: {
      default_title: 'FolderForge 1-Click Web Bridge',
      default_popup: 'popup.html',
    },
    content_scripts: [
      {
        matches: hostPermissions,
        js: ['content.js'],
        run_at: 'document_idle',
      },
    ],
  };

  const defaultConfig = buildExtensionDefaultConfigPayload(target, dashboardOrigin);

  return [
    {
      path: 'manifest.json',
      content: `${JSON.stringify(manifest, null, 2)}\n`,
    },
    {
      path: 'defaultConfig.json',
      content: `${JSON.stringify(defaultConfig, null, 2)}\n`,
    },
    {
      path: 'background.js',
      content: buildExtensionBackgroundJs(),
    },
    {
      path: 'content.js',
      content: buildExtensionContentJs(),
    },
    {
      path: 'popup.html',
      content: buildExtensionPopupHtml(),
    },
    {
      path: 'popup.js',
      content: buildExtensionPopupJs(),
    },
  ];
}

/**
 * Packages the Chrome / Edge Manifest V3 "FolderForge 1-Click Web Bridge" extension into a downloadable ZIP buffer.
 */
export function buildWebBridgeExtensionZip(
  target: McpConnectionTarget,
  dashboardOrigin?: string,
): Buffer {
  const files = buildWebBridgeExtensionFiles(target, dashboardOrigin);
  return buildZipArchive(files);
}

/**
 * Materializes all Chrome / Edge Manifest V3 Web Bridge extension files onto disk at `outDir`
 * so users can load unpacked directly via `chrome://extensions` or `edge://extensions`.
 */
export function materializeWebBridgeExtensionDir(
  outDir: string,
  target: McpConnectionTarget,
  dashboardOrigin?: string,
): string {
  const resolvedOutDir = path.resolve(outDir);
  mkdirSync(resolvedOutDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try {
      chmodSync(resolvedOutDir, 0o700);
    } catch {
      // Best-effort tightening on non-POSIX virtual mounts
    }
  }

  const files = buildWebBridgeExtensionFiles(target, dashboardOrigin);
  for (const file of files) {
    const cleanRel = normalizeZipEntryPath(file.path);
    const fullPath = path.join(resolvedOutDir, cleanRel);
    const fileMode = cleanRel === 'defaultConfig.json' ? 0o600 : 0o644;
    mkdirSync(path.dirname(fullPath), { recursive: true, mode: 0o700 });
    writeFileSync(fullPath, file.content, { encoding: 'utf8', mode: fileMode });
    if (process.platform !== 'win32') {
      try {
        chmodSync(fullPath, fileMode);
      } catch {
        // Best-effort tightening on non-POSIX virtual mounts
      }
    }
  }

  return resolvedOutDir;
}

/**
 * Builds a zero-install `javascript:(function(){...})()` bookmarklet that performs React/Angular/Wiz-compatible
 * MCP + OAuth 2.0 auto-fill on Gemini Web, Claude Web, and ChatGPT and copies the active MCP URL to clipboard.
 */
export function buildBookmarkletScript(target: McpConnectionTarget): string {
  const payload = {
    serverName: normalizeServerName(target.serverName),
    mcpUrl: target.mcpUrl,
    geminiMcpUrl: target.geminiMcpUrl ?? target.mcpUrl,
    oauth: target.builtinOAuth ?? null,
  };
  const serializedCfg = JSON.stringify(payload)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');

  const body = [
    `var c=${serializedCfg};`,
    'var isGem=location.hostname.toLowerCase().indexOf("gemini.google")!==-1;',
    'var url=isGem?(c.geminiMcpUrl||c.mcpUrl):c.mcpUrl;',
    'var oa=c.oauth||{};',
    'function setV(el,val){if(!el||!val)return false;var p=el.tagName==="TEXTAREA"?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;var d=Object.getOwnPropertyDescriptor(p,"value");el.focus();if(d&&d.set){d.set.call(el,String(val));}else{el.value=String(val);}el.dispatchEvent(new Event("input",{bubbles:true}));el.dispatchEvent(new Event("change",{bubbles:true}));return true;}',
    'function ctx(el){var a=[el.getAttribute("aria-label")||"",el.getAttribute("placeholder")||"",el.getAttribute("name")||"",el.id||""];if(el.id){var lb=document.querySelector("label[for=\\""+el.id.replace(/"/g,"")+"\\"]");if(lb)a.push(lb.textContent||"");}var cl=el.closest("label,mat-form-field,div");if(cl&&(cl.textContent||"").length<220)a.push(cl.textContent||"");return a.join(" | ").toLowerCase();}',
    'var rules=[',
    '{v:oa.clientId,k:["id ứng dụng","client id","application id"]},',
    '{v:oa.clientSecret,k:["mật khẩu ứng dụng","bí mật ứng dụng","client secret","app secret"]},',
    '{v:oa.authorizationUrl,k:["url uỷ quyền","url ủy quyền","authorization url","authorize url","auth url"]},',
    '{v:oa.tokenUrl,k:["url mã thông báo","token url","token endpoint"]},',
    '{v:oa.registrationUrl,k:["url đăng ký","registration url"]},',
    '{v:oa.discoveryUrl,k:["url khám phá","discovery url","well-known"]},',
    '{v:oa.scopes,k:["phạm vi","scopes","scope"]},',
    '{v:url,k:["url máy chủ mcp","url máy chủ","mcp server url","server url","remote mcp","endpoint url"]},',
    '{v:c.serverName,k:["tên máy chủ","tên kết nối","server name","connector name","display name"]}',
    '];',
    'var ins=Array.prototype.slice.call(document.querySelectorAll("input:not([type=hidden]):not([disabled]),textarea:not([disabled])"));',
    'var used=[],n=0;',
    'for(var r=0;r<rules.length;r++){var rl=rules[r];if(!rl.v)continue;for(var i=0;i<ins.length;i++){var el=ins[i];if(used.indexOf(el)!==-1)continue;var h=ctx(el);var m=false;for(var j=0;j<rl.k.length;j++){if(h.indexOf(rl.k[j])!==-1){m=true;break;}}if(m&&setV(el,rl.v)){used.push(el);n++;break;}}}',
    'if(url&&navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(url).catch(function(){});}',
    'var t=document.createElement("div");t.textContent="⚡ FolderForge: Đã điền "+n+" trường & chép URL MCP!";t.style.cssText="position:fixed;right:20px;bottom:20px;z-index:2147483647;background:#0c1016;color:#eef3f9;border:1px solid #267a56;border-left:3px solid #3be29a;padding:10px 14px;border-radius:6px;font:600 12.5px system-ui,sans-serif;box-shadow:0 10px 24px rgba(0,0,0,.55)";document.body.appendChild(t);setTimeout(function(){t.remove();},3800);',
  ].join('');

  return `javascript:(function(){${body}})()`;
}
