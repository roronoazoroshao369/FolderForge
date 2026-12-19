import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface WindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DesktopWindowInfo {
  id: string;
  title: string;
  pid?: number;
  bounds?: WindowBounds;
}

export type MouseButton = 'left' | 'middle' | 'right';

type ActionDiscriminant<T extends string> =
  | { type: T; kind?: never }
  | { kind: T; type?: never }
  | { type: T; kind: T };

export type DesktopInputAction =
  | (ActionDiscriminant<'mouse_move'> & { x: number; y: number })
  | (ActionDiscriminant<'mouse_click'> & {
      x: number;
      y: number;
      button?: MouseButton;
      double?: boolean;
    })
  | (ActionDiscriminant<'mouse_drag'> & {
      fromX: number;
      fromY: number;
      toX: number;
      toY: number;
      button?: MouseButton;
    })
  | (ActionDiscriminant<'mouse_scroll'> & { dx: number; dy: number })
  | (ActionDiscriminant<'key_type'> & { text: string })
  | (ActionDiscriminant<'key_press'> & { combo: string });

export type ClipboardAction =
  | { op: 'read' }
  | { op: 'write'; text: string };

export type ClipboardResult =
  | { op: 'read'; text: string; redacted: boolean }
  | { op: 'write'; bytes: number };

export interface AccessibilityNode {
  role: string;
  name: string;
  id?: string;
  bounds?: WindowBounds;
  children: AccessibilityNode[];
}

export interface AccessibilityTreeResult {
  root: AccessibilityNode;
  backend: string;
}

export interface ExecFileBufferOptions {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxBufferBytes?: number;
  input?: Buffer | string;
  signal?: AbortSignal;
}

export interface ExecFileBufferResult {
  stdout: Buffer;
  stderr: Buffer;
}

export type ExecFileBufferFn = (
  file: string,
  args: readonly string[],
  options?: ExecFileBufferOptions,
) => Promise<ExecFileBufferResult>;

export interface DesktopControllerDeps {
  execFileBuffer?: ExecFileBufferFn;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  tmpDir?: string;
  defaultTimeoutMs?: number;
}

export const SAFE_KEY_CHORD_PATTERN = /^[A-Za-z0-9_+:-]{1,64}$/;
const SAFE_WINDOW_ID_PATTERN = /^[A-Za-z0-9_.:-]+$/;
const SAFE_DISPLAY_PATTERN = /^(?::\d+(?:\.\d+)?|native:\d+|[A-Za-z0-9_.:/-]{1,128})$/;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const MAX_KEY_TYPE_LENGTH = 2_000;
const MAX_CLIPBOARD_WRITE_LENGTH = 1_000_000;

function defaultExecFileBuffer(
  file: string,
  args: readonly string[],
  options: ExecFileBufferOptions = {},
): Promise<ExecFileBufferResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = execFile(
      file,
      [...args],
      {
        encoding: 'buffer',
        shell: false,
        windowsHide: true,
        timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        maxBuffer: options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES,
        ...(options.env !== undefined ? { env: options.env } : {}),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      },
      (error, stdout, stderr) => {
        const outBuf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? '');
        const errBuf = Buffer.isBuffer(stderr) ? stderr : Buffer.from(stderr ?? '');
        if (error) {
          const detail = errBuf.toString('utf8').trim();
          rejectPromise(
            new Error(
              detail
                ? `${file} failed: ${detail}`
                : `${file} failed: ${error.message}`,
            ),
          );
          return;
        }
        resolvePromise({ stdout: outBuf, stderr: errBuf });
      },
    );

    if (options.input !== undefined && child.stdin) {
      child.stdin.on('error', () => {
        /* child exit error is reported by execFile callback */
      });
      child.stdin.end(options.input);
    }
  });
}

function validateWindowId(windowId: string): string {
  const trimmed = windowId.trim();
  if (
    !trimmed ||
    trimmed.length > 128 ||
    trimmed.includes('\0') ||
    !SAFE_WINDOW_ID_PATTERN.test(trimmed)
  ) {
    throw new Error('Invalid windowId: expected 1..128 safe identifier characters.');
  }
  return trimmed;
}

function assertWindowAllowed(windowId: string, allowedWindowIds: readonly string[] | undefined): void {
  if (allowedWindowIds !== undefined && !allowedWindowIds.includes(windowId)) {
    throw new Error(
      `Access denied: window "${windowId}" is not permitted by allowedWindowIds.`,
    );
  }
}

function validateCoordinate(value: number, name: string, min = -32768, max = 32768): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function validateRegion(region: WindowBounds): WindowBounds {
  const x = validateCoordinate(region.x, 'region.x', 0, 32768);
  const y = validateCoordinate(region.y, 'region.y', 0, 32768);
  const width = validateCoordinate(region.width, 'region.width', 1, 16384);
  const height = validateCoordinate(region.height, 'region.height', 1, 16384);
  return { x, y, width, height };
}

function hasPngSignature(buf: Buffer): boolean {
  return buf.byteLength >= PNG_SIGNATURE.byteLength && buf.subarray(0, 8).equals(PNG_SIGNATURE);
}

