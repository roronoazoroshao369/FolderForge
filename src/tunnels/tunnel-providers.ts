import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const TUNNEL_PROVIDER_IDS = [
  'auto',
  'cloudflare',
  'localhost-run',
  'pinggy',
  'serveo',
  'localtunnel',
  'bore',
  'tailscale',
  'ngrok',
] as const;

export type TunnelProviderId = (typeof TUNNEL_PROVIDER_IDS)[number];

export type ConcreteTunnelProviderId = Exclude<TunnelProviderId, 'auto'>;

export type AutoInstallableProviderId = 'cloudflare' | 'bore';

export interface TunnelProviderStatus {
  id: TunnelProviderId;
  label: string;
  badge: string;
  freeTierSummary: string;
  requiresAccount: boolean;
  protocol: 'https' | 'http';
  availability: 'ready' | 'auto-install' | 'needs-cli';
  binaryPath?: string;
  detail: string;
}

export interface BuildProviderLaunchOptions {
  provider: ConcreteTunnelProviderId;
  port: number;
  binaryPath?: string;
  binDir?: string;
  sshKeyPath?: string;
  bridgeScriptPath?: string;
  subdomain?: string;
  localtunnelServer?: string;
  boreServer?: string;
  ngrokAuthtoken?: string;
  platform?: NodeJS.Platform;
}

export interface ProviderLaunchSpec {
  provider: ConcreteTunnelProviderId;
  protocol: 'https' | 'http';
  executable: string;
  args: string[];
  commandLine: string;
  extractUrl: (rawOutput: string) => string | undefined;
}

export interface ProviderDownloadSpec {
  url: string;
  archiveFormat: 'raw' | 'tgz' | 'zip';
  targetExecutableName: string;
}

const ESC = '\x1b';
const BEL = '\x07';
const ANSI_ESCAPE_PATTERN = new RegExp(
  String.raw`${ESC}\[[0-9;?]*[a-zA-Z]|${ESC}\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\)`,
  'g',
);

const REDIRECT_STATUS_CODES = new Set<number>([301, 302, 303, 307, 308]);
const MAX_DOWNLOAD_REDIRECTS = 6;
const DOWNLOAD_TIMEOUT_MS = 45_000;

const inflightBinaryInstalls = new Map<string, Promise<string>>();

/**
 * Strips ANSI CSI/OSC escape sequences and carriage returns from CLI output
 * before applying tunnel URL regular expressions.
 */
export function stripAnsi(input: string): string {
  return input.replace(ANSI_ESCAPE_PATTERN, '').replace(/\r/g, '');
}

/**
 * Resolves the platform-appropriate cache directory for auto-bootstrapped
 * tunnel binaries and ephemeral SSH keys.
 */
export function defaultTunnelBinDir(platform: NodeJS.Platform = process.platform): string {
  const envOverride = process.env['FOLDERFORGE_TUNNEL_BIN_DIR']?.trim();
  if (envOverride) {
    return envOverride;
  }

  if (platform === 'win32') {
    const localAppData =
      process.env['LOCALAPPDATA']?.trim() || join(homedir(), 'AppData', 'Local');
    return join(localAppData, 'FolderForge', 'tunnel-bin');
  }

  if (platform === 'darwin') {
    return join(homedir(), 'Library', 'Caches', 'FolderForge', 'tunnel-bin');
  }

  const xdgCacheHome =
    process.env['XDG_CACHE_HOME']?.trim() || join(homedir(), '.cache');
  return join(xdgCacheHome, 'FolderForge', 'tunnel-bin');
}

function isExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    const stats = statSync(filePath);
    if (!stats.isFile()) {
      return false;
    }
    if (platform !== 'win32') {
      accessSync(filePath, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function expandExecutableCandidates(name: string, platform: NodeJS.Platform): string[] {
  if (platform !== 'win32') {
    return [name];
  }
  const lower = name.toLowerCase();
  if (
    lower.endsWith('.exe') ||
    lower.endsWith('.cmd') ||
    lower.endsWith('.bat') ||
    lower.endsWith('.com')
  ) {
    return [name];
  }
  return [`${name}.exe`, `${name}.cmd`, `${name}.bat`, name];
}

function splitPathEnv(rawPath: string, platform: NodeJS.Platform): string[] {
  const sep = platform === 'win32' ? ';' : ':';
  const result: string[] = [];
  for (const part of rawPath.split(sep)) {
    const cleaned = part.trim().replace(/^"+|"+$/g, '');
    if (cleaned.length > 0) {
      result.push(cleaned);
    }
  }
  return result;
}

/**
 * Searches `defaultTunnelBinDir(platform)` first, followed by `process.env.PATH`
 * (and explicit Windows OpenSSH locations on `win32`) for the first matching executable.
 */
export function findExecutableOnPath(
  names: string[],
  platform: NodeJS.Platform = process.platform,
  customBinDir?: string,
): string | undefined {
  if (names.length === 0) {
    return undefined;
  }

  for (const rawName of names) {
    const trimmed = rawName.trim();
    if (!trimmed) {
      continue;
    }
    if (trimmed.includes('/') || trimmed.includes('\\')) {
      for (const candidate of expandExecutableCandidates(trimmed, platform)) {
        if (isExecutableFile(candidate, platform)) {
          return candidate;
        }
      }
    }
  }

  const binDir = customBinDir?.trim() || defaultTunnelBinDir(platform);
  const rawPathEnv = process.env['PATH'] ?? process.env['Path'] ?? '';
  const searchDirs = [binDir, ...splitPathEnv(rawPathEnv, platform)];

  for (const dir of searchDirs) {
    for (const rawName of names) {
      const trimmed = rawName.trim();
      if (!trimmed) {
        continue;
      }
      for (const candidateName of expandExecutableCandidates(trimmed, platform)) {
        const candidatePath = join(dir, candidateName);
        if (isExecutableFile(candidatePath, platform)) {
          return candidatePath;
        }
      }
    }
  }

  if (platform === 'win32') {
    const systemRoot = process.env['SystemRoot']?.trim() || 'C:\\Windows';
    const openSshDirs = Array.from(
      new Set<string>([
        'C:\\Windows\\System32\\OpenSSH',
        join(systemRoot, 'System32', 'OpenSSH'),
      ]),
    );

    for (const rawName of names) {
      const normalized = rawName.trim().toLowerCase().replace(/\.exe$/, '');
      if (normalized === 'ssh' || normalized === 'ssh-keygen') {
        for (const sshDir of openSshDirs) {
          const explicitPath = `${sshDir}\\${normalized}.exe`;
          if (isExecutableFile(explicitPath, platform)) {
            return explicitPath;
          }
        }
      }
    }
  }

  return undefined;
}

/**
 * Ensures an unencrypted Ed25519 SSH private key exists at `<binDir>/ff_tunnel_ed25519`
 * so passwordless SSH tunnel relays (such as `free@a.pinggy.io`) never hang on an
 * interactive password prompt when the host lacks `~/.ssh/id_*`.
 */
export function ensureTunnelSshKey(
  binDir: string = defaultTunnelBinDir(),
): string | undefined {
  const keyPath = join(binDir, 'ff_tunnel_ed25519');

  try {
    if (existsSync(keyPath) && statSync(keyPath).isFile()) {
      if (process.platform !== 'win32') {
        try {
          chmodSync(keyPath, 0o600);
        } catch {
          // Ignore chmod errors on filesystems without POSIX permissions.
        }
      }
      return keyPath;
    }
  } catch {
    // Proceed to regenerate if stat check failed.
  }

  const sshKeygenPath = findExecutableOnPath(['ssh-keygen'], process.platform, binDir);
  if (sshKeygenPath === undefined) {
    return undefined;
  }

  try {
    mkdirSync(binDir, { recursive: true });
    const pubKeyPath = `${keyPath}.pub`;
    if (existsSync(pubKeyPath)) {
      rmSync(pubKeyPath, { force: true });
    }

    const genResult = spawnSync(
      sshKeygenPath,
      ['-q', '-t', 'ed25519', '-N', '', '-f', keyPath],
      {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 15_000,
      },
    );

    if (genResult.error || genResult.status !== 0 || !existsSync(keyPath)) {
      return undefined;
    }

    if (process.platform !== 'win32') {
      chmodSync(keyPath, 0o600);
    }

    return keyPath;
  } catch {
    return undefined;
  }
}

function detectArchiveFormatFromUrl(
  rawUrl: string,
  fallbackFormat: 'raw' | 'tgz' | 'zip',
): 'raw' | 'tgz' | 'zip' {
  let pathname = rawUrl;
  try {
    pathname = new URL(rawUrl).pathname;
  } catch {
    // Keep raw string if non-standard URL.
  }
  const lower = pathname.toLowerCase();
  if (lower.endsWith('.tgz') || lower.endsWith('.tar.gz')) {
    return 'tgz';
  }
  if (lower.endsWith('.zip')) {
    return 'zip';
  }
  if (lower.endsWith('.exe') || !lower.includes('.')) {
    return 'raw';
  }
  return fallbackFormat;
}

/**
 * Resolves the official release download URL and archive packaging format for
 * auto-installable tunnel binaries (`cloudflare` and `bore`), honoring
 * `FOLDERFORGE_CLOUDFLARED_DOWNLOAD_URL` and `FOLDERFORGE_BORE_DOWNLOAD_URL`.
 */
export function resolveProviderDownloadSpec(
  provider: AutoInstallableProviderId,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): ProviderDownloadSpec {
  if (provider === 'cloudflare') {
    const targetExecutableName = platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
    const overrideUrl = process.env['FOLDERFORGE_CLOUDFLARED_DOWNLOAD_URL']?.trim();
    const defaultFormat: 'raw' | 'tgz' = platform === 'darwin' ? 'tgz' : 'raw';

    if (overrideUrl) {
      return {
        url: overrideUrl,
        archiveFormat: detectArchiveFormatFromUrl(overrideUrl, defaultFormat),
        targetExecutableName,
      };
    }

    if (platform === 'win32') {
      const winArch = arch === 'ia32' ? '386' : 'amd64';
      return {
        url: `https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-${winArch}.exe`,
        archiveFormat: 'raw',
        targetExecutableName,
      };
    }

    if (platform === 'linux') {
      const linuxArch = arch === 'arm64' ? 'arm64' : 'amd64';
      return {
        url: `https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${linuxArch}`,
        archiveFormat: 'raw',
        targetExecutableName,
      };
    }

    if (platform === 'darwin') {
      const darwinArch = arch === 'arm64' ? 'arm64' : 'amd64';
      return {
        url: `https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-darwin-${darwinArch}.tgz`,
        archiveFormat: 'tgz',
        targetExecutableName,
      };
    }

    throw new Error(`Unsupported platform "${platform}" for automatic cloudflared installation.`);
  }

  const targetExecutableName = platform === 'win32' ? 'bore.exe' : 'bore';
  const overrideUrl = process.env['FOLDERFORGE_BORE_DOWNLOAD_URL']?.trim();
  const defaultBoreFormat: 'zip' | 'tgz' = platform === 'win32' ? 'zip' : 'tgz';

  if (overrideUrl) {
    return {
      url: overrideUrl,
      archiveFormat: detectArchiveFormatFromUrl(overrideUrl, defaultBoreFormat),
      targetExecutableName,
    };
  }

  if (platform === 'win32') {
    const winArch = arch === 'ia32' ? 'i686' : 'x86_64';
    return {
      url: `https://github.com/ekzhang/bore/releases/download/v0.6.0/bore-v0.6.0-${winArch}-pc-windows-msvc.zip`,
      archiveFormat: 'zip',
      targetExecutableName,
    };
  }

  if (platform === 'linux') {
    const linuxArch = arch === 'arm64' ? 'aarch64' : 'x86_64';
    return {
      url: `https://github.com/ekzhang/bore/releases/download/v0.6.0/bore-v0.6.0-${linuxArch}-unknown-linux-musl.tar.gz`,
      archiveFormat: 'tgz',
      targetExecutableName,
    };
  }

  if (platform === 'darwin') {
    const darwinArch = arch === 'arm64' ? 'aarch64' : 'x86_64';
    return {
      url: `https://github.com/ekzhang/bore/releases/download/v0.6.0/bore-v0.6.0-${darwinArch}-apple-darwin.tar.gz`,
      archiveFormat: 'tgz',
      targetExecutableName,
    };
  }

  throw new Error(`Unsupported platform "${platform}" for automatic bore installation.`);
}

function downloadFileWithRedirects(
  initialUrl: string,
  destinationPath: string,
  timeoutMs: number = DOWNLOAD_TIMEOUT_MS,
  maxRedirects: number = MAX_DOWNLOAD_REDIRECTS,
): Promise<void> {
  return new Promise<void>((resolvePromise, rejectPromise) => {
    let settled = false;
    let activeReq: http.ClientRequest | undefined;

    const fail = (err: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(overallTimer);
      if (activeReq && !activeReq.destroyed) {
        activeReq.destroy();
      }
      try {
        rmSync(destinationPath, { force: true });
      } catch {
        // Ignore cleanup failures.
      }
      rejectPromise(err);
    };

    const overallTimer = setTimeout(() => {
      fail(new Error(`Timed out after ${timeoutMs}ms downloading ${initialUrl}`));
    }, timeoutMs);

    const requestStep = (targetUrl: string, redirectsRemaining: number): void => {
      if (settled) {
        return;
      }

      let parsedUrl: URL;
      try {
        parsedUrl = new URL(targetUrl);
      } catch {
        fail(new Error(`Invalid download URL: ${targetUrl}`));
        return;
      }

      const transport =
        parsedUrl.protocol === 'https:'
          ? https
          : parsedUrl.protocol === 'http:'
            ? http
            : undefined;

      if (transport === undefined) {
        fail(new Error(`Unsupported URL protocol "${parsedUrl.protocol}" in ${targetUrl}`));
        return;
      }

      const req = transport.get(
        parsedUrl,
        {
          headers: {
            'User-Agent': 'FolderForge-Tunnel/3.2',
            Accept: '*/*',
          },
          timeout: timeoutMs,
        },
        (res) => {
          const statusCode = res.statusCode ?? 0;
          const locationHeader = res.headers['location'];

          if (REDIRECT_STATUS_CODES.has(statusCode) && typeof locationHeader === 'string') {
            res.resume();
            if (redirectsRemaining <= 0) {
              fail(
                new Error(
                  `Exceeded maximum redirects (${maxRedirects}) downloading ${initialUrl}`,
                ),
              );
              return;
            }
            let redirectedUrl: string;
            try {
              redirectedUrl = new URL(locationHeader, parsedUrl).toString();
            } catch {
              fail(new Error(`Invalid redirect Location header "${locationHeader}"`));
              return;
            }
            requestStep(redirectedUrl, redirectsRemaining - 1);
            return;
          }

          if (statusCode < 200 || statusCode >= 300) {
            res.resume();
            fail(
              new Error(`HTTP ${statusCode} while downloading tunnel binary from ${targetUrl}`),
            );
            return;
          }

          const fileStream = createWriteStream(destinationPath);

          res.on('error', (streamErr: Error) => {
            fileStream.destroy();
            fail(streamErr);
          });

          fileStream.on('error', (writeErr: Error) => {
            res.destroy();
            fail(writeErr);
          });

          fileStream.on('finish', () => {
            fileStream.close((closeErr) => {
              if (closeErr) {
                fail(closeErr);
                return;
              }
              if (!settled) {
                settled = true;
                clearTimeout(overallTimer);
                resolvePromise();
              }
            });
          });

          res.pipe(fileStream);
        },
      );

      activeReq = req;

      req.on('timeout', () => {
        req.destroy(new Error(`Socket timeout after ${timeoutMs}ms downloading ${targetUrl}`));
      });

      req.on('error', (reqErr: Error) => {
        fail(reqErr);
      });
    };

    requestStep(initialUrl, maxRedirects);
  });
}

function findExtractedExecutable(stageDir: string, executableName: string): string | undefined {
  const direct = join(stageDir, executableName);
  if (existsSync(direct) && statSync(direct).isFile()) {
    return direct;
  }

  for (const entry of readdirSync(stageDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      const nested = join(stageDir, entry.name, executableName);
      if (existsSync(nested) && statSync(nested).isFile()) {
        return nested;
      }
    }
  }

  return undefined;
}

function extractArchive(
  archivePath: string,
  archiveFormat: 'tgz' | 'zip',
  stageDir: string,
): void {
  const systemRoot = process.env['SystemRoot']?.trim() || 'C:\\Windows';
  const winSystemTar = join(systemRoot, 'System32', 'tar.exe');
  const tarBin =
    process.platform === 'win32' && existsSync(winSystemTar)
      ? winSystemTar
      : findExecutableOnPath(['tar'], process.platform) ?? 'tar';

  const tarArgs =
    archiveFormat === 'tgz'
      ? ['-xzf', archivePath, '-C', stageDir]
      : ['-xf', archivePath, '-C', stageDir];

  const tarResult = spawnSync(tarBin, tarArgs, {
    stdio: 'pipe',
    windowsHide: true,
    timeout: 45_000,
  });

  if (!tarResult.error && tarResult.status === 0) {
    return;
  }

  if (archiveFormat === 'zip' && process.platform === 'win32') {
    const escapedZip = archivePath.replace(/'/g, "''");
    const escapedDest = stageDir.replace(/'/g, "''");
    const psResult = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Expand-Archive -LiteralPath '${escapedZip}' -DestinationPath '${escapedDest}' -Force`,
      ],
      {
        stdio: 'pipe',
        windowsHide: true,
        timeout: 45_000,
      },
    );

    if (!psResult.error && psResult.status === 0) {
      return;
    }

    const psStderr = psResult.stderr ? psResult.stderr.toString('utf8').trim() : '';
    throw new Error(
      `Failed to extract ${archivePath} via tar.exe and PowerShell Expand-Archive${psStderr ? `: ${psStderr}` : ''}`,
    );
  }

  const tarStderr = tarResult.stderr ? tarResult.stderr.toString('utf8').trim() : '';
  const tarErrMsg = tarResult.error ? tarResult.error.message : tarStderr;
  throw new Error(
    `Failed to extract ${archivePath} with tar${tarErrMsg ? `: ${tarErrMsg}` : ''}`,
  );
}

/**
 * Ensures the requested provider CLI (`cloudflared` or `bore`) is installed locally.
 * Checks `binDir` and `PATH` first; if missing, downloads the official standalone
 * release asset with redirect following and installs it atomically into `binDir`.
 */
export async function ensureProviderBinary(
  provider: AutoInstallableProviderId,
  binDir?: string,
): Promise<string> {
  const resolvedBinDir = binDir?.trim() || defaultTunnelBinDir();
  const baseBinaryName = provider === 'cloudflare' ? 'cloudflared' : 'bore';

  const existingBinary = findExecutableOnPath([baseBinaryName], process.platform, resolvedBinDir);
  if (existingBinary !== undefined) {
    return existingBinary;
  }

  const inflightKey = `${provider}:${resolvedBinDir}`;
  const existingPromise = inflightBinaryInstalls.get(inflightKey);
  if (existingPromise !== undefined) {
    return existingPromise;
  }

  const installPromise = (async (): Promise<string> => {
    mkdirSync(resolvedBinDir, { recursive: true });

    const spec = resolveProviderDownloadSpec(provider, process.platform, process.arch);
    const finalBinaryPath = join(resolvedBinDir, spec.targetExecutableName);
    const uniqueSuffix = `${process.pid}-${randomUUID().slice(0, 8)}`;

    if (spec.archiveFormat === 'raw') {
      const tempDownloadPath = join(
        resolvedBinDir,
        `.tmp-${spec.targetExecutableName}-${uniqueSuffix}`,
      );
      try {
        await downloadFileWithRedirects(spec.url, tempDownloadPath);
        if (process.platform !== 'win32') {
          chmodSync(tempDownloadPath, 0o755);
        }
        if (process.platform === 'win32' && existsSync(finalBinaryPath)) {
          rmSync(finalBinaryPath, { force: true });
        }
        renameSync(tempDownloadPath, finalBinaryPath);
        return finalBinaryPath;
      } finally {
        if (existsSync(tempDownloadPath)) {
          rmSync(tempDownloadPath, { force: true });
        }
      }
    }

    const archiveExt = spec.archiveFormat === 'tgz' ? '.tar.gz' : '.zip';
    const tempArchivePath = join(resolvedBinDir, `.tmp-${provider}-${uniqueSuffix}${archiveExt}`);
    const stageDir = join(resolvedBinDir, `.stage-${provider}-${uniqueSuffix}`);

    try {
      mkdirSync(stageDir, { recursive: true });
      await downloadFileWithRedirects(spec.url, tempArchivePath);
      extractArchive(tempArchivePath, spec.archiveFormat, stageDir);

      const extractedBinary = findExtractedExecutable(stageDir, spec.targetExecutableName);
      if (extractedBinary === undefined) {
        throw new Error(
          `Archive from ${spec.url} did not contain expected binary "${spec.targetExecutableName}"`,
        );
      }

      if (process.platform !== 'win32') {
        chmodSync(extractedBinary, 0o755);
      }
      if (process.platform === 'win32' && existsSync(finalBinaryPath)) {
        rmSync(finalBinaryPath, { force: true });
      }
      renameSync(extractedBinary, finalBinaryPath);
      return finalBinaryPath;
    } finally {
      rmSync(tempArchivePath, { force: true });
      rmSync(stageDir, { recursive: true, force: true });
    }
  })();

  inflightBinaryInstalls.set(inflightKey, installPromise);
  try {
    return await installPromise;
  } finally {
    inflightBinaryInstalls.delete(inflightKey);
  }
}

/**
 * Safely quotes a single CLI argument for `cmd.exe` on Windows (`"..."`)
 * or POSIX `/bin/sh` (`'...'`), ensuring paths containing spaces or special
 * characters never split or expand unexpectedly.
 */
export function quoteShellArg(arg: string, platform: NodeJS.Platform = process.platform): string {
  if (arg.length === 0) {
    return platform === 'win32' ? '""' : "''";
  }

  if (platform === 'win32') {
    if (/^(?:[A-Za-z]:)?[A-Za-z0-9_./\\=@-]+$/.test(arg)) {
      return arg;
    }
    const escaped = arg
      .replace(/(\\*)"/g, '$1$1\\"')
      .replace(/(\\+)$/, '$1$1');
    return `"${escaped}"`;
  }

  if (/^[A-Za-z0-9_./=@-]+$/.test(arg)) {
    return arg;
  }

  return `'${arg.replace(/'/g, "'\\''")}'`;
}

function buildShellCommandLine(
  executable: string,
  args: readonly string[],
  platform: NodeJS.Platform,
): string {
  return [executable, ...args].map((part) => quoteShellArg(part, platform)).join(' ');
}

function resolveDefaultBridgeScriptPath(): string {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(moduleDir, 'localtunnel-bridge.js'),
    join(moduleDir, 'localtunnel-bridge.mjs'),
    join(moduleDir, 'localtunnel-bridge.cjs'),
    join(moduleDir, 'localtunnel-bridge.ts'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return join(moduleDir, 'localtunnel-bridge.js');
}

function findFirstFilteredMatch(
  text: string,
  globalRegex: RegExp,
  excludedHosts: ReadonlySet<string>,
): string | undefined {
  for (const match of text.matchAll(globalRegex)) {
    const candidate = match[0];
    if (!candidate) {
      continue;
    }
    try {
      const host = new URL(candidate).hostname.toLowerCase();
      if (!excludedHosts.has(host)) {
        return candidate;
      }
    } catch {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Extracts and normalizes a public tunnel URL from raw stdout/stderr log output
 * for a given concrete tunnel provider (stripping ANSI escape sequences first).
 */
export function extractProviderTunnelUrl(
  provider: ConcreteTunnelProviderId,
  rawOutput: string,
): string | undefined {
  const clean = stripAnsi(rawOutput);

  switch (provider) {
    case 'cloudflare': {
      return findFirstFilteredMatch(
        clean,
        /https:\/\/[a-z0-9-]+\.trycloudflare\.com/gi,
        new Set<string>(['api.trycloudflare.com', 'update.trycloudflare.com']),
      );
    }

    case 'localhost-run': {
      return findFirstFilteredMatch(
        clean,
        /https:\/\/[a-z0-9-]+\.(?:lhr\.life|lhr\.rocks|localhost\.run)/gi,
        new Set<string>(['admin.localhost.run']),
      );
    }

    case 'pinggy': {
      return findFirstFilteredMatch(
        clean,
        /https:\/\/[a-z0-9.-]+\.(?:pinggy\.link|pinggy\.online|pinggy\.io)/gi,
        new Set<string>(['dashboard.pinggy.io', 'a.pinggy.io', 'free.pinggy.io']),
      );
    }

    case 'serveo': {
      const match = /https:\/\/[a-z0-9-]+\.(?:serveo\.net|serveousercontent\.com)/i.exec(clean);
      return match?.[0];
    }

    case 'localtunnel': {
      const prefixed = /LOCALTUNNEL_URL=(https?:\/\/\S+)/i.exec(clean);
      const rawUrlCandidate = prefixed?.[1];
      if (rawUrlCandidate !== undefined) {
        const validated = /^https?:\/\/[a-z0-9.-]+(?::\d+)?\/?(?=\s|$)/i.exec(rawUrlCandidate);
        const matchedUrl = validated?.[0] ?? rawUrlCandidate;
        return matchedUrl.replace(/\/+$/, '');
      }
      return undefined;
    }

    case 'bore': {
      const directListening = /listening at (https?:\/\/[a-z0-9.-]+(?::\d+)?)/i.exec(clean);
      if (directListening?.[1] !== undefined) {
        return directListening[1].replace(/\/+$/, '');
      }
      const hostPortListening = /listening at ([a-z0-9.-]+:\d+)/i.exec(clean);
      if (hostPortListening?.[1] !== undefined) {
        return `http://${hostPortListening[1]}`;
      }
      const fallbackUrl = /https?:\/\/[a-z0-9.-]+:\d+/i.exec(clean);
      return fallbackUrl?.[0];
    }

    case 'tailscale': {
      const match = /https:\/\/[a-z0-9.-]+\.ts\.net(?::\d+)?/i.exec(clean);
      return match?.[0];
    }

    case 'ngrok': {
      const kvMatch =
        /url=(https:\/\/[a-z0-9.-]+\.(?:ngrok-free\.app|ngrok-free\.dev|ngrok\.io|ngrok\.app))/i.exec(
          clean,
        );
      if (kvMatch?.[1] !== undefined) {
        return kvMatch[1];
      }
      const fallbackMatch =
        /https:\/\/[a-z0-9.-]+\.(?:ngrok-free\.app|ngrok-free\.dev|ngrok\.io|ngrok\.app)/i.exec(
          clean,
        );
      return fallbackMatch?.[0];
    }
  }
}

function defaultExecutableFallback(
  baseName: string,
  platform: NodeJS.Platform,
  customBinDir?: string,
): string {
  const detected = findExecutableOnPath([baseName], platform, customBinDir);
  if (detected !== undefined) {
    return detected;
  }
  return platform === 'win32' ? `${baseName}.exe` : baseName;
}

/**
 * Builds the process launch specification (executable, arguments, quoted shell
 * command line, and ANSI-safe URL parser) for any concrete tunnel provider.
 */
export function buildProviderLaunchSpec(options: BuildProviderLaunchOptions): ProviderLaunchSpec;
export function buildProviderLaunchSpec(
  provider: ConcreteTunnelProviderId,
  port: number,
  options?: Omit<BuildProviderLaunchOptions, 'provider' | 'port'>,
): ProviderLaunchSpec;
export function buildProviderLaunchSpec(
  optionsOrProvider: BuildProviderLaunchOptions | ConcreteTunnelProviderId,
  maybePort?: number,
  maybeExtra?: Omit<BuildProviderLaunchOptions, 'provider' | 'port'>,
): ProviderLaunchSpec {
  const opts: BuildProviderLaunchOptions =
    typeof optionsOrProvider === 'string'
      ? {
          ...(maybeExtra ?? {}),
          provider: optionsOrProvider,
          port: maybePort ?? NaN,
        }
      : optionsOrProvider;

  const { provider, port } = opts;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RangeError(`Invalid local port "${String(port)}": expected an integer in 1..65535.`);
  }

  const platform = opts.platform ?? process.platform;
  const binDir = opts.binDir?.trim() || defaultTunnelBinDir(platform);
  const extractUrl = (rawOutput: string): string | undefined =>
    extractProviderTunnelUrl(provider, rawOutput);

  switch (provider) {
    case 'cloudflare': {
      const executable =
        opts.binaryPath?.trim() || defaultExecutableFallback('cloudflared', platform, binDir);
      const args = [
        'tunnel',
        '--protocol',
        'http2',
        '--url',
        `http://127.0.0.1:${port}`,
        '--no-autoupdate',
      ];
      return {
        provider,
        protocol: 'https',
        executable,
        args,
        commandLine: buildShellCommandLine(executable, args, platform),
        extractUrl,
      };
    }

    case 'localhost-run':
    case 'pinggy':
    case 'serveo': {
      const executable =
        opts.binaryPath?.trim() || defaultExecutableFallback('ssh', platform, binDir);
      const knownHostsNull = platform === 'win32' ? 'NUL' : '/dev/null';
      const sshKey =
        provider === 'localhost-run'
          ? undefined
          : opts.sshKeyPath?.trim() ||
            (platform === process.platform ? ensureTunnelSshKey(binDir) : undefined);

      const commonSshArgs: string[] = [
        '-T',
        ...(provider === 'pinggy' ? ['-p', '443'] : []),
        '-o',
        'StrictHostKeyChecking=no',
        '-o',
        `UserKnownHostsFile=${knownHostsNull}`,
        ...(provider === 'localhost-run' ? ['-o', 'PubkeyAuthentication=no'] : []),
        '-o',
        'BatchMode=yes',
        '-o',
        'ConnectTimeout=12',
        '-o',
        'ServerAliveInterval=30',
        '-o',
        'ExitOnForwardFailure=yes',
        ...(sshKey !== undefined ? ['-i', sshKey] : []),
      ];

      const targetArgs: string[] =
        provider === 'localhost-run'
          ? ['-R', `80:127.0.0.1:${port}`, 'nokey@localhost.run']
          : provider === 'pinggy'
            ? [`-R0:127.0.0.1:${port}`, 'free@a.pinggy.io']
            : ['-R', `80:127.0.0.1:${port}`, 'serveo.net'];

      const args = [...commonSshArgs, ...targetArgs];
      return {
        provider,
        protocol: 'https',
        executable,
        args,
        commandLine: buildShellCommandLine(executable, args, platform),
        extractUrl,
      };
    }

    case 'localtunnel': {
      const executable = opts.binaryPath?.trim() || process.execPath;
      const bridgeScriptPath = opts.bridgeScriptPath?.trim() || resolveDefaultBridgeScriptPath();
      const server =
        opts.localtunnelServer?.trim() ||
        process.env['FOLDERFORGE_LOCALTUNNEL_SERVER']?.trim() ||
        'https://localtunnel.me';
      const subdomain =
        opts.subdomain?.trim() || process.env['FOLDERFORGE_LOCALTUNNEL_SUBDOMAIN']?.trim();

      const args = [
        bridgeScriptPath,
        '--port',
        String(port),
        ...(subdomain ? ['--subdomain', subdomain] : []),
        '--server',
        server,
      ];

      const protocol: 'https' | 'http' = server.toLowerCase().startsWith('http://')
        ? 'http'
        : 'https';

      return {
        provider,
        protocol,
        executable,
        args,
        commandLine: buildShellCommandLine(executable, args, platform),
        extractUrl,
      };
    }

    case 'bore': {
      const executable =
        opts.binaryPath?.trim() || defaultExecutableFallback('bore', platform, binDir);
      const boreServer =
        opts.boreServer?.trim() ||
        process.env['FOLDERFORGE_BORE_SERVER']?.trim() ||
        'bore.pub';
      const args = ['local', String(port), '--to', boreServer];

      return {
        provider,
        protocol: 'http',
        executable,
        args,
        commandLine: buildShellCommandLine(executable, args, platform),
        extractUrl,
      };
    }

    case 'tailscale': {
      const executable =
        opts.binaryPath?.trim() || defaultExecutableFallback('tailscale', platform, binDir);
      const args = ['funnel', String(port)];

      return {
        provider,
        protocol: 'https',
        executable,
        args,
        commandLine: buildShellCommandLine(executable, args, platform),
        extractUrl,
      };
    }

    case 'ngrok': {
      const executable =
        opts.binaryPath?.trim() || defaultExecutableFallback('ngrok', platform, binDir);
      const authtoken =
        opts.ngrokAuthtoken?.trim() ||
        process.env['FOLDERFORGE_NGROK_AUTHTOKEN']?.trim() ||
        process.env['NGROK_AUTHTOKEN']?.trim();
      const args = [
        'http',
        String(port),
        '--log=stdout',
        ...(authtoken ? ['--authtoken', authtoken] : []),
      ];

      return {
        provider,
        protocol: 'https',
        executable,
        args,
        commandLine: buildShellCommandLine(executable, args, platform),
        extractUrl,
      };
    }
  }
}

/**
 * Ordered zero-account HTTPS failover chain used when the `'auto'` provider is selected.
 * Places Pinggy (SSH over TCP port 443) right after Cloudflare so networks blocking
 * Cloudflare port 7844 / *.trycloudflare.com DNS or outbound SSH port 22 still succeed immediately.
 */
export function autoFailoverOrder(): Exclude<TunnelProviderId, 'auto'>[] {
  return ['cloudflare', 'pinggy', 'localhost-run', 'serveo', 'localtunnel'];
}

/**
 * Inspects local CLI/binary availability and returns status descriptors for all 9
 * tunnel provider entries (`auto` + 8 concrete providers).
 */
const KNOWN_PLATFORMS = new Set<string>([
  'aix', 'android', 'darwin', 'freebsd', 'haiku', 'linux', 'openbsd', 'sunos', 'win32', 'cygwin', 'netbsd',
]);

export function listTunnelProvidersStatus(
  platformOrBinDir?: string,
  customBinDir?: string,
): TunnelProviderStatus[] {
  const isPlat = platformOrBinDir !== undefined && KNOWN_PLATFORMS.has(platformOrBinDir) && customBinDir !== undefined;
  const isOnlyPlat = platformOrBinDir !== undefined && KNOWN_PLATFORMS.has(platformOrBinDir) && customBinDir === undefined;
  const platform: NodeJS.Platform = isPlat || isOnlyPlat
    ? (platformOrBinDir as NodeJS.Platform)
    : process.platform;
  const resolvedCustomBin = isPlat
    ? customBinDir
    : isOnlyPlat
      ? undefined
      : platformOrBinDir;
  const binDir = resolvedCustomBin?.trim() || defaultTunnelBinDir(platform);

  const cloudflaredPath = findExecutableOnPath(['cloudflared'], platform, binDir);
  const sshPath = findExecutableOnPath(['ssh'], platform, binDir);
  const borePath = findExecutableOnPath(['bore'], platform, binDir);
  const tailscalePath = findExecutableOnPath(['tailscale'], platform, binDir);
  const ngrokPath = findExecutableOnPath(['ngrok'], platform, binDir);

  const primaryAutoBinary = cloudflaredPath ?? sshPath ?? process.execPath;

  return [
    {
      id: 'auto',
      label: 'Auto (Smart Zero-Account Failover)',
      badge: 'Zero Config · Failover',
      freeTierSummary:
        'Tries Cloudflare Quick Tunnel first, then fails over through localhost.run, Pinggy, Serveo, and built-in Localtunnel.',
      requiresAccount: false,
      protocol: 'https',
      availability: 'ready',
      binaryPath: primaryAutoBinary,
      detail:
        cloudflaredPath !== undefined
          ? `Ready via ${cloudflaredPath} with SSH and built-in Node.js Localtunnel failover.`
          : 'Ready with automatic cloudflared bootstrap plus SSH and built-in Node.js Localtunnel failover.',
    },
    {
      id: 'cloudflare',
      label: 'Cloudflare Quick Tunnel',
      badge: 'Fastest Free HTTPS',
      freeTierSummary:
        'Unlimited bandwidth free HTTPS tunnel on *.trycloudflare.com with HTTP/2 edge transport and zero signup.',
      requiresAccount: false,
      protocol: 'https',
      availability: cloudflaredPath !== undefined ? 'ready' : 'auto-install',
      ...(cloudflaredPath !== undefined ? { binaryPath: cloudflaredPath } : {}),
      detail:
        cloudflaredPath !== undefined
          ? `Detected cloudflared at ${cloudflaredPath}.`
          : `Will automatically download official cloudflared binary to ${binDir} on launch.`,
    },
    {
      id: 'localhost-run',
      label: 'localhost.run (SSH)',
      badge: 'Zero-Install SSH',
      freeTierSummary:
        'Instant anonymous HTTPS tunnel on *.lhr.life using standard system OpenSSH with no signup.',
      requiresAccount: false,
      protocol: 'https',
      availability: sshPath !== undefined ? 'ready' : 'needs-cli',
      ...(sshPath !== undefined ? { binaryPath: sshPath } : {}),
      detail:
        sshPath !== undefined
          ? `Ready using system OpenSSH client at ${sshPath}.`
          : 'Requires OpenSSH client (ssh) installed on the host.',
    },
    {
      id: 'pinggy',
      label: 'Pinggy Free (SSH over 443)',
      badge: 'Firewall-Friendly',
      freeTierSummary:
        'Free 60-minute anonymous HTTPS sessions over TCP port 443 with automatic ephemeral Ed25519 SSH key setup.',
      requiresAccount: false,
      protocol: 'https',
      availability: sshPath !== undefined ? 'ready' : 'needs-cli',
      ...(sshPath !== undefined ? { binaryPath: sshPath } : {}),
      detail:
        sshPath !== undefined
          ? `Ready via ${sshPath} over port 443 with auto-managed ff_tunnel_ed25519 key.`
          : 'Requires OpenSSH client (ssh and ssh-keygen) installed on the host.',
    },
    {
      id: 'serveo',
      label: 'Serveo (SSH)',
      badge: 'Zero-Install SSH',
      freeTierSummary:
        'Free anonymous HTTPS forwarding on *.serveousercontent.com via standard OpenSSH reverse port forwarding.',
      requiresAccount: false,
      protocol: 'https',
      availability: sshPath !== undefined ? 'ready' : 'needs-cli',
      ...(sshPath !== undefined ? { binaryPath: sshPath } : {}),
      detail:
        sshPath !== undefined
          ? `Ready using system OpenSSH client at ${sshPath}.`
          : 'Requires OpenSSH client (ssh) installed on the host.',
    },
    {
      id: 'localtunnel',
      label: 'Localtunnel (Built-in Node Bridge)',
      badge: 'Always Built-In',
      freeTierSummary:
        'Pure Node.js native TCP/HTTP tunnel bridge to localtunnel.me requiring zero external binaries or accounts.',
      requiresAccount: false,
      protocol: 'https',
      availability: 'ready',
      binaryPath: process.execPath,
      detail: `Ready out of the box via built-in Node.js runtime (${process.execPath}).`,
    },
    {
      id: 'bore',
      label: 'bore.pub (Rust TCP Tunnel)',
      badge: 'Lightweight HTTP',
      freeTierSummary:
        'Ultra-lightweight unauthenticated public HTTP TCP port forwarding via ekzhang/bore v0.6.0.',
      requiresAccount: false,
      protocol: 'http',
      availability: borePath !== undefined ? 'ready' : 'auto-install',
      ...(borePath !== undefined ? { binaryPath: borePath } : {}),
      detail:
        borePath !== undefined
          ? `Detected bore binary at ${borePath}.`
          : `Will automatically download official bore v0.6.0 binary to ${binDir} on launch.`,
    },
    {
      id: 'tailscale',
      label: 'Tailscale Funnel',
      badge: 'Own Tailnet Domain',
      freeTierSummary:
        'Stable persistent HTTPS endpoint on *.ts.net routed through your authenticated Tailscale node.',
      requiresAccount: true,
      protocol: 'https',
      availability: tailscalePath !== undefined ? 'ready' : 'needs-cli',
      ...(tailscalePath !== undefined ? { binaryPath: tailscalePath } : {}),
      detail:
        tailscalePath !== undefined
          ? `Detected Tailscale CLI at ${tailscalePath} (requires Tailscale Funnel enabled on tailnet).`
          : 'Requires Tailscale CLI installed and authenticated with Funnel enabled.',
    },
    {
      id: 'ngrok',
      label: 'ngrok',
      badge: 'Bring Your Token',
      freeTierSummary:
        'Free static dev domain HTTPS tunnel with request inspection (requires free ngrok account & authtoken).',
      requiresAccount: true,
      protocol: 'https',
      availability: ngrokPath !== undefined ? 'ready' : 'needs-cli',
      ...(ngrokPath !== undefined ? { binaryPath: ngrokPath } : {}),
      detail:
        ngrokPath !== undefined
          ? `Detected ngrok CLI at ${ngrokPath}.`
          : 'Requires ngrok CLI installed and configured with an authtoken.',
    },
  ];
}
