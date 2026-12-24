import { spawnSync } from 'node:child_process';
import {
  accessSync,
  constants,
  existsSync as fsExistsSync,
  readdirSync as fsReaddirSync,
  readFileSync,
  statSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir as osHomedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve, sep, win32 as pathWin32 } from 'node:path';

export type CapabilityStatus = 'available' | 'missing' | 'degraded';

export type CapabilityCategory =
  | 'browser'
  | 'creative'
  | 'media'
  | 'office'
  | 'sandbox'
  | 'display'
  | 'compute';

export type CapabilityEntry = HostCapabilityEntry;

export interface HostCapabilityEntry {
  id:
    | 'playwright'
    | 'chromium'
    | 'godot'
    | 'unity'
    | 'unreal'
    | 'blender'
    | 'blockbench'
    | 'aseprite'
    | 'krita'
    | 'tiled'
    | 'openscad'
    | 'gimp'
    | 'inkscape'
    | 'photoshop'
    | 'illustrator'
    | 'aftereffects'
    | 'premiere'
    | 'substance_painter'
    | 'substance_designer'
    | 'houdini'
    | 'maya'
    | 'cinema4d'
    | 'davinci_resolve'
    | 'reaper'
    | 'audacity'
    | 'obs'
    | 'freecad'
    | 'kicad'
    | 'roblox'
    | 'ollama'
    | 'ffmpeg'
    | 'fluidsynth'
    | 'rhubarb'
    | 'comfyui'
    | 'libreoffice'
    | 'docker'
    | 'podman'
    | 'display'
    | 'xvfb'
    | 'gpu';
  label: string;
  category: CapabilityCategory;
  status: CapabilityStatus;
  available: boolean;
  version?: string;
  path?: string;
  detail?: string;
}

export interface CapabilityManifest {
  schemaVersion: 1;
  detectedAt: string;
  platform: NodeJS.Platform;
  arch: string;
  nodeVersion: string;
  summary: {
    total: number;
    available: number;
    degraded: number;
    missing: number;
    sensesReady: string[];
  };
  capabilities: HostCapabilityEntry[];
}

export interface CapabilityExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  status: number | null;
}

export interface CapabilityProbeDeps {
  exec: (command: string, args: string[], timeoutMs?: number) => CapabilityExecResult;
  which: (binary: string) => string | null;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  arch: string;
  nodeVersion: string;
  now: number;
  homedir: () => string;
  existsSync: (targetPath: string) => boolean;
  readdirSync: (targetPath: string) => string[];
  resolvePackageVersion: (packageName: string) => { version: string; path?: string } | null;
}

const DEFAULT_TIMEOUT_MS = 1_500;
const requireFromManifest = createRequire(import.meta.url);

function hasPathSeparator(command: string): boolean {
  return command.includes('/') || command.includes('\\') || command.includes(sep);
}

function isExecutableFile(candidate: string, platform: NodeJS.Platform): boolean {
  try {
    if (platform !== 'win32') {
      accessSync(candidate, constants.X_OK);
    }
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function defaultWhich(
  binary: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform
): string | null {
  if (!binary.trim()) return null;
  if (hasPathSeparator(binary)) {
    const candidate = isAbsolute(binary) ? binary : resolve(binary);
    return isExecutableFile(candidate, platform) ? candidate : null;
  }

  const pathValue = env.PATH ?? env.Path ?? env.path ?? '';
  const pathDelimiter = platform === 'win32' ? ';' : delimiter;
  const extensions =
    platform === 'win32'
      ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
      : [''];

  for (const directory of pathValue.split(pathDelimiter).filter(Boolean)) {
    for (const extension of extensions) {
      const candidate = join(
        directory,
        platform === 'win32' ? `${binary}${extension}` : binary
      );
      if (isExecutableFile(candidate, platform)) return candidate;
    }
  }
  return null;
}

function defaultExec(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  timeoutMs = DEFAULT_TIMEOUT_MS
): CapabilityExecResult {
  try {
    const boundedTimeout = Math.max(100, Math.min(timeoutMs, DEFAULT_TIMEOUT_MS));
    const isWindowsScript = platform === 'win32' && /\.(?:cmd|bat)$/i.test(command);
    const result = spawnSync(command, args, {
      env,
      encoding: 'utf8',
      timeout: boundedTimeout,
      windowsHide: true,
      ...(isWindowsScript ? { shell: env.ComSpec ?? env.COMSPEC ?? 'cmd.exe' } : {}),
    });
    return {
      ok: result.status === 0 && result.error === undefined,
      stdout: String(result.stdout ?? '').trim(),
      stderr: String(result.stderr ?? result.error?.message ?? '').trim(),
      status: result.status,
    };
  } catch (error) {
    return {
      ok: false,
      stdout: '',
      stderr: error instanceof Error ? error.message : String(error),
      status: null,
    };
  }
}

function defaultResolvePackageVersion(
  packageName: string
): { version: string; path?: string } | null {
  try {
    const pkgPath = requireFromManifest.resolve(`${packageName}/package.json`);
    const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown };
    if (typeof parsed.version === 'string' && parsed.version.trim()) {
      return { version: parsed.version.trim(), path: pkgPath };
    }
    return null;
  } catch {
    return null;
  }
}

function safeWhich(deps: CapabilityProbeDeps, binary: string): string | null {
  try {
    return deps.which(binary);
  } catch {
    return null;
  }
}

function safeExec(
  deps: CapabilityProbeDeps,
  command: string,
  args: string[],
  timeoutMs = DEFAULT_TIMEOUT_MS
): CapabilityExecResult {
  try {
    return deps.exec(command, args, timeoutMs);
  } catch (error) {
    return {
      ok: false,
      stdout: '',
      stderr: error instanceof Error ? error.message : String(error),
      status: null,
    };
  }
}

function safeExists(deps: CapabilityProbeDeps, targetPath: string): boolean {
  try {
    return deps.existsSync(targetPath);
  } catch {
    return false;
  }
}

function safeReaddir(deps: CapabilityProbeDeps, targetPath: string): string[] {
  try {
    return deps.readdirSync(targetPath);
  } catch {
    return [];
  }
}

function safeResolvePackage(
  deps: CapabilityProbeDeps,
  packageName: string
): { version: string; path?: string } | null {
  try {
    return deps.resolvePackageVersion(packageName);
  } catch {
    return null;
  }
}

function firstLine(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return '';
}

function extractVersion(output: string): string | undefined {
  const line = firstLine(output);
  if (!line) return undefined;
  const semverMatch = line.match(/\b(\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)?)\b/);
  return semverMatch?.[1] ?? line;
}

