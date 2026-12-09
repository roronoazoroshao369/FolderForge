import { spawn } from 'node:child_process';
import { constants, accessSync, appendFileSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';

const XVFB_RUN = '/usr/bin/xvfb-run';
const PREFIX = 'FF_TILE_PNGS:';
const ASSET = new URL('../fixtures/godot-viewport-golden/', import.meta.url);

// Exercise the exact shipped input and viewport capture methods in-process.
// This disposable driver does not call the bridge's listener-starting _ready;
// it is NOT an SDK/transport/ArtifactStore or external-agent receipt.
const DRIVER = `extends "res://fixture_bridge.gd"

func _ready() -> void:
	set_process(false)
	call_deferred("_run_tile_fixture")

func _run_tile_fixture() -> void:
	var version := Engine.get_version_info()
	if version.major != 4 or version.minor != 7 or version.patch != 2 or DisplayServer.get_name().to_lower() != "x11":
		printerr("Expected Godot 4.7.2 with the disposable X11 display")
		get_tree().quit(2)
		return
	await RenderingServer.frame_post_draw
	await RenderingServer.frame_post_draw
	var before := _op_capture_screenshot({})
	if not before.ok or not _op_input_action({"action": "fixture_move_right", "pressed": true}).ok:
		printerr("Initial capture or named input failed")
		get_tree().quit(2)
		return
	# Wait for the scene's process tick and its completed render, not wall time.
	await RenderingServer.frame_post_draw
	await RenderingServer.frame_post_draw
	var after := _op_capture_screenshot({})
	if not after.ok or not _op_input_action({"action": "fixture_move_right", "pressed": false}).ok:
		printerr("Final capture or named input release failed")
		get_tree().quit(2)
		return
	print("FF_TILE_PNGS:", JSON.stringify({"before": before.data.pngBase64, "after": after.data.pngBase64}))
	get_tree().quit()
`;

function executable(path: string): string {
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

// Keep the wrapper alive long enough to run its normal Xvfb cleanup trap.
export function fixtureShutdown(signalGroup: (signal: 'SIGTERM' | 'SIGKILL') => void, fail: (why: string) => void) {
  let stopping = false, finished = false;
  let grace: ReturnType<typeof setTimeout> | undefined;
  const stop = (why: string) => {
    if (finished || stopping) return;
    stopping = true;
    clearTimeout(deadline);
    fail(why);
    grace = setTimeout(() => { if (!finished) signalGroup('SIGKILL'); }, 2_000);
    signalGroup('SIGTERM');
  };
  const deadline = setTimeout(() => stop('Timed out waiting for private Xvfb/Godot fixture'), 30_000);
  return {
    stop, finish() {
      finished = true;
      clearTimeout(deadline);
      if (grace !== undefined) clearTimeout(grace);
    },
  };
}

async function captureWithXvfb(godot: string, project: string, root: string): Promise<string> {
  const authority = join(root, 'authority');
  writeFileSync(authority, '', { mode: 0o600, flag: 'wx' });
  return new Promise((resolve, reject) => {
    const child = spawn(XVFB_RUN, [
      '-a', '-f', authority, '-s', '-screen 0 640x480x24 -nolisten tcp',
      godot, '--path', project, '--display-driver', 'x11', '--rendering-method', 'gl_compatibility',
      '--audio-driver', 'Dummy', '--max-fps', '60',
    ], { cwd: project, env: privateDisplayEnv(root), detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '', failure: Error | undefined;
    const shutdown = fixtureShutdown(signal => {
      if (!child.pid) return;
      // Signal only the detached fixture group; do not remove global X locks/sockets.
      try { process.kill(-child.pid, signal); } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ESRCH') failure = e as Error;
      }
    }, why => { failure = new Error(why); });
    child.stdout.on('data', (buf: Buffer) => {
      if (out.length + buf.length <= 128 * 1024) out += buf.toString();
      else shutdown.stop('Private viewport fixture exceeded its expected stdout bound');
    });
    child.stderr.on('data', (buf: Buffer) => { err = (err + buf.toString()).slice(-2048); });
    child.once('error', e => { shutdown.finish(); reject(e); });
    child.once('close', (code, signal) => {
      shutdown.finish();
      if (failure || code !== 0) reject(failure ?? new Error(`Private viewport fixture failed (${code ?? signal}): ${err}`));
      else resolve(out);
    });
  });
}

export async function capturePrivateTileFrames(binary: string | undefined): Promise<[Buffer, Buffer]> {
  if (process.platform !== 'linux' || !binary || !isAbsolute(binary)) {
    throw new Error('Native tile fixture requires Linux and FOLDERFORGE_TEST_GODOT pointing to an absolute Godot 4.7.2 executable');
  }
  const godot = executable(binary);
  for (const bin of [XVFB_RUN, '/usr/bin/Xvfb', '/usr/bin/xauth']) executable(bin);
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
    writeFileSync(join(project, 'fixture_driver.gd'), DRIVER);
    appendFileSync(join(project, 'project.godot'), '\n[autoload]\nFixtureViewportDriver="*res://fixture_driver.gd"\n');
    const output = await captureWithXvfb(godot, project, root);
    const rows = output.split(/\r?\n/).filter(row => row.startsWith(PREFIX));
    if (rows.length !== 1) throw new Error('Expected exactly one native tile frame pair');
    const pair = JSON.parse(rows[0]!.slice(PREFIX.length)) as { before?: unknown; after?: unknown };
    if (typeof pair.before !== 'string' || typeof pair.after !== 'string' || !pair.before || !pair.after) {
      throw new Error('Native viewport did not return both PNGs');
    }
    return [Buffer.from(pair.before, 'base64'), Buffer.from(pair.after, 'base64')];
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