function parseWmctrlOutput(text: string): DesktopWindowInfo[] {
  const windows: DesktopWindowInfo[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    // wmctrl -lpG format: <id> <desktop> <pid> <x> <y> <w> <h> <host> <title...>
    const match =
      /^(\S+)\s+(-?\d+)\s+(\d+)\s+(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)\s+(\S+)(?:\s+(.*))?$/.exec(
        line,
      );
    if (!match) continue;
    const id = match[1];
    const pidRaw = match[3];
    const xRaw = match[4];
    const yRaw = match[5];
    const wRaw = match[6];
    const hRaw = match[7];
    const title = (match[9] ?? '').trim();
    if (!id || !pidRaw || !xRaw || !yRaw || !wRaw || !hRaw) continue;
    const pid = Number.parseInt(pidRaw, 10);
    const bounds: WindowBounds = {
      x: Number.parseInt(xRaw, 10),
      y: Number.parseInt(yRaw, 10),
      width: Number.parseInt(wRaw, 10),
      height: Number.parseInt(hRaw, 10),
    };
    windows.push({
      id,
      title,
      ...(Number.isSafeInteger(pid) && pid > 0 ? { pid } : {}),
      bounds,
    });
  }
  return windows;
}

function pruneAccessibilityDepth(node: AccessibilityNode, maxDepth: number, depth = 0): AccessibilityNode {
  if (depth >= maxDepth) {
    return {
      role: node.role,
      name: node.name,
      ...(node.id !== undefined ? { id: node.id } : {}),
      ...(node.bounds !== undefined ? { bounds: node.bounds } : {}),
      children: [],
    };
  }
  return {
    role: node.role,
    name: node.name,
    ...(node.id !== undefined ? { id: node.id } : {}),
    ...(node.bounds !== undefined ? { bounds: node.bounds } : {}),
    children: node.children.slice(0, 100).map((child) => pruneAccessibilityDepth(child, maxDepth, depth + 1)),
  };
}

function normalizeParsedA11yNode(raw: unknown): AccessibilityNode | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const role = typeof obj.role === 'string' && obj.role.trim() ? obj.role.trim() : 'element';
  const name = typeof obj.name === 'string' ? obj.name : '';
  const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : undefined;
  const childrenRaw = Array.isArray(obj.children) ? obj.children : [];
  const children: AccessibilityNode[] = [];
  for (const child of childrenRaw.slice(0, 100)) {
    const parsed = normalizeParsedA11yNode(child);
    if (parsed) children.push(parsed);
  }
  return {
    role,
    name,
    ...(id !== undefined ? { id } : {}),
    children,
  };
}

const MACOS_LIST_WINDOWS_JXA = `
const se = Application('System Events');
const out = [];
for (const proc of se.applicationProcesses.whose({ visible: true })()) {
  const pid = proc.unixId();
  const appName = proc.name();
  let idx = 0;
  for (const win of proc.windows()) {
    idx += 1;
    let title = '';
    try { title = String(win.name() || appName); } catch (_) { title = String(appName); }
    let pos = [0, 0];
    let sz = [0, 0];
    try { pos = win.position(); sz = win.size(); } catch (_) {}
    out.push({
      id: String(pid) + ':' + String(idx),
      title,
      pid: Number(pid),
      bounds: { x: Number(pos[0]) || 0, y: Number(pos[1]) || 0, width: Number(sz[0]) || 0, height: Number(sz[1]) || 0 }
    });
  }
}
JSON.stringify(out);
`.trim();

const MACOS_FOCUS_WINDOW_JXA = `
function run(argv) {
  const target = String(argv[0] || '');
  const parts = target.split(':');
  const pid = Number(parts[0]);
  const se = Application('System Events');
  const procs = Number.isInteger(pid) && pid > 0
    ? se.applicationProcesses.whose({ unixId: pid })()
    : se.applicationProcesses.whose({ name: target })();
  if (!procs.length) throw new Error('Window process not found: ' + target);
  procs[0].frontmost = true;
  return 'ok';
}
`.trim();

const MACOS_INPUT_JXA = `
function run(argv) {
  const payload = JSON.parse(String(argv[0] || '{}'));
  const se = Application('System Events');
  if (payload.kind === 'key_type') {
    se.keystroke(String(payload.text || ''));
  } else if (payload.kind === 'key_press') {
    se.keystroke(String(payload.combo || ''));
  } else if (payload.kind === 'mouse_click') {
    se.click({ at: [Number(payload.x) || 0, Number(payload.y) || 0] });
  }
  return 'ok';
}
`.trim();

const MACOS_A11Y_JXA = `
function run(argv) {
  const maxDepth = Math.max(1, Math.min(12, Number(argv[0]) || 4));
  const se = Application('System Events');
  const children = [];
  for (const proc of se.applicationProcesses.whose({ visible: true })()) {
    const winNodes = [];
    if (maxDepth >= 2) {
      for (const win of proc.windows()) {
        let wName = '';
        try { wName = String(win.name() || ''); } catch (_) {}
        winNodes.push({ role: 'window', name: wName, children: [] });
      }
    }
    children.push({ role: 'application', name: String(proc.name() || ''), children: winNodes });
  }
  return JSON.stringify({ role: 'desktop', name: 'macOS', children });
}
`.trim();