function findFirstBinary(deps: CapabilityProbeDeps, names: string[]): string | null {
  for (const name of names) {
    const resolved = safeWhich(deps, name);
    if (resolved) return resolved;
  }
  return null;
}

function probeSimpleBinary(
  deps: CapabilityProbeDeps,
  options: {
    id: HostCapabilityEntry['id'];
    label: string;
    category: CapabilityCategory;
    envKeys?: string[];
    binaries: string[];
    candidatePaths?: string[];
    versionArgs: string[];
  }
): HostCapabilityEntry {
  let binaryPath: string | null = null;

  for (const key of options.envKeys ?? []) {
    const candidate = deps.env[key]?.trim();
    if (candidate && safeExists(deps, candidate)) {
      binaryPath = candidate;
      break;
    }
  }

  if (!binaryPath) {
    binaryPath = findFirstBinary(deps, options.binaries);
  }

  if (!binaryPath && options.candidatePaths) {
    for (const candidate of options.candidatePaths) {
      if (candidate && safeExists(deps, candidate)) {
        binaryPath = candidate;
        break;
      }
    }
  }

  if (!binaryPath) {
    return {
      id: options.id,
      label: options.label,
      category: options.category,
      status: 'missing',
      available: false,
      detail: `Not found on PATH (${options.binaries.join(', ')})`,
    };
  }

  const versionResult = safeExec(deps, binaryPath, options.versionArgs, 1_200);
  const version = versionResult.ok
    ? extractVersion(versionResult.stdout || versionResult.stderr)
    : undefined;

  return {
    id: options.id,
    label: options.label,
    category: options.category,
    status: 'available',
    available: true,
    path: binaryPath,
    ...(version ? { version } : {}),
  };
}

function windowsProgramDirs(deps: CapabilityProbeDeps): string[] {
  if (deps.platform !== 'win32') return [];
  const candidates = [
    deps.env.ProgramFiles?.trim() || 'C:\\Program Files',
    deps.env['ProgramFiles(x86)']?.trim() || 'C:\\Program Files (x86)',
    deps.env.LOCALAPPDATA?.trim()
      ? pathWin32.join(deps.env.LOCALAPPDATA.trim(), 'Programs')
      : '',
  ].filter(Boolean);
  return [...new Set(candidates)];
}

function macHomebrewPrefixes(deps: CapabilityProbeDeps, binaries: string[]): string[] {
  if (deps.platform !== 'darwin') return [];
  const out: string[] = [];
  for (const prefix of ['/opt/homebrew/bin', '/usr/local/bin']) {
    for (const bin of binaries) {
      out.push(join(prefix, bin));
    }
  }
  return out;
}

function detectPlaywright(deps: CapabilityProbeDeps): HostCapabilityEntry {
  for (const pkg of ['@playwright/mcp', 'playwright-core']) {
    const resolved = safeResolvePackage(deps, pkg);
    if (resolved) {
      return {
        id: 'playwright',
        label: 'Playwright',
        category: 'browser',
        status: 'available',
        available: true,
        version: resolved.version,
        ...(resolved.path ? { path: resolved.path } : {}),
        detail: `Resolved ${pkg}`,
      };
    }
  }
  return {
    id: 'playwright',
    label: 'Playwright',
    category: 'browser',
    status: 'missing',
    available: false,
    detail: '@playwright/mcp and playwright-core could not be resolved',
  };
}

function playwrightCacheDirs(deps: CapabilityProbeDeps): string[] {
  const dirs: string[] = [];
  const custom = deps.env.PLAYWRIGHT_BROWSERS_PATH?.trim();
  if (custom && custom !== '0') {
    dirs.push(custom);
  }

  let home = '';
  try {
    home = deps.homedir();
  } catch {
    home = '';
  }

  if (deps.platform === 'win32') {
    const localAppData = deps.env.LOCALAPPDATA?.trim();
    if (localAppData) dirs.push(join(localAppData, 'ms-playwright'));
    if (home) dirs.push(join(home, 'AppData', 'Local', 'ms-playwright'));
  } else if (deps.platform === 'darwin') {
    if (home) {
      dirs.push(join(home, 'Library', 'Caches', 'ms-playwright'));
      dirs.push(join(home, '.cache', 'ms-playwright'));
    }
  } else {
    if (home) dirs.push(join(home, '.cache', 'ms-playwright'));
  }

  return [...new Set(dirs)];
}

