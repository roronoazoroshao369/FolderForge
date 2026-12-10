import { spawn } from 'node:child_process';
import { constants, accessSync, appendFileSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';

const XVFB_RUN = '/usr/bin/xvfb-run';
const PREFIX = 'FF_TILE_PNGS:';
const ASSET = new URL('../fixtures/godot-viewport-golden/', import.meta.url);

// Exercise the exact shipped input and viewport capture methods in-process.
// This disposable driver does not call the bridge's listener-starting _ready;
// it is NOT an SDK/transport/ArtifactStore or external-agent receipt.
const DRIVER = `extends "res://fixture_bridge.gd"

func _ready() -> void:
	print("FF_TILE_STAGE:ready")
	set_process(false)
	call_deferred("_run_tile_fixture")

func _run_tile_fixture() -> void:
	var version := Engine.get_version_info()
	if version.major != 4 or version.minor != 7 or version.patch != 2 or DisplayServer.get_name().to_lower() != "x11":
		printerr("Expected Godot 4.7.2 with the disposable X11 display")
		get_tree().quit(2)
		return
	print("FF_TILE_STAGE:waiting-before-draw")
	await RenderingServer.frame_post_draw
	await RenderingServer.frame_post_draw
	print("FF_TILE_STAGE:capturing-before")
	var before := _op_capture_screenshot({})
	if not before.ok or not _op_input_action({"action": "fixture_move_right", "pressed": true}).ok:
		printerr("Initial capture or named input failed")
		get_tree().quit(2)
		return
	print("FF_TILE_STAGE:waiting-after-input")
	# Wait for the scene's process tick and its completed render, not wall time.
	await RenderingServer.frame_post_draw
	await RenderingServer.frame_post_draw
	print("FF_TILE_STAGE:capturing-after")
	var after := _op_capture_screenshot({})
	if not after.ok or not _op_input_action({"action": "fixture_move_right", "pressed": false}).ok:
		printerr("Final capture or named input release failed")
		get_tree().quit(2)
		return
	print("FF_TILE_PNGS:", JSON.stringify({"before": before.data.pngBase64, "after": after.data.pngBase64}))
	get_tree().quit()
`;

export function executable(path: string): string {
  const resolved = realpathSync(path);
  if (!statSync(resolved).isFile()) throw new Error(`Executable is not a regular file: ${path}`);
  accessSync(resolved, constants.X_OK);
  return resolved;
}

export function privateDisplayEnv(root: string): NodeJS.ProcessEnv {
  // Allowlist; in particular never inherit DISPLAY, XAUTHORITY, WAYLAND_DISPLAY,
  // DBUS_SESSION_BUS_ADDRESS, or credentials from the caller. xvfb-run sets
  // DISPLAY and XAUTHORITY for its own server; all Godot state stays temporary.
  return {
    PATH: '/usr/bin:/bin', HOME: root, TMPDIR: join(root, 'tmp'),
    XDG_DATA_HOME: join(root, 'data'), XDG_CONFIG_HOME: join(root, 'config'),
    XDG_CACHE_HOME: join(root, 'cache'), XDG_RUNTIME_DIR: join(root, 'runtime'),
    LIBGL_ALWAYS_SOFTWARE: '1', LC_ALL: 'C',
  };
}

const FAILURE_REASONS = {
  timeout: 'Timed out waiting for private Xvfb/Godot fixture',
  'stderr-limit': 'Private viewport fixture exceeded its expected stderr bound',
  'stdout-limit': 'Private viewport fixture exceeded its expected stdout bound',
  'process-exit': 'Private viewport fixture exited unsuccessfully',
  'signal-error': 'Failed to signal the private viewport fixture',
  'spawn-error': 'Failed to launch the private viewport fixture',
} as const;
type FixtureFailure = keyof typeof FAILURE_REASONS;

// Keep the wrapper alive long enough to run its normal Xvfb cleanup trap.
export function fixtureShutdown(signalGroup: (signal: 'SIGTERM' | 'SIGKILL') => void, fail: (why: FixtureFailure) => void, deadlineMs = 30_000) {
  let stopping = false, finished = false;
  let grace: ReturnType<typeof setTimeout> | undefined;
  const stop = (why: FixtureFailure) => {
    if (finished || stopping) return;
    stopping = true;
    clearTimeout(deadline);
    fail(why);
    grace = setTimeout(() => { if (!finished) signalGroup('SIGKILL'); }, 2_000);
    signalGroup('SIGTERM');
  };
  const deadline = setTimeout(() => stop('timeout'), deadlineMs);
  return {
    stop, finish() {
      finished = true;
      clearTimeout(deadline);
      if (grace !== undefined) clearTimeout(grace);
    },
  };
}

// Child output is untrusted: emit only these literal codes and a narrowly
// matched fixture location, never a tail of arbitrary text, argv, paths or PNGs.
const ENGINE_SIGNALS: ReadonlyArray<readonly [string, RegExp]> = [
  ['script-parse', /^(?:SCRIPT ERROR: )?Parse Error:/i],
  ['script-compile', /^(?:SCRIPT ERROR: )?Compile Error:/i],
  ['script-runtime', /^SCRIPT ERROR:/i],
  ['script-load', /^ERROR: (?:Failed to load script|Failed to instantiate an autoload|Can't autoload)/i],
  ['xvfb-start', /^xvfb-run: error:/i],
  ['x11-display', /^(?:ERROR: )?(?:Can't open display|Cannot open display|X11 Display is not available|Unable to open X display)/i],
  ['driver-config', /^Expected Godot 4\.7\.2 with the disposable X11 display$/],
  ['initial-capture-input', /^Initial capture or named input failed$/],
  ['final-capture-input', /^Final capture or named input release failed$/],
];

function fixtureDiagnostics(stdout: string, stderr: string) {
  let stage = 'before-driver-ready', location = 'none';
  const events = new Set<string>();
  for (const [value, isStdout] of [[stdout, true], [stderr, false]] as const) {
    for (const raw of value.split(/\r?\n/)) {
      const line = stripVTControlCharacters(raw).trim();
      if (!line || line.startsWith(PREFIX)) continue;
      const marker = isStdout && /^FF_TILE_STAGE:(ready|waiting-before-draw|capturing-before|waiting-after-input|capturing-after)$/.exec(line);
      if (marker) { stage = marker[1]!; continue; }
      const event = ENGINE_SIGNALS.find(([, pattern]) => pattern.test(line));
      if (event) events.add(event[0]);
      const trace = /^at: [A-Za-z0-9_:]+ \((res:\/\/(?:fixture_driver\.gd|fixture_bridge\.gd|move_tile\.gd|main\.tscn|project\.godot):[1-9]\d{0,4})\)$/.exec(line);
      if (trace) location = trace[1]!;
    }
  }
  return { stage, events: [...events], location };
}

export function fixtureFailure(reason: FixtureFailure, stdout: string, stderr: string): Error {
  const { stage, events, location } = fixtureDiagnostics(stdout, stderr);
  return new Error(FAILURE_REASONS[reason] + '; stage=' + stage + '; events=' + (events.join(',') || 'none') + '; location=' + location);
}

const SCRIPTS = ['fixture_bridge.gd', 'fixture_driver.gd', 'move_tile.gd'] as const;
type CheckScript = (typeof SCRIPTS)[number];

export function parserFailure(script: CheckScript, reason: FixtureFailure | undefined, stdout: string, stderr: string): Error | undefined {
  const { events, location } = fixtureDiagnostics(stdout, stderr);
  const scriptEvents = events.filter(event => event.startsWith('script-'));
  if (!reason && !scriptEvents.length) return;
  return new Error('Private fixture script check failed; phase=check:' + script + '; reason=' + (reason ?? 'engine-diagnostic') +
    '; events=' + (scriptEvents.join(',') || 'none') + '; location=' + location);
}

async function captureWithXvfb(godot: string, project: string, root: string): Promise<string> {
  const authority = join(root, 'authority');
  writeFileSync(authority, '', { mode: 0o600, flag: 'wx' });
  return runPrivateChild(XVFB_RUN, [
    '-a', '-f', authority, '-s', '-screen 0 640x480x24 -nolisten tcp',
    godot, '--path', project, '--display-driver', 'x11', '--rendering-method', 'gl_compatibility',
    '--audio-driver', 'Dummy', '--max-fps', '60',
  ], project, root);
}

async function runPrivateChild(bin: string, argv: string[], project: string, root: string, script?: CheckScript): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, argv, { cwd: project, env: privateDisplayEnv(root), detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '', failure: FixtureFailure | undefined;
    const shutdown = fixtureShutdown(signal => {
      if (!child.pid) return;
      // Signal only the detached fixture group; do not remove global X locks/sockets.
      try { process.kill(-child.pid, signal); } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ESRCH') failure ??= 'signal-error';
      }
    }, why => { failure = why; }, script ? 5_000 : 30_000);
    child.stdout.on('data', (buf: Buffer) => {
      if (out.length + buf.length <= 128 * 1024) out += buf.toString();
      else shutdown.stop('stdout-limit');
    });
    child.stderr.on('data', (buf: Buffer) => {
      if (!script) err = (err + buf.toString()).slice(-2048);
      else if (err.length + buf.length <= 128 * 1024) err += buf.toString();
      else shutdown.stop('stderr-limit');
    });
    const finish = (reason?: FixtureFailure) => {
      shutdown.finish();
      const error = script ? parserFailure(script, reason, out, err) : reason && fixtureFailure(reason, out, err);
      if (error) reject(error);
      else resolve(out);
    };
    child.once('error', () => finish('spawn-error'));
    child.once('close', code => finish(failure ?? (code === 0 ? undefined : 'process-exit')));
  });
}

async function checkScripts(godot: string, project: string, root: string, run = runPrivateChild): Promise<void> {
  for (const script of SCRIPTS) {
    await run(godot, ['--headless', '--path', project, '--check-only', '--script', 'res://' + script], project, root, script);
  }
}

export async function withTileProject<T>(binary: string | undefined, run: (godot: string, project: string, root: string) => Promise<T>, mode: 'driver' | 'rpc' = 'driver'): Promise<T> {
  if (process.platform !== 'linux' || !binary || !isAbsolute(binary)) {
    throw new Error('Native tile fixture requires Linux and FOLDERFORGE_TEST_GODOT pointing to an absolute Godot 4.7.2 executable');
  }
  const godot = executable(binary);
  const root = mkdtempSync(join(tmpdir(), 'ff-private-godot-tile-'));
  try {
    const project = join(root, 'project');
    for (const dir of ['project', 'tmp', 'data', 'config', 'cache', 'runtime']) {
      mkdirSync(join(root, dir), { mode: 0o700 });
    }
    for (const file of ['project.godot', 'main.tscn', 'move_tile.gd']) {
      copyFileSync(new URL(file, ASSET), join(project, file));
    }
    copyFileSync(new URL('../../addons/folderforge_bridge/runtime_bridge.gd', import.meta.url), join(project, 'fixture_bridge.gd'));
    if (mode === 'driver') {
      writeFileSync(join(project, 'fixture_driver.gd'), DRIVER);
      appendFileSync(join(project, 'project.godot'), '\n[autoload]\nFixtureViewportDriver="*res://fixture_driver.gd"\n');
    } else {
      appendFileSync(join(project, 'project.godot'), '\n[autoload]\nFolderForgeBridge="*res://fixture_bridge.gd"\n');
    }
    return await run(godot, project, root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// A parser-only verdict: no Xvfb prerequisites, driver execution or PNG claims.
export function checkPrivateTileScripts(binary: string | undefined, run = runPrivateChild): Promise<void> {
  return withTileProject(binary, (godot, project, root) => checkScripts(godot, project, root, run));
}

export async function capturePrivateTileFrames(binary: string | undefined): Promise<[Buffer, Buffer]> {
  return withTileProject(binary, async (godot, project, root) => {
    // Check the exact sources in this project before starting its graphical phase.
    await checkScripts(godot, project, root);
    for (const bin of [XVFB_RUN, '/usr/bin/Xvfb', '/usr/bin/xauth']) executable(bin);
    const output = await captureWithXvfb(godot, project, root);
    const rows = output.split(/\r?\n/).filter(row => row.startsWith(PREFIX));
    if (rows.length !== 1) throw new Error('Expected exactly one native tile frame pair');
    // Native JSON syntax errors may quote child data. Never publish that excerpt.
    let pair: { before?: unknown; after?: unknown } | null;
    try { pair = JSON.parse(rows[0]!.slice(PREFIX.length)); }
    catch { throw new Error('Invalid native tile frame pair syntax'); }
    if (!pair || typeof pair.before !== 'string' || typeof pair.after !== 'string' || !pair.before || !pair.after) {
      throw new Error('Native viewport did not return both PNGs');
    }
    return [Buffer.from(pair.before, 'base64'), Buffer.from(pair.after, 'base64')];
  });
}