const WIN32_LIST_WINDOWS_PS =
  "Get-Process | Where-Object { $_.MainWindowTitle -ne '' } | Select-Object Id, MainWindowHandle, MainWindowTitle | ConvertTo-Json -Compress";

const WIN32_FOCUS_WINDOW_PS = `
$target = $env:FF_TARGET_WINDOW_ID
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class FfWin32Focus {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
}
"@
$proc = Get-Process | Where-Object { ([string]$_.MainWindowHandle -eq $target) -or ([string]$_.Id -eq $target) } | Select-Object -First 1
if (-not $proc) { throw "Window not found: $target" }
[void][FfWin32Focus]::SetForegroundWindow($proc.MainWindowHandle)
`.trim();

const WIN32_SCREENSHOT_PS = `
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
$bounds = if ($env:FF_REGION) {
  $p = $env:FF_REGION -split ','
  New-Object System.Drawing.Rectangle([int]$p[0], [int]$p[1], [int]$p[2], [int]$p[3])
} else {
  [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
}
$bmp = New-Object System.Drawing.Bitmap($bounds.Width, $bounds.Height)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
$g.Dispose()
$bmp.Save($env:FF_SCREENSHOT_PATH, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
`.trim();

const WIN32_INPUT_PS = `
$payload = $env:FF_INPUT_JSON | ConvertFrom-Json
Add-Type -AssemblyName System.Windows.Forms
if ($payload.kind -eq 'mouse_move' -or $payload.kind -eq 'mouse_click') {
  [System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point([int]$payload.x, [int]$payload.y)
} elseif ($payload.kind -eq 'key_type') {
  [System.Windows.Forms.SendKeys]::SendWait([string]$payload.text)
} elseif ($payload.kind -eq 'key_press') {
  [System.Windows.Forms.SendKeys]::SendWait([string]$payload.combo)
}
`.trim();

const WIN32_A11Y_PS = `
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$root = [System.Windows.Automation.AutomationElement]::RootElement
$cond = [System.Windows.Automation.Condition]::TrueCondition
$wins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $cond)
$children = @()
foreach ($w in $wins) {
  $children += @{ role = 'window'; name = [string]$w.Current.Name; id = [string]$w.Current.NativeWindowHandle; children = @() }
}
@{ role = 'desktop'; name = 'win32'; children = $children } | ConvertTo-Json -Depth 6 -Compress
`.trim();

export class DesktopController {
  private readonly execFileBuffer: ExecFileBufferFn;
  private readonly platform: NodeJS.Platform;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly tmpDir: string;
  private readonly defaultTimeoutMs: number;