function detectChromium(deps: CapabilityProbeDeps): HostCapabilityEntry {
  for (const key of ['PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH', 'CHROME_PATH']) {
    const candidate = deps.env[key]?.trim();
    if (candidate && safeExists(deps, candidate)) {
      const versionResult = safeExec(deps, candidate, ['--version'], 1_200);
      const version = versionResult.ok
        ? extractVersion(versionResult.stdout || versionResult.stderr)
        : undefined;
      return {
        id: 'chromium',
        label: 'Chromium',
        category: 'browser',
        status: 'available',
        available: true,
        path: candidate,
        ...(version ? { version } : {}),
        detail: `Configured via ${key}`,
      };
    }
  }

  const binPath = findFirstBinary(deps, [
    'chromium',
    'chromium-browser',
    'google-chrome',
    'chrome',
    'msedge',
  ]);
  if (binPath) {
    const versionResult = safeExec(deps, binPath, ['--version'], 1_200);
    const version = versionResult.ok
      ? extractVersion(versionResult.stdout || versionResult.stderr)
      : undefined;
    return {
      id: 'chromium',
      label: 'Chromium',
      category: 'browser',
      status: 'available',
      available: true,
      path: binPath,
      ...(version ? { version } : {}),
    };
  }

  if (deps.platform === 'win32') {
    const localAppData = deps.env.LOCALAPPDATA?.trim();
    const winBrowsers = [
      ...windowsProgramDirs(deps).flatMap((dir) => [
        pathWin32.join(dir, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        pathWin32.join(dir, 'Chromium', 'Application', 'chrome.exe'),
        pathWin32.join(dir, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        pathWin32.join(dir, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      ]),
      ...(localAppData
        ? [
            pathWin32.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
            pathWin32.join(localAppData, 'Chromium', 'Application', 'chrome.exe'),
            pathWin32.join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
          ]
        : []),
    ];
    for (const exePath of winBrowsers) {
      if (safeExists(deps, exePath)) {
        return {
          id: 'chromium',
          label: 'Chromium',
          category: 'browser',
          status: 'available',
          available: true,
          path: exePath,
          detail: 'Windows installed browser',
        };
      }
    }
  }

  if (deps.platform === 'darwin') {
    const macApps = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    ];
    for (const appPath of macApps) {
      if (safeExists(deps, appPath)) {
        const versionResult = safeExec(deps, appPath, ['--version'], 1_200);
        const version = versionResult.ok
          ? extractVersion(versionResult.stdout || versionResult.stderr)
          : undefined;
        return {
          id: 'chromium',
          label: 'Chromium',
          category: 'browser',
          status: 'available',
          available: true,
          path: appPath,
          ...(version ? { version } : {}),
          detail: 'macOS application bundle',
        };
      }
    }
  }

  for (const cacheDir of playwrightCacheDirs(deps)) {
    if (!safeExists(deps, cacheDir)) continue;
    const entries = safeReaddir(deps, cacheDir);
    const chromiumDir = entries.find(
      (entry) =>
        entry.startsWith('chromium-') || entry.startsWith('chromium_headless_shell-')
    );
    if (chromiumDir) {
      const revision = chromiumDir.split('-').pop();
      return {
        id: 'chromium',
        label: 'Chromium',
        category: 'browser',
        status: 'available',
        available: true,
        path: join(cacheDir, chromiumDir),
        ...(revision ? { version: revision } : {}),
        detail: 'Found in Playwright browser cache',
      };
    }
  }

  return {
    id: 'chromium',
    label: 'Chromium',
    category: 'browser',
    status: 'missing',
    available: false,
    detail: 'No Chromium/Chrome binary or Playwright browser cache found',
  };
}

function detectDocker(deps: CapabilityProbeDeps): HostCapabilityEntry {
  const binPath = safeWhich(deps, 'docker');
  if (!binPath) {
    return {
      id: 'docker',
      label: 'Docker',
      category: 'sandbox',
      status: 'missing',
      available: false,
      detail: 'Optional (FolderForge runs natively in process mode without Docker)',
    };
  }

  const versionResult = safeExec(deps, binPath, ['--version'], 1_200);
  const cliVersion = versionResult.ok
    ? extractVersion(versionResult.stdout || versionResult.stderr)
    : undefined;

  const infoResult = safeExec(
    deps,
    binPath,
    ['info', '--format', '{{.ServerVersion}}'],
    1_500
  );
  const serverVersion = infoResult.ok ? firstLine(infoResult.stdout) : '';

  if (infoResult.ok && serverVersion) {
    return {
      id: 'docker',
      label: 'Docker',
      category: 'sandbox',
      status: 'available',
      available: true,
      path: binPath,
      version: cliVersion ?? serverVersion,
      detail: `Daemon reachable (server ${serverVersion})`,
    };
  }

  const reason = firstLine(infoResult.stderr);
  return {
    id: 'docker',
    label: 'Docker',
    category: 'sandbox',
    status: 'degraded',
    available: false,
    path: binPath,
    ...(cliVersion ? { version: cliVersion } : {}),
    detail: reason
      ? `CLI installed but daemon is not reachable: ${reason}`
      : 'CLI installed but daemon is not reachable',
  };
}

function detectDisplay(deps: CapabilityProbeDeps): HostCapabilityEntry {
  const wayland = deps.env.WAYLAND_DISPLAY?.trim();
  const x11 = deps.env.DISPLAY?.trim();

  if (deps.platform === 'darwin' || deps.platform === 'win32') {
    const sshHeadless = Boolean(deps.env.SSH_CONNECTION?.trim()) && !x11 && !wayland;
    if (sshHeadless) {
      return {
        id: 'display',
        label: 'Desktop Display',
        category: 'display',
        status: 'missing',
        available: false,
        detail: 'Headless SSH session without desktop display',
      };
    }
    return {
      id: 'display',
      label: 'Desktop Display',
      category: 'display',
      status: 'available',
      available: true,
      detail:
        deps.platform === 'darwin'
          ? 'Native macOS desktop display'
          : 'Native Windows desktop display',
    };
  }

  if (wayland) {
    return {
      id: 'display',
      label: 'Desktop Display',
      category: 'display',
      status: 'available',
      available: true,
      detail: `Wayland (${wayland})`,
    };
  }
  if (x11) {
    return {
      id: 'display',
      label: 'Desktop Display',
      category: 'display',
      status: 'available',
      available: true,
      detail: `X11 (${x11})`,
    };
  }

  return {
    id: 'display',
    label: 'Desktop Display',
    category: 'display',
    status: 'missing',
    available: false,
    detail: 'Headless environment (DISPLAY and WAYLAND_DISPLAY unset)',
  };
}

function detectXvfb(deps: CapabilityProbeDeps): HostCapabilityEntry {
  const binPath = findFirstBinary(deps, ['xvfb-run', 'Xvfb']);
  if (binPath) {
    return {
      id: 'xvfb',
      label: 'Xvfb',
      category: 'display',
      status: 'available',
      available: true,
      path: binPath,
      detail: 'Virtual framebuffer display available',
    };
  }

  if (deps.platform === 'darwin' || deps.platform === 'win32') {
    return {
      id: 'xvfb',
      label: 'Xvfb',
      category: 'display',
      status: 'missing',
      available: false,
      detail: 'Not needed on native desktop OS',
    };
  }

  return {
    id: 'xvfb',
    label: 'Xvfb',
    category: 'display',
    status: 'missing',
    available: false,
    detail: 'xvfb-run and Xvfb not found on PATH',
  };
}

function detectGpu(deps: CapabilityProbeDeps): HostCapabilityEntry {
  const nvidiaSmi = safeWhich(deps, 'nvidia-smi');
  if (nvidiaSmi) {
    const result = safeExec(
      deps,
      nvidiaSmi,
      ['--query-gpu=name', '--format=csv,noheader'],
      1_500
    );
    const gpuName = result.ok ? firstLine(result.stdout) : '';
    if (gpuName) {
      return {
        id: 'gpu',
        label: 'GPU',
        category: 'compute',
        status: 'available',
        available: true,
        path: nvidiaSmi,
        detail: gpuName,
      };
    }
  }

  const rocmSmi = safeWhich(deps, 'rocm-smi');
  if (rocmSmi) {
    const result = safeExec(deps, rocmSmi, ['--showproductname'], 1_500);
    const gpuLine = result.ok ? firstLine(result.stdout) : '';
    if (gpuLine) {
      return {
        id: 'gpu',
        label: 'GPU',
        category: 'compute',
        status: 'available',
        available: true,
        path: rocmSmi,
        detail: gpuLine,
      };
    }
  }

  if (deps.platform === 'linux' && safeExists(deps, '/dev/dri/renderD128')) {
    return {
      id: 'gpu',
      label: 'GPU',
      category: 'compute',
      status: 'available',
      available: true,
      path: '/dev/dri/renderD128',
      detail: 'Linux DRM render node available',
    };
  }

  if (deps.platform === 'darwin') {
    const result = safeExec(deps, 'system_profiler', ['SPDisplaysDataType'], 1_500);
    if (result.ok && result.stdout) {
      const modelMatch = result.stdout.match(/Chipset Model:\s*(.+)/i);
      const model = modelMatch?.[1]?.trim() || firstLine(result.stdout);
      if (model) {
        return {
          id: 'gpu',
          label: 'GPU',
          category: 'compute',
          status: 'available',
          available: true,
          detail: model,
        };
      }
    }
  }

  if (deps.platform === 'win32') {
    const ps = safeWhich(deps, 'powershell') ?? 'powershell.exe';
    const result = safeExec(
      deps,
      ps,
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '(Get-CimInstance Win32_VideoController | Select-Object -First 1 -ExpandProperty Name)',
      ],
      1_500
    );
    const model = result.ok ? firstLine(result.stdout) : '';
    if (model) {
      return {
        id: 'gpu',
        label: 'GPU',
        category: 'compute',
        status: 'available',
        available: true,
        detail: model,
      };
    }
  }

  return {
    id: 'gpu',
    label: 'GPU',
    category: 'compute',
    status: 'missing',
    available: false,
    detail: 'No supported GPU device detected',
  };
}

function windowsBlenderCandidates(deps: CapabilityProbeDeps): string[] {
  if (deps.platform !== 'win32') return [];
  const out: string[] = [];
  for (const dir of windowsProgramDirs(deps)) {
    const foundation = pathWin32.join(dir, 'Blender Foundation');
    if (!safeExists(deps, foundation)) continue;
    for (const sub of safeReaddir(deps, foundation).sort().reverse()) {
      out.push(pathWin32.join(foundation, sub, 'blender.exe'));
    }
  }
  return out;
}

export function detectHostCapabilities(
  partialDeps: Partial<CapabilityProbeDeps> = {}
): CapabilityManifest {
  const env = partialDeps.env ?? process.env;
  const platform = partialDeps.platform ?? process.platform;
  const arch = partialDeps.arch ?? process.arch;
  const nodeVersion = partialDeps.nodeVersion ?? process.versions.node;
  const now = partialDeps.now ?? Date.now();

  const deps: CapabilityProbeDeps = {
    env,
    platform,
    arch,
    nodeVersion,
    now,
    homedir: partialDeps.homedir ?? osHomedir,
    existsSync: partialDeps.existsSync ?? fsExistsSync,
    readdirSync: partialDeps.readdirSync ?? ((p) => fsReaddirSync(p)),
    which: partialDeps.which ?? ((bin) => defaultWhich(bin, env, platform)),
    exec:
      partialDeps.exec ??
      ((cmd, args, timeoutMs) => defaultExec(cmd, args, env, platform, timeoutMs)),
    resolvePackageVersion:
      partialDeps.resolvePackageVersion ?? defaultResolvePackageVersion,
  };

  const winDirs = windowsProgramDirs(deps);

  const capabilities: HostCapabilityEntry[] = [
    detectPlaywright(deps),
    detectChromium(deps),
    probeSimpleBinary(deps, {
      id: 'godot',
      label: 'Godot',
      category: 'creative',
      envKeys: ['GODOT_BIN'],
      binaries: ['godot', 'godot4'],
      candidatePaths: [
        ...macHomebrewPrefixes(deps, ['godot', 'godot4']),
        ...(deps.platform === 'darwin'
          ? ['/Applications/Godot.app/Contents/MacOS/Godot']
          : []),
      ],
      versionArgs: ['--version'],
    }),
    probeSimpleBinary(deps, {
      id: 'blender',
      label: 'Blender',
      category: 'creative',
      envKeys: ['BLENDER_BIN'],
      binaries: ['blender'],
      candidatePaths: [
        ...macHomebrewPrefixes(deps, ['blender']),
        ...(deps.platform === 'darwin'
          ? ['/Applications/Blender.app/Contents/MacOS/Blender']
          : []),
        ...windowsBlenderCandidates(deps),
      ],
      versionArgs: ['--version'],
    }),
    probeSimpleBinary(deps, {
      id: 'gimp',
      label: 'GIMP',
      category: 'creative',
      binaries: ['gimp', 'gimp-console'],
      candidatePaths: [
        ...macHomebrewPrefixes(deps, ['gimp']),
        ...(deps.platform === 'darwin'
          ? ['/Applications/GIMP.app/Contents/MacOS/gimp']
          : []),
        ...winDirs.flatMap((d) => [
          pathWin32.join(d, 'GIMP 2', 'bin', 'gimp-console-2.10.exe'),
          pathWin32.join(d, 'GIMP 2', 'bin', 'gimp-2.10.exe'),
        ]),
      ],
      versionArgs: ['--version'],
    }),
    probeSimpleBinary(deps, {
      id: 'inkscape',
      label: 'Inkscape',
      category: 'creative',
      binaries: ['inkscape'],
      candidatePaths: [
        ...macHomebrewPrefixes(deps, ['inkscape']),
        ...(deps.platform === 'darwin'
          ? ['/Applications/Inkscape.app/Contents/MacOS/inkscape']
          : []),
        ...winDirs.map((d) => pathWin32.join(d, 'Inkscape', 'bin', 'inkscape.exe')),
      ],
      versionArgs: ['--version'],
    }),
    probeSimpleBinary(deps, {
      id: 'ffmpeg',
      label: 'FFmpeg',
      category: 'media',
      binaries: ['ffmpeg'],
      candidatePaths: [...macHomebrewPrefixes(deps, ['ffmpeg'])],
      versionArgs: ['-version'],
    }),
    probeSimpleBinary(deps, {
      id: 'libreoffice',
      label: 'LibreOffice',
      category: 'office',
      binaries: ['soffice', 'libreoffice'],
      candidatePaths: [
        ...macHomebrewPrefixes(deps, ['soffice', 'libreoffice']),
        ...(deps.platform === 'darwin'
          ? ['/Applications/LibreOffice.app/Contents/MacOS/soffice']
          : []),
        ...winDirs.map((d) => pathWin32.join(d, 'LibreOffice', 'program', 'soffice.exe')),
      ],
      versionArgs: ['--version'],
    }),
    detectDocker(deps),
    probeSimpleBinary(deps, {
      id: 'podman',
      label: 'Podman',
      category: 'sandbox',
      binaries: ['podman'],
      candidatePaths: [...macHomebrewPrefixes(deps, ['podman'])],
      versionArgs: ['--version'],
    }),
    detectDisplay(deps),
    detectXvfb(deps),
    detectGpu(deps),
  ];

  const available = capabilities.filter((entry) => entry.status === 'available').length;
  const degraded = capabilities.filter((entry) => entry.status === 'degraded').length;
  const missing = capabilities.filter((entry) => entry.status === 'missing').length;
  const sensesReady = capabilities
    .filter((entry) => entry.available)
    .map((entry) => entry.id);

  return {
    schemaVersion: 1,
    detectedAt: new Date(now).toISOString(),
    platform,
    arch,
    nodeVersion,
    summary: {
      total: capabilities.length,
      available,
      degraded,
      missing,
      sensesReady,
    },
    capabilities,
  };
}

/**
 * Detect extended Creative, Asset, Graphics, Audio & Multi-Engine Game tools
 * across Windows 11 (`win32`), macOS (`darwin`), and Linux (`linux`) without
 * altering the 13-entry core `detectHostCapabilities` contract.
 */
export function detectCreativeHostCapabilities(
  partialDeps: Partial<CapabilityProbeDeps> = {},
): HostCapabilityEntry[] {
  const env = partialDeps.env ?? process.env;
  const platform = partialDeps.platform ?? process.platform;
  const arch = partialDeps.arch ?? process.arch;
  const nodeVersion = partialDeps.nodeVersion ?? process.versions.node;
  const now = partialDeps.now ?? Date.now();

  const deps: CapabilityProbeDeps = {
    env,
    platform,
    arch,
    nodeVersion,
    now,
    homedir: partialDeps.homedir ?? osHomedir,
    existsSync: partialDeps.existsSync ?? fsExistsSync,
    readdirSync: partialDeps.readdirSync ?? ((p) => fsReaddirSync(p)),
    which: partialDeps.which ?? ((bin) => defaultWhich(bin, env, platform)),
    exec:
      partialDeps.exec ??
      ((cmd, args, timeoutMs) => defaultExec(cmd, args, env, platform, timeoutMs)),
    resolvePackageVersion:
      partialDeps.resolvePackageVersion ?? defaultResolvePackageVersion,
  };

  const winDirs = windowsProgramDirs(deps);
  const home = deps.homedir();
  const localAppData =
    deps.platform === 'win32'
      ? env['LOCALAPPDATA']?.trim() || pathWin32.join(home, 'AppData', 'Local')
      : '';
  const appData =
    deps.platform === 'win32'
      ? env['APPDATA']?.trim() || pathWin32.join(home, 'AppData', 'Roaming')
      : '';

  const detectUnity = (): HostCapabilityEntry => {
    const hubJsonCandidates =
      deps.platform === 'win32'
        ? [pathWin32.join(appData, 'UnityHub', 'editors.json')]
        : deps.platform === 'darwin'
          ? [join(home, 'Library', 'Application Support', 'UnityHub', 'editors.json')]
          : [join(home, '.config', 'UnityHub', 'editors.json')];
    for (const hubJson of hubJsonCandidates) {
      if (safeExists(deps, hubJson)) {
        return {
          id: 'unity',
          label: 'Unity Engine',
          category: 'creative',
          status: 'available',
          available: true,
          path: hubJson,
          detail: 'Unity Hub editors configured',
        };
      }
    }
    return probeSimpleBinary(deps, {
      id: 'unity',
      label: 'Unity Engine',
      category: 'creative',
      envKeys: ['UNITY_BIN'],
      binaries: ['Unity', 'unity-editor', 'unityhub'],
      candidatePaths: [
        ...(deps.platform === 'darwin'
          ? ['/Applications/Unity Hub.app/Contents/MacOS/Unity Hub']
          : []),
        ...winDirs.map((d) => pathWin32.join(d, 'Unity Hub', 'Unity Hub.exe')),
      ],
      versionArgs: ['--version'],
    });
  };

  const detectUnreal = (): HostCapabilityEntry => {
    const epicDatCandidates =
      deps.platform === 'win32'
        ? [
            pathWin32.join(
              env['ProgramData']?.trim() || 'C:\\ProgramData',
              'Epic',
              'UnrealEngineLauncher',
              'LauncherInstalled.dat',
            ),
          ]
        : deps.platform === 'darwin'
          ? ['/Users/Shared/Epic Games/Launcher/Portal/Data/LauncherInstalled.dat']
          : [];
    for (const dat of epicDatCandidates) {
      if (safeExists(deps, dat)) {
        return {
          id: 'unreal',
          label: 'Unreal Engine 5',
          category: 'creative',
          status: 'available',
          available: true,
          path: dat,
          detail: 'Epic Launcher UE installation detected',
        };
      }
    }
    return probeSimpleBinary(deps, {
      id: 'unreal',
      label: 'Unreal Engine 5',
      category: 'creative',
      envKeys: ['UNREAL_EDITOR_BIN'],
      binaries: ['UnrealEditor', 'UnrealEditor-Cmd'],
      candidatePaths: [],
      versionArgs: ['-version'],
    });
  };

  const detectComfyUi = (): HostCapabilityEntry => {
    const configuredUrl = env['COMFYUI_URL']?.trim();
    if (configuredUrl) {
      return {
        id: 'comfyui',
        label: 'ComfyUI Local',
        category: 'creative',
        status: 'available',
        available: true,
        detail: configuredUrl,
      };
    }
    return probeSimpleBinary(deps, {
      id: 'comfyui',
      label: 'ComfyUI Local',
      category: 'creative',
      binaries: ['comfy', 'comfyui'],
      candidatePaths: [
        ...(deps.platform === 'darwin'
          ? ['/Applications/ComfyUI.app/Contents/MacOS/ComfyUI']
          : []),
        ...(localAppData
          ? [pathWin32.join(localAppData, 'Programs', 'ComfyUI', 'ComfyUI.exe')]
          : []),
      ],
      versionArgs: ['--version'],
    });
  };

  return [
    detectUnity(),
    detectUnreal(),
    probeSimpleBinary(deps, {
      id: 'blockbench',
      label: 'Blockbench',
      category: 'creative',
      binaries: ['blockbench'],
      candidatePaths: [
        ...macHomebrewPrefixes(deps, ['blockbench']),
        ...(deps.platform === 'darwin'
          ? ['/Applications/Blockbench.app/Contents/MacOS/Blockbench']
          : []),
        ...(localAppData
          ? [pathWin32.join(localAppData, 'Programs', 'Blockbench', 'Blockbench.exe')]
          : []),
      ],
      versionArgs: ['--version'],
    }),
    probeSimpleBinary(deps, {
      id: 'aseprite',
      label: 'Aseprite / LibreSprite',
      category: 'creative',
      envKeys: ['ASEPRITE_BIN'],
      binaries: ['aseprite', 'libresprite'],
      candidatePaths: [
        ...macHomebrewPrefixes(deps, ['aseprite', 'libresprite']),
        ...(deps.platform === 'darwin'
          ? [
              '/Applications/Aseprite.app/Contents/MacOS/aseprite',
              '/Applications/LibreSprite.app/Contents/MacOS/libresprite',
            ]
          : []),
        ...winDirs.flatMap((d) => [
          pathWin32.join(d, 'Aseprite', 'Aseprite.exe'),
          pathWin32.join(d, 'LibreSprite', 'libresprite.exe'),
          pathWin32.join(d, 'Steam', 'steamapps', 'common', 'Aseprite', 'Aseprite.exe'),
        ]),
      ],
      versionArgs: ['--version'],
    }),
    probeSimpleBinary(deps, {
      id: 'krita',
      label: 'Krita',
      category: 'creative',
      binaries: ['krita'],
      candidatePaths: [
        ...macHomebrewPrefixes(deps, ['krita']),
        ...(deps.platform === 'darwin'
          ? ['/Applications/krita.app/Contents/MacOS/krita']
          : []),
        ...winDirs.flatMap((d) => [
          pathWin32.join(d, 'Krita (x64)', 'bin', 'krita.exe'),
          pathWin32.join(d, 'Krita', 'bin', 'krita.exe'),
        ]),
      ],
      versionArgs: ['--version'],
    }),
    probeSimpleBinary(deps, {
      id: 'tiled',
      label: 'Tiled Map Editor',
      category: 'creative',
      binaries: ['tiled'],
      candidatePaths: [
        ...macHomebrewPrefixes(deps, ['tiled']),
        ...(deps.platform === 'darwin'
          ? ['/Applications/Tiled.app/Contents/MacOS/Tiled']
          : []),
        ...winDirs.map((d) => pathWin32.join(d, 'Tiled', 'tiled.exe')),
      ],
      versionArgs: ['--version'],
    }),
    probeSimpleBinary(deps, {
      id: 'openscad',
      label: 'OpenSCAD',
      category: 'creative',
      binaries: ['openscad'],
      candidatePaths: [
        ...macHomebrewPrefixes(deps, ['openscad']),
        ...(deps.platform === 'darwin'
          ? ['/Applications/OpenSCAD.app/Contents/MacOS/OpenSCAD']
          : []),
        ...winDirs.map((d) => pathWin32.join(d, 'OpenSCAD', 'openscad.exe')),
      ],
      versionArgs: ['--version'],
    }),
    probeSimpleBinary(deps, {
      id: 'fluidsynth',
      label: 'FluidSynth',
      category: 'media',
      binaries: ['fluidsynth'],
      candidatePaths: [...macHomebrewPrefixes(deps, ['fluidsynth'])],
      versionArgs: ['--version'],
    }),
    probeSimpleBinary(deps, {
      id: 'rhubarb',
      label: 'Rhubarb Lip-Sync',
      category: 'media',
      binaries: ['rhubarb'],
      candidatePaths: [...macHomebrewPrefixes(deps, ['rhubarb'])],
      versionArgs: ['--version'],
    }),
    detectComfyUi(),
    ...detectWave9OmniverseHostCapabilities(deps, winDirs, home, localAppData),
  ];
}

function findMatchingSubdirExecutable(
  deps: CapabilityProbeDeps,
  parentDir: string,
  dirPrefixPattern: RegExp,
  relativeExeSegments: readonly string[],
): string[] {
  if (!parentDir || !safeExists(deps, parentDir)) return [];
  const matches = safeReaddir(deps, parentDir)
    .filter((entry) => dirPrefixPattern.test(entry))
    .sort()
    .reverse();
  const joiner = deps.platform === 'win32' ? pathWin32.join : join;
  return matches.map((sub) => joiner(parentDir, sub, ...relativeExeSegments));
}

function detectWave9OmniverseHostCapabilities(
  deps: CapabilityProbeDeps,
  winDirs: readonly string[],
  home: string,
  localAppData: string,
): HostCapabilityEntry[] {
  const winAdobeDirs = winDirs.map((d) => pathWin32.join(d, 'Adobe'));
  const macApplications = deps.platform === 'darwin' ? '/Applications' : '';

  const detectRobloxStudio = (): HostCapabilityEntry => {
    if (deps.platform === 'win32' && localAppData) {
      const versionsDir = pathWin32.join(localAppData, 'Roblox', 'Versions');
      const studioExes = findMatchingSubdirExecutable(
        deps,
        versionsDir,
        /^version-/i,
        ['RobloxStudioBeta.exe'],
      );
      for (const exe of studioExes) {
        if (safeExists(deps, exe)) {
          return {
            id: 'roblox',
            label: 'Roblox Studio',
            category: 'creative',
            status: 'available',
            available: true,
            path: exe,
            detail: 'Roblox Studio local installation detected',
          };
        }
      }
    }
    if (deps.platform === 'darwin') {
      const macRoblox = '/Applications/RobloxStudio.app/Contents/MacOS/RobloxStudio';
      if (safeExists(deps, macRoblox)) {
        return {
          id: 'roblox',
          label: 'Roblox Studio',
          category: 'creative',
          status: 'available',
          available: true,
          path: macRoblox,
          detail: 'macOS RobloxStudio.app bundle',
        };
      }
    }
    return probeSimpleBinary(deps, {
      id: 'roblox',
      label: 'Roblox Studio',
      category: 'creative',
      envKeys: ['ROBLOX_STUDIO_BIN'],
      binaries: ['RobloxStudioBeta', 'RobloxStudio', 'vinegar'],
      candidatePaths: [],
      versionArgs: ['--version'],
    });
  };

  return [
    probeSimpleBinary(deps, {
      id: 'photoshop',
      label: 'Adobe Photoshop',
      category: 'creative',
      envKeys: ['PHOTOSHOP_BIN'],
      binaries: ['photoshop', 'Photoshop'],
      candidatePaths: [
        ...winAdobeDirs.flatMap((adobeDir) =>
          findMatchingSubdirExecutable(deps, adobeDir, /^Adobe Photoshop/i, ['Photoshop.exe']),
        ),
        ...(macApplications
          ? findMatchingSubdirExecutable(deps, macApplications, /^Adobe Photoshop/i, [
              'Adobe Photoshop.app',
              'Contents',
              'MacOS',
              'Adobe Photoshop',
            ])
          : []),
        ...(deps.platform === 'darwin'
          ? [
              '/Applications/Adobe Photoshop 2026/Adobe Photoshop 2026.app/Contents/MacOS/Adobe Photoshop 2026',
              '/Applications/Adobe Photoshop 2025/Adobe Photoshop 2025.app/Contents/MacOS/Adobe Photoshop 2025',
            ]
          : []),
      ],
      versionArgs: ['--version'],
    }),
    probeSimpleBinary(deps, {
      id: 'illustrator',
      label: 'Adobe Illustrator',
      category: 'creative',
      envKeys: ['ILLUSTRATOR_BIN'],
      binaries: ['illustrator', 'Illustrator'],
      candidatePaths: [
        ...winAdobeDirs.flatMap((adobeDir) =>
          findMatchingSubdirExecutable(deps, adobeDir, /^Adobe Illustrator/i, [
            'Support Files',
            'Contents',
            'Windows',
            'Illustrator.exe',
          ]),
        ),
        ...(deps.platform === 'darwin'
          ? [
              '/Applications/Adobe Illustrator 2026/Adobe Illustrator.app/Contents/MacOS/Adobe Illustrator',
              '/Applications/Adobe Illustrator 2025/Adobe Illustrator.app/Contents/MacOS/Adobe Illustrator',
            ]
          : []),
      ],
      versionArgs: ['--version'],
    }),
    probeSimpleBinary(deps, {
      id: 'aftereffects',
      label: 'Adobe After Effects',
      category: 'media',
      envKeys: ['AFTEREFFECTS_BIN'],
      binaries: ['AfterFX', 'aerender'],
      candidatePaths: [
        ...winAdobeDirs.flatMap((adobeDir) =>
          findMatchingSubdirExecutable(deps, adobeDir, /^Adobe After Effects/i, [
            'Support Files',
            'AfterFX.exe',
          ]),
        ),
        ...(deps.platform === 'darwin'
          ? [
              '/Applications/Adobe After Effects 2026/Adobe After Effects 2026.app/Contents/MacOS/After Effects',
              '/Applications/Adobe After Effects 2025/Adobe After Effects 2025.app/Contents/MacOS/After Effects',
            ]
          : []),
      ],
      versionArgs: ['-version'],
    }),
    probeSimpleBinary(deps, {
      id: 'premiere',
      label: 'Adobe Premiere Pro',
      category: 'media',
      envKeys: ['PREMIERE_BIN'],
      binaries: ['Adobe Premiere Pro'],
      candidatePaths: [
        ...winAdobeDirs.flatMap((adobeDir) =>
          findMatchingSubdirExecutable(deps, adobeDir, /^Adobe Premiere Pro/i, [
            'Adobe Premiere Pro.exe',
          ]),
        ),
        ...(deps.platform === 'darwin'
          ? [
              '/Applications/Adobe Premiere Pro 2026/Adobe Premiere Pro 2026.app/Contents/MacOS/Adobe Premiere Pro 2026',
              '/Applications/Adobe Premiere Pro 2025/Adobe Premiere Pro 2025.app/Contents/MacOS/Adobe Premiere Pro 2025',
            ]
          : []),
      ],
      versionArgs: ['--version'],
    }),
    probeSimpleBinary(deps, {
      id: 'substance_painter',
      label: 'Adobe Substance 3D Painter',
      category: 'creative',
      envKeys: ['SUBSTANCE_PAINTER_BIN'],
      binaries: ['Adobe Substance 3D Painter', 'substance_painter'],
      candidatePaths: [
        ...winAdobeDirs.map((adobeDir) =>
          pathWin32.join(adobeDir, 'Adobe Substance 3D Painter', 'Adobe Substance 3D Painter.exe'),
        ),
        ...winDirs.map((d) =>
          pathWin32.join(
            d,
            'Steam',
            'steamapps',
            'common',
            'Substance 3D Painter 2025',
            'Adobe Substance 3D Painter.exe',
          ),
        ),
        ...(deps.platform === 'darwin'
          ? [
              '/Applications/Adobe Substance 3D Painter.app/Contents/MacOS/Adobe Substance 3D Painter',
            ]
          : []),
      ],
      versionArgs: ['--version'],
    }),
    probeSimpleBinary(deps, {
      id: 'substance_designer',
      label: 'Adobe Substance 3D Designer',
      category: 'creative',
      envKeys: ['SUBSTANCE_DESIGNER_BIN'],
      binaries: ['Adobe Substance 3D Designer', 'sbsrender', 'sbscooker'],
      candidatePaths: [
        ...winAdobeDirs.map((adobeDir) =>
          pathWin32.join(
            adobeDir,
            'Adobe Substance 3D Designer',
            'Adobe Substance 3D Designer.exe',
          ),
        ),
        ...(deps.platform === 'darwin'
          ? [
              '/Applications/Adobe Substance 3D Designer.app/Contents/MacOS/Adobe Substance 3D Designer',
            ]
          : []),
      ],
      versionArgs: ['--version'],
    }),
    probeSimpleBinary(deps, {
      id: 'houdini',
      label: 'SideFX Houdini',
      category: 'creative',
      envKeys: ['HOUDINI_BIN', 'HYTHON_BIN'],
      binaries: ['houdini', 'hython', 'houdinifx'],
      candidatePaths: [
        ...winDirs.flatMap((d) =>
          findMatchingSubdirExecutable(
            deps,
            pathWin32.join(d, 'Side Effects Software'),
            /^Houdini/i,
            ['bin', 'hython.exe'],
          ),
        ),
        ...(deps.platform === 'darwin'
          ? findMatchingSubdirExecutable(deps, '/Applications/Houdini', /^Houdini/i, [
              'Frameworks',
              'Houdini.framework',
              'Versions',
              'Current',
              'Resources',
              'bin',
              'hython',
            ])
          : []),
        ...(deps.platform === 'linux' ? ['/opt/hfs20.5/bin/hython', '/opt/hfs21.0/bin/hython'] : []),
      ],
      versionArgs: ['--version'],
    }),
    probeSimpleBinary(deps, {
      id: 'maya',
      label: 'Autodesk Maya',
      category: 'creative',
      envKeys: ['MAYA_BIN'],
      binaries: ['maya', 'mayapy'],
      candidatePaths: [
        ...winDirs.flatMap((d) =>
          findMatchingSubdirExecutable(deps, pathWin32.join(d, 'Autodesk'), /^Maya/i, [
            'bin',
            'maya.exe',
          ]),
        ),
        ...(deps.platform === 'darwin'
          ? [
              '/Applications/Autodesk/maya2026/Maya.app/Contents/bin/maya',
              '/Applications/Autodesk/maya2025/Maya.app/Contents/bin/maya',
            ]
          : []),
        ...(deps.platform === 'linux'
          ? ['/usr/autodesk/maya2026/bin/maya', '/usr/autodesk/maya2025/bin/maya']
          : []),
      ],
      versionArgs: ['-v'],
    }),
    probeSimpleBinary(deps, {
      id: 'cinema4d',
      label: 'Maxon Cinema 4D',
      category: 'creative',
      envKeys: ['CINEMA4D_BIN'],
      binaries: ['Cinema 4D', 'Commandline', 'c4dpy'],
      candidatePaths: [
        ...winDirs.flatMap((d) =>
          findMatchingSubdirExecutable(deps, pathWin32.join(d, 'Maxon Cinema 4D'), /.*/, [
            'Cinema 4D.exe',
          ]),
        ),
        ...winDirs.flatMap((d) =>
          findMatchingSubdirExecutable(deps, d, /^Maxon Cinema 4D/i, ['Cinema 4D.exe']),
        ),
        ...(deps.platform === 'darwin'
          ? [
              '/Applications/Maxon Cinema 4D 2026/Cinema 4D.app/Contents/MacOS/Cinema 4D',
              '/Applications/Maxon Cinema 4D 2025/Cinema 4D.app/Contents/MacOS/Cinema 4D',
            ]
          : []),
      ],
      versionArgs: ['--version'],
    }),
    probeSimpleBinary(deps, {
      id: 'davinci_resolve',
      label: 'DaVinci Resolve',
      category: 'media',
      envKeys: ['DAVINCI_RESOLVE_BIN'],
      binaries: ['Resolve', 'davinci-resolve'],
      candidatePaths: [
        ...winDirs.map((d) =>
          pathWin32.join(d, 'Blackmagic Design', 'DaVinci Resolve', 'Resolve.exe'),
        ),
        ...(deps.platform === 'darwin'
          ? ['/Applications/DaVinci Resolve/DaVinci Resolve.app/Contents/MacOS/Resolve']
          : []),
        ...(deps.platform === 'linux' ? ['/opt/resolve/bin/resolve'] : []),
      ],
      versionArgs: ['--version'],
    }),
    probeSimpleBinary(deps, {
      id: 'reaper',
      label: 'REAPER DAW',
      category: 'media',
      envKeys: ['REAPER_BIN'],
      binaries: ['reaper'],
      candidatePaths: [
        ...macHomebrewPrefixes(deps, ['reaper']),
        ...winDirs.flatMap((d) => [
          pathWin32.join(d, 'REAPER (x64)', 'reaper.exe'),
          pathWin32.join(d, 'REAPER', 'reaper.exe'),
        ]),
        ...(deps.platform === 'darwin' ? ['/Applications/REAPER.app/Contents/MacOS/REAPER'] : []),
      ],
      versionArgs: ['-version'],
    }),
    probeSimpleBinary(deps, {
      id: 'audacity',
      label: 'Audacity',
      category: 'media',
      envKeys: ['AUDACITY_BIN'],
      binaries: ['audacity'],
      candidatePaths: [
        ...macHomebrewPrefixes(deps, ['audacity']),
        ...winDirs.map((d) => pathWin32.join(d, 'Audacity', 'Audacity.exe')),
        ...(deps.platform === 'darwin'
          ? ['/Applications/Audacity.app/Contents/MacOS/Audacity']
          : []),
      ],
      versionArgs: ['--version'],
    }),
    probeSimpleBinary(deps, {
      id: 'obs',
      label: 'OBS Studio',
      category: 'media',
      envKeys: ['OBS_BIN'],
      binaries: ['obs', 'obs64'],
      candidatePaths: [
        ...macHomebrewPrefixes(deps, ['obs']),
        ...winDirs.map((d) => pathWin32.join(d, 'obs-studio', 'bin', '64bit', 'obs64.exe')),
        ...(deps.platform === 'darwin' ? ['/Applications/OBS.app/Contents/MacOS/OBS'] : []),
      ],
      versionArgs: ['--version'],
    }),
    probeSimpleBinary(deps, {
      id: 'freecad',
      label: 'FreeCAD',
      category: 'creative',
      envKeys: ['FREECAD_BIN'],
      binaries: ['freecad', 'freecadcmd', 'FreeCAD', 'FreeCADCmd'],
      candidatePaths: [
        ...macHomebrewPrefixes(deps, ['freecad', 'freecadcmd']),
        ...winDirs.flatMap((d) =>
          findMatchingSubdirExecutable(deps, d, /^FreeCAD/i, ['bin', 'FreeCADCmd.exe']),
        ),
        ...(deps.platform === 'darwin' ? ['/Applications/FreeCAD.app/Contents/MacOS/FreeCAD'] : []),
      ],
      versionArgs: ['--version'],
    }),
    probeSimpleBinary(deps, {
      id: 'kicad',
      label: 'KiCad',
      category: 'creative',
      envKeys: ['KICAD_CLI_BIN'],
      binaries: ['kicad-cli', 'kicad'],
      candidatePaths: [
        ...macHomebrewPrefixes(deps, ['kicad-cli', 'kicad']),
        ...winDirs.flatMap((d) =>
          findMatchingSubdirExecutable(deps, pathWin32.join(d, 'KiCad'), /.*/, [
            'bin',
            'kicad-cli.exe',
          ]),
        ),
        ...(deps.platform === 'darwin'
          ? ['/Applications/KiCad/KiCad.app/Contents/MacOS/kicad-cli']
          : []),
      ],
      versionArgs: ['--version'],
    }),
    detectRobloxStudio(),
    probeSimpleBinary(deps, {
      id: 'ollama',
      label: 'Ollama Local AI',
      category: 'compute',
      envKeys: ['OLLAMA_BIN'],
      binaries: ['ollama'],
      candidatePaths: [
        ...macHomebrewPrefixes(deps, ['ollama']),
        ...(localAppData
          ? [pathWin32.join(localAppData, 'Programs', 'Ollama', 'ollama.exe')]
          : []),
        ...(deps.platform === 'darwin' ? ['/Applications/Ollama.app/Contents/Resources/ollama'] : []),
      ],
      versionArgs: ['--version'],
    }),
  ];
}