  constructor(deps: DesktopControllerDeps = {}) {
    this.execFileBuffer = deps.execFileBuffer ?? defaultExecFileBuffer;
    this.platform = deps.platform ?? process.platform;
    this.baseEnv = deps.env ?? process.env;
    this.tmpDir = deps.tmpDir ?? tmpdir();
    this.defaultTimeoutMs = deps.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private resolveExecEnv(
    display?: string,
    extraEnv?: Readonly<Record<string, string>>,
  ): { env: NodeJS.ProcessEnv; effectiveDisplay: string } {
    const candidateDisplay = display?.trim() || extraEnv?.DISPLAY?.trim() || this.baseEnv.DISPLAY?.trim() || '';
    if (candidateDisplay && !SAFE_DISPLAY_PATTERN.test(candidateDisplay)) {
      throw new Error(`Invalid display identifier: "${candidateDisplay}".`);
    }
    if (this.platform === 'linux' && !candidateDisplay) {
      throw new Error(
        'No X11 DISPLAY available on headless Linux; allocate a VirtualDisplayPool lease first.',
      );
    }
    const effectiveDisplay = candidateDisplay || 'native:0';
    const env: NodeJS.ProcessEnv = {
      ...this.baseEnv,
      ...(extraEnv ?? {}),
      ...(candidateDisplay ? { DISPLAY: candidateDisplay } : {}),
    };
    return { env, effectiveDisplay };
  }

  async listWindows(opts?: {
    display?: string;
    env?: Record<string, string>;
    signal?: AbortSignal;
  }): Promise<{ windows: DesktopWindowInfo[] }> {
    const { env } = this.resolveExecEnv(opts?.display, opts?.env);
    const execOpts: ExecFileBufferOptions = {
      env,
      timeoutMs: this.defaultTimeoutMs,
      ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
    };

    if (this.platform === 'linux') {
      try {
        const res = await this.execFileBuffer('wmctrl', ['-lpG'], execOpts);
        return { windows: parseWmctrlOutput(res.stdout.toString('utf8')) };
      } catch {
        const searchRes = await this.execFileBuffer(
          'xdotool',
          ['search', '--onlyvisible', '--name', '.+'],
          execOpts,
        );
        const ids = searchRes.stdout
          .toString('utf8')
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter((s) => SAFE_WINDOW_ID_PATTERN.test(s))
          .slice(0, 50);
        const windows: DesktopWindowInfo[] = [];
        for (const id of ids) {
          let title = id;
          try {
            const nameRes = await this.execFileBuffer('xdotool', ['getwindowname', id], execOpts);
            const resolvedName = nameRes.stdout.toString('utf8').trim();
            if (resolvedName) title = resolvedName;
          } catch {
            /* window may have closed concurrently */
          }
          windows.push({ id, title });
        }
        return { windows };
      }
    }

    if (this.platform === 'darwin') {
      const res = await this.execFileBuffer(
        'osascript',
        ['-l', 'JavaScript', '-e', MACOS_LIST_WINDOWS_JXA],
        execOpts,
      );
      const parsed = JSON.parse(res.stdout.toString('utf8').trim() || '[]') as unknown;
      if (!Array.isArray(parsed)) return { windows: [] };
      const windows: DesktopWindowInfo[] = parsed.flatMap((entry) => {
        if (!entry || typeof entry !== 'object') return [];
        const rec = entry as Record<string, unknown>;
        const id = String(rec.id ?? '').trim();
        if (!id) return [];
        const title = String(rec.title ?? '');
        const pid = typeof rec.pid === 'number' && Number.isSafeInteger(rec.pid) ? rec.pid : undefined;
        const b = rec.bounds as Record<string, unknown> | undefined;
        const bounds =
          b &&
          typeof b.x === 'number' &&
          typeof b.y === 'number' &&
          typeof b.width === 'number' &&
          typeof b.height === 'number'
            ? { x: b.x, y: b.y, width: b.width, height: b.height }
            : undefined;
        return [
          {
            id,
            title,
            ...(pid !== undefined ? { pid } : {}),
            ...(bounds !== undefined ? { bounds } : {}),
          },
        ];
      });
      return { windows };
    }

    if (this.platform === 'win32') {
      const res = await this.execFileBuffer(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', WIN32_LIST_WINDOWS_PS],
        execOpts,
      );
      const rawText = res.stdout.toString('utf8').trim();
      if (!rawText) return { windows: [] };
      const parsed = JSON.parse(rawText) as unknown;
      const items = Array.isArray(parsed) ? parsed : [parsed];
      const windows: DesktopWindowInfo[] = items.flatMap((entry) => {
        if (!entry || typeof entry !== 'object') return [];
        const rec = entry as Record<string, unknown>;
        const handle = rec.MainWindowHandle ?? rec.Id;
        const id = String(handle ?? '').trim();
        if (!id) return [];
        const title = String(rec.MainWindowTitle ?? '');
        const pid = typeof rec.Id === 'number' && Number.isSafeInteger(rec.Id) ? rec.Id : undefined;
        return [{ id, title, ...(pid !== undefined ? { pid } : {}) }];
      });
      return { windows };
    }

    throw new Error(`Unsupported platform for listWindows: ${this.platform}`);
  }

  async focusWindow(
    windowId: string,
    opts?: {
      display?: string;
      env?: Record<string, string>;
      allowedWindowIds?: string[];
      signal?: AbortSignal;
    },
  ): Promise<{ focused: true; windowId: string }> {
    const cleanId = validateWindowId(windowId);
    assertWindowAllowed(cleanId, opts?.allowedWindowIds);

    const { env } = this.resolveExecEnv(opts?.display, opts?.env);
    const execOpts: ExecFileBufferOptions = {
      env,
      timeoutMs: this.defaultTimeoutMs,
      ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
    };

    if (this.platform === 'linux') {
      try {
        await this.execFileBuffer('wmctrl', ['-i', '-a', cleanId], execOpts);
      } catch {
        await this.execFileBuffer('xdotool', ['windowactivate', '--sync', cleanId], execOpts);
      }
      return { focused: true, windowId: cleanId };
    }

    if (this.platform === 'darwin') {
      await this.execFileBuffer(
        'osascript',
        ['-l', 'JavaScript', '-e', MACOS_FOCUS_WINDOW_JXA, '--', cleanId],
        execOpts,
      );
      return { focused: true, windowId: cleanId };
    }

    if (this.platform === 'win32') {
      await this.execFileBuffer(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', WIN32_FOCUS_WINDOW_PS],
        {
          ...execOpts,
          env: { ...env, FF_TARGET_WINDOW_ID: cleanId },
        },
      );
      return { focused: true, windowId: cleanId };
    }

    throw new Error(`Unsupported platform for focusWindow: ${this.platform}`);
  }

  async captureScreenshot(
    opts: {
      display?: string;
      env?: Record<string, string>;
      windowId?: string;
      region?: WindowBounds;
      allowedWindowIds?: string[];
      signal?: AbortSignal;
    } = {},
  ): Promise<{ png: Buffer; display: string; windowId?: string }> {
    const cleanWindowId = opts.windowId !== undefined ? validateWindowId(opts.windowId) : undefined;
    if (cleanWindowId !== undefined) {
      assertWindowAllowed(cleanWindowId, opts.allowedWindowIds);
    } else if (opts.allowedWindowIds !== undefined && opts.allowedWindowIds.length > 0) {
      throw new Error(
        'Access denied: full-display screenshot is blocked when allowedWindowIds constraints are active; specify a permitted windowId.',
      );
    }

    const region = opts.region !== undefined ? validateRegion(opts.region) : undefined;
    const { env, effectiveDisplay } = this.resolveExecEnv(opts.display, opts.env);
    const execOpts: ExecFileBufferOptions = {
      env,
      timeoutMs: this.defaultTimeoutMs,
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    };

    if (this.platform === 'linux') {
      const png = await this.captureLinuxPng(effectiveDisplay, cleanWindowId, region, execOpts);
      return {
        png,
        display: effectiveDisplay,
        ...(cleanWindowId !== undefined ? { windowId: cleanWindowId } : {}),
      };
    }

    if (this.platform === 'darwin') {
      const tmpFile = this.tempScreenshotPath();
      try {
        const args = [
          '-x',
          '-t',
          'png',
          ...(cleanWindowId !== undefined ? ['-l', cleanWindowId] : []),
          ...(region !== undefined
            ? ['-R', `${region.x},${region.y},${region.width},${region.height}`]
            : []),
          tmpFile,
        ];
        const res = await this.execFileBuffer('screencapture', args, execOpts);
        const png = existsSync(tmpFile) ? readFileSync(tmpFile) : res.stdout;
        if (!hasPngSignature(png)) {
          throw new Error('macOS screencapture did not produce a valid PNG payload.');
        }
        return {
          png,
          display: effectiveDisplay,
          ...(cleanWindowId !== undefined ? { windowId: cleanWindowId } : {}),
        };
      } finally {
        rmSync(tmpFile, { force: true });
      }
    }

    if (this.platform === 'win32') {
      const tmpFile = this.tempScreenshotPath();
      try {
        const res = await this.execFileBuffer(
          'powershell',
          ['-NoProfile', '-NonInteractive', '-Command', WIN32_SCREENSHOT_PS],
          {
            ...execOpts,
            env: {
              ...env,
              FF_SCREENSHOT_PATH: tmpFile,
              ...(region !== undefined
                ? { FF_REGION: `${region.x},${region.y},${region.width},${region.height}` }
                : {}),
            },
          },
        );
        const png = existsSync(tmpFile) ? readFileSync(tmpFile) : res.stdout;
        if (!hasPngSignature(png)) {
          throw new Error('Windows screenshot capture did not produce a valid PNG payload.');
        }
        return {
          png,
          display: effectiveDisplay,
          ...(cleanWindowId !== undefined ? { windowId: cleanWindowId } : {}),
        };
      } finally {
        rmSync(tmpFile, { force: true });
      }
    }

    throw new Error(`Unsupported platform for captureScreenshot: ${this.platform}`);
  }

  private async captureLinuxPng(
    display: string,
    windowId: string | undefined,
    region: WindowBounds | undefined,
    execOpts: ExecFileBufferOptions,
  ): Promise<Buffer> {
    const targetWindow = windowId ?? 'root';
    const importArgs = [
      '-window',
      targetWindow,
      ...(region !== undefined
        ? ['-crop', `${region.width}x${region.height}+${region.x}+${region.y}`]
        : []),
      'png:-',
    ];
    try {
      const res = await this.execFileBuffer('import', importArgs, execOpts);
      if (!hasPngSignature(res.stdout)) {
        throw new Error('ImageMagick import output is not a valid PNG.');
      }
      return res.stdout;
    } catch {
      /* fallback to scrot or ffmpeg */
    }

    if (windowId === undefined) {
      const tmpFile = this.tempScreenshotPath();
      try {
        const scrotArgs = [
          '-o',
          ...(region !== undefined
            ? ['-a', `${region.x},${region.y},${region.width},${region.height}`]
            : []),
          tmpFile,
        ];
        const scrotRes = await this.execFileBuffer('scrot', scrotArgs, execOpts);
        const candidate = existsSync(tmpFile) ? readFileSync(tmpFile) : scrotRes.stdout;
        if (hasPngSignature(candidate)) {
          return candidate;
        }
      } catch {
        /* fallback to ffmpeg x11grab */
      } finally {
        rmSync(tmpFile, { force: true });
      }
    }

    const grabX = region?.x ?? 0;
    const grabY = region?.y ?? 0;
    const sizeArgs =
      region !== undefined ? ['-video_size', `${region.width}x${region.height}`] : [];
    const ffmpegArgs = [
      '-loglevel',
      'error',
      '-f',
      'x11grab',
      ...sizeArgs,
      '-i',
      `${display}+${grabX},${grabY}`,
      '-vframes',
      '1',
      '-f',
      'image2pipe',
      '-vcodec',
      'png',
      '-',
    ];
    const ffmpegRes = await this.execFileBuffer('ffmpeg', ffmpegArgs, execOpts);
    if (!hasPngSignature(ffmpegRes.stdout)) {
      throw new Error('Linux screenshot capture failed across import, scrot, and ffmpeg.');
    }
    return ffmpegRes.stdout;
  }

  private tempScreenshotPath(): string {
    const dir = join(this.tmpDir, 'folderforge-screenshots');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return join(dir, `shot-${process.pid}-${randomUUID()}.png`);
  }

  async sendInput(
    action: DesktopInputAction,
    opts?: {
      display?: string;
      env?: Record<string, string>;
      signal?: AbortSignal;
    },
  ): Promise<{ delivered: true; action: string }> {
    const normalized = this.validateInputAction(action);
    const { env } = this.resolveExecEnv(opts?.display, opts?.env);
    const execOpts: ExecFileBufferOptions = {
      env,
      timeoutMs: this.defaultTimeoutMs,
      ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
    };

    if (this.platform === 'linux') {
      const xdotoolArgs = this.buildXdotoolArgs(normalized);
      await this.execFileBuffer('xdotool', xdotoolArgs, execOpts);
      return { delivered: true, action: normalized.kind };
    }

    if (this.platform === 'darwin') {
      await this.execFileBuffer(
        'osascript',
        ['-l', 'JavaScript', '-e', MACOS_INPUT_JXA, '--', JSON.stringify(normalized)],
        execOpts,
      );
      return { delivered: true, action: normalized.kind };
    }

    if (this.platform === 'win32') {
      await this.execFileBuffer(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', WIN32_INPUT_PS],
        {
          ...execOpts,
          env: { ...env, FF_INPUT_JSON: JSON.stringify(normalized) },
        },
      );
      return { delivered: true, action: normalized.kind };
    }

    throw new Error(`Unsupported platform for sendInput: ${this.platform}`);
  }

  private validateInputAction(action: DesktopInputAction):
    | { kind: 'mouse_move'; x: number; y: number }
    | { kind: 'mouse_click'; x: number; y: number; button: MouseButton; double: boolean }
    | { kind: 'mouse_drag'; fromX: number; fromY: number; toX: number; toY: number; button: MouseButton }
    | { kind: 'mouse_scroll'; dx: number; dy: number }
    | { kind: 'key_type'; text: string }
    | { kind: 'key_press'; combo: string } {
    const kind = action.type ?? action.kind;
    switch (kind) {
      case 'mouse_move': {
        const a = action as { x: number; y: number };
        return {
          kind: 'mouse_move',
          x: validateCoordinate(a.x, 'x', 0, 32768),
          y: validateCoordinate(a.y, 'y', 0, 32768),
        };
      }
      case 'mouse_click': {
        const a = action as { x: number; y: number; button?: MouseButton; double?: boolean };
        const button = a.button ?? 'left';
        if (button !== 'left' && button !== 'middle' && button !== 'right') {
          throw new Error(`Invalid mouse button: "${String(button)}".`);
        }
        return {
          kind: 'mouse_click',
          x: validateCoordinate(a.x, 'x', 0, 32768),
          y: validateCoordinate(a.y, 'y', 0, 32768),
          button,
          double: a.double === true,
        };
      }
      case 'mouse_drag': {
        const a = action as {
          fromX: number;
          fromY: number;
          toX: number;
          toY: number;
          button?: MouseButton;
        };
        const button = a.button ?? 'left';
        if (button !== 'left' && button !== 'middle' && button !== 'right') {
          throw new Error(`Invalid mouse button: "${String(button)}".`);
        }
        return {
          kind: 'mouse_drag',
          fromX: validateCoordinate(a.fromX, 'fromX', 0, 32768),
          fromY: validateCoordinate(a.fromY, 'fromY', 0, 32768),
          toX: validateCoordinate(a.toX, 'toX', 0, 32768),
          toY: validateCoordinate(a.toY, 'toY', 0, 32768),
          button,
        };
      }
      case 'mouse_scroll': {
        const a = action as { dx: number; dy: number };
        const dx = validateCoordinate(a.dx, 'dx', -1000, 1000);
        const dy = validateCoordinate(a.dy, 'dy', -1000, 1000);
        if (dx === 0 && dy === 0) {
          throw new Error('mouse_scroll requires non-zero dx or dy.');
        }
        return { kind: 'mouse_scroll', dx, dy };
      }
      case 'key_type': {
        const a = action as { text: string };
        if (typeof a.text !== 'string' || a.text.length < 1 || a.text.length > MAX_KEY_TYPE_LENGTH) {
          throw new Error(`key_type text must be 1..${MAX_KEY_TYPE_LENGTH} characters.`);
        }
        if (a.text.includes('\0')) {
          throw new Error('key_type text must not contain NUL bytes.');
        }
        return { kind: 'key_type', text: a.text };
      }
      case 'key_press': {
        const a = action as { combo: string };
        if (
          typeof a.combo !== 'string' ||
          a.combo.includes('\0') ||
          !SAFE_KEY_CHORD_PATTERN.test(a.combo) ||
          a.combo.startsWith('--')
        ) {
          throw new Error(
            'Invalid key_press combo: must match ^[A-Za-z0-9_+:-]{1,64}$ without shell or flag metacharacters.',
          );
        }
        return { kind: 'key_press', combo: a.combo };
      }
      default:
        throw new Error(`Unsupported desktop input action: "${String(kind)}".`);
    }
  }

  private buildXdotoolArgs(
    action: ReturnType<DesktopController['validateInputAction']>,
  ): string[] {
    const buttonMap: Record<MouseButton, string> = {
      left: '1',
      middle: '2',
      right: '3',
    };
    switch (action.kind) {
      case 'mouse_move':
        return ['mousemove', '--sync', String(action.x), String(action.y)];
      case 'mouse_click':
        return [
          'mousemove',
          '--sync',
          String(action.x),
          String(action.y),
          'click',
          ...(action.double ? ['--repeat', '2', '--delay', '50'] : []),
          buttonMap[action.button],
        ];
      case 'mouse_drag':
        return [
          'mousemove',
          '--sync',
          String(action.fromX),
          String(action.fromY),
          'mousedown',
          buttonMap[action.button],
          'mousemove',
          '--sync',
          String(action.toX),
          String(action.toY),
          'mouseup',
          buttonMap[action.button],
        ];
      case 'mouse_scroll': {
        const commands: string[] = [];
        if (action.dy !== 0) {
          const wheelVertical = action.dy < 0 ? '4' : '5';
          commands.push('click', '--repeat', String(Math.min(100, Math.abs(action.dy))), wheelVertical);
        }
        if (action.dx !== 0) {
          const wheelHorizontal = action.dx < 0 ? '6' : '7';
          commands.push('click', '--repeat', String(Math.min(100, Math.abs(action.dx))), wheelHorizontal);
        }
        return commands;
      }
      case 'key_type':
        return ['type', '--clearmodifiers', '--delay', '12', '--', action.text];
      case 'key_press':
        return ['key', '--clearmodifiers', '--', action.combo];
    }
  }

  async clipboard(
    action: ClipboardAction,
    opts?: {
      display?: string;
      env?: Record<string, string>;
      redact?: (s: string) => string;
      signal?: AbortSignal;
    },
  ): Promise<ClipboardResult> {
    if (action.op === 'write') {
      if (typeof action.text !== 'string' || action.text.length > MAX_CLIPBOARD_WRITE_LENGTH) {
        throw new Error(`Clipboard write text exceeds limit (${MAX_CLIPBOARD_WRITE_LENGTH} chars).`);
      }
      if (action.text.includes('\0')) {
        throw new Error('Clipboard write text must not contain NUL bytes.');
      }
    } else if (action.op !== 'read') {
      throw new Error(`Unsupported clipboard operation: "${String((action as { op?: unknown }).op)}".`);
    }

    const { env } = this.resolveExecEnv(opts?.display, opts?.env);
    const baseOpts: ExecFileBufferOptions = {
      env,
      timeoutMs: this.defaultTimeoutMs,
      ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
    };

    if (action.op === 'read') {
      let rawText = '';
      if (this.platform === 'linux') {
        try {
          const res = await this.execFileBuffer('xclip', ['-selection', 'clipboard', '-o'], baseOpts);
          rawText = res.stdout.toString('utf8');
        } catch {
          const res = await this.execFileBuffer('xsel', ['--clipboard', '--output'], baseOpts);
          rawText = res.stdout.toString('utf8');
        }
      } else if (this.platform === 'darwin') {
        const res = await this.execFileBuffer('pbpaste', [], baseOpts);
        rawText = res.stdout.toString('utf8');
      } else if (this.platform === 'win32') {
        const res = await this.execFileBuffer(
          'powershell',
          ['-NoProfile', '-NonInteractive', '-Command', 'Get-Clipboard -Raw'],
          baseOpts,
        );
        rawText = res.stdout.toString('utf8');
      } else {
        throw new Error(`Unsupported platform for clipboard read: ${this.platform}`);
      }

      const safeText = opts?.redact ? opts.redact(rawText) : rawText;
      return {
        op: 'read',
        text: safeText,
        redacted: safeText !== rawText,
      };
    }

    const writeOpts: ExecFileBufferOptions = {
      ...baseOpts,
      input: action.text,
    };

    if (this.platform === 'linux') {
      try {
        await this.execFileBuffer('xclip', ['-selection', 'clipboard', '-i'], writeOpts);
      } catch {
        await this.execFileBuffer('xsel', ['--clipboard', '--input'], writeOpts);
      }
    } else if (this.platform === 'darwin') {
      await this.execFileBuffer('pbcopy', [], writeOpts);
    } else if (this.platform === 'win32') {
      await this.execFileBuffer(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', '[Console]::In.ReadToEnd() | Set-Clipboard'],
        writeOpts,
      );
    } else {
      throw new Error(`Unsupported platform for clipboard write: ${this.platform}`);
    }

    return {
      op: 'write',
      bytes: Buffer.byteLength(action.text, 'utf8'),
    };
  }

  async inspectAccessibilityTree(opts?: {
    display?: string;
    env?: Record<string, string>;
    windowId?: string;
    allowedWindowIds?: string[];
    maxDepth?: number;
    signal?: AbortSignal;
  }): Promise<AccessibilityTreeResult> {
    const cleanWindowId =
      opts?.windowId !== undefined ? validateWindowId(opts.windowId) : undefined;
    if (cleanWindowId !== undefined) {
      assertWindowAllowed(cleanWindowId, opts?.allowedWindowIds);
    }

    const maxDepth = opts?.maxDepth ?? 4;
    if (!Number.isSafeInteger(maxDepth) || maxDepth < 1 || maxDepth > 12) {
      throw new Error('maxDepth must be an integer between 1 and 12.');
    }

    const { env, effectiveDisplay } = this.resolveExecEnv(opts?.display, opts?.env);
    const execOpts: ExecFileBufferOptions = {
      env,
      timeoutMs: this.defaultTimeoutMs,
      ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
    };

    if (this.platform === 'linux') {
      try {
        const busRes = await this.execFileBuffer(
          'gdbus',
          [
            'call',
            '--session',
            '--dest',
            'org.a11y.Bus',
            '--object-path',
            '/org/a11y/bus',
            '--method',
            'org.a11y.Bus.GetAddress',
          ],
          execOpts,
        );
        const rawOut = busRes.stdout.toString('utf8').trim();
        if (rawOut.startsWith('{')) {
          const parsedNode = normalizeParsedA11yNode(JSON.parse(rawOut));
          if (parsedNode) {
            return {
              root: pruneAccessibilityDepth(parsedNode, maxDepth),
              backend: 'at-spi2',
            };
          }
        }
        if (rawOut.length > 0) {
          const winList = await this.safeFallbackWindows(opts, cleanWindowId);
          const root: AccessibilityNode = {
            role: 'desktop',
            name: effectiveDisplay,
            children: winList.map((w) => ({
              role: 'window',
              name: w.title,
              id: w.id,
              ...(w.bounds !== undefined ? { bounds: w.bounds } : {}),
              children: [],
            })),
          };
          return {
            root: pruneAccessibilityDepth(root, maxDepth),
            backend: 'at-spi2',
          };
        }
      } catch {
        /* AT-SPI2 bus inactive; fall back to truthful X11 window enumeration */
      }

      const fallbackWindows = await this.safeFallbackWindows(opts, cleanWindowId);
      const fallbackRoot: AccessibilityNode = {
        role: 'desktop',
        name: effectiveDisplay,
        children: fallbackWindows.map((w) => ({
          role: 'window',
          name: w.title,
          id: w.id,
          ...(w.bounds !== undefined ? { bounds: w.bounds } : {}),
          children: [],
        })),
      };
      return {
        root: pruneAccessibilityDepth(fallbackRoot, maxDepth),
        backend: 'x11-window-fallback',
      };
    }

    if (this.platform === 'darwin') {
      try {
        const res = await this.execFileBuffer(
          'osascript',
          ['-l', 'JavaScript', '-e', MACOS_A11Y_JXA, '--', String(maxDepth)],
          execOpts,
        );
        const parsedNode = normalizeParsedA11yNode(JSON.parse(res.stdout.toString('utf8').trim()));
        if (parsedNode) {
          return {
            root: pruneAccessibilityDepth(parsedNode, maxDepth),
            backend: 'macos-ax',
          };
        }
      } catch {
        /* fallback to window list */
      }
      const fallbackWindows = await this.safeFallbackWindows(opts, cleanWindowId);
      return {
        root: pruneAccessibilityDepth(
          {
            role: 'desktop',
            name: 'macOS',
            children: fallbackWindows.map((w) => ({
              role: 'window',
              name: w.title,
              id: w.id,
              ...(w.bounds !== undefined ? { bounds: w.bounds } : {}),
              children: [],
            })),
          },
          maxDepth,
        ),
        backend: 'macos-window-fallback',
      };
    }

    if (this.platform === 'win32') {
      try {
        const res = await this.execFileBuffer(
          'powershell',
          ['-NoProfile', '-NonInteractive', '-Command', WIN32_A11Y_PS],
          execOpts,
        );
        const parsedNode = normalizeParsedA11yNode(JSON.parse(res.stdout.toString('utf8').trim()));
        if (parsedNode) {
          return {
            root: pruneAccessibilityDepth(parsedNode, maxDepth),
            backend: 'win32-uia',
          };
        }
      } catch {
        /* fallback to window list */
      }
      const fallbackWindows = await this.safeFallbackWindows(opts, cleanWindowId);
      return {
        root: pruneAccessibilityDepth(
          {
            role: 'desktop',
            name: 'win32',
            children: fallbackWindows.map((w) => ({
              role: 'window',
              name: w.title,
              id: w.id,
              ...(w.bounds !== undefined ? { bounds: w.bounds } : {}),
              children: [],
            })),
          },
          maxDepth,
        ),
        backend: 'win32-window-fallback',
      };
    }

    throw new Error(`Unsupported platform for inspectAccessibilityTree: ${this.platform}`);
  }

  private async safeFallbackWindows(
    opts:
      | {
          display?: string;
          env?: Record<string, string>;
          allowedWindowIds?: string[];
          signal?: AbortSignal;
        }
      | undefined,
    cleanWindowId: string | undefined,
  ): Promise<DesktopWindowInfo[]> {
    try {
      const { windows } = await this.listWindows({
        ...(opts?.display !== undefined ? { display: opts.display } : {}),
        ...(opts?.env !== undefined ? { env: opts.env } : {}),
        ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
      });
      return windows.filter((w) => {
        if (cleanWindowId !== undefined && w.id !== cleanWindowId) return false;
        if (opts?.allowedWindowIds !== undefined && !opts.allowedWindowIds.includes(w.id)) {
          return false;
        }
        return true;
      });
    } catch {
      return [];
    }
  }
}
