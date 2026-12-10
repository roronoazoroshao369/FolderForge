import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { describe, expect, it, vi } from 'vitest';
import { capturePrivateTileFrames, checkPrivateTileScripts, fixtureFailure, fixtureShutdown, parserFailure, privateDisplayEnv, withTileProject } from './godot-private-viewport-fixture.js';
import { stopPrivateRpcGroup, verifyPrivateRpcViewport, verifyTileRpc } from './godot-private-rpc-viewport-fixture.js';

// Shared UA-021 pixel oracle. The default suite uses only synthetic frames;
// the separate native test is opt-in and requires its own virtual X server.
const WIDTH = 8;
const HEIGHT = 5;
const BACKGROUND = 0x17314bff;
const TILE = 0xe8a731ff;

function assertTileMovedRight(beforePng: Buffer, afterPng: Buffer): void {
  assertTileFrame('before', beforePng);
  assertTileFrame('after', afterPng);
}

function assertTileFrame(stage: 'before' | 'after', bytes: Buffer): void {
  const left = stage === 'before' ? 1 : 5;
  const image = PNG.sync.read(bytes);
  if (image.width !== WIDTH || image.height !== HEIGHT) {
    throw new Error(`${stage}: expected ${WIDTH}x${HEIGHT}, got ${image.width}x${image.height}`);
  }
  // The tile covers a precise 2×2 rectangle; everything else must be background.
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const expected = x >= left && x < left + 2 && y >= 1 && y < 3 ? TILE : BACKGROUND;
      if (image.data.readUInt32BE((y * WIDTH + x) * 4) !== expected) {
        throw new Error(`${stage}: unexpected RGBA at (${x},${y})`);
      }
    }
  }
}

// Hand-authored maps keep the encoder independent of the oracle's rectangle math.
function encode(rows: string[]): Buffer {
  const image = new PNG({ width: rows[0]!.length, height: rows.length });
  for (const [y, row] of rows.entries()) {
    if (row.length !== image.width) throw new Error('unequal map row widths');
    for (const [x, cell] of [...row].entries()) {
      image.data.writeUInt32BE(cell === '#' ? TILE : BACKGROUND, (y * image.width + x) * 4);
    }
  }
  return PNG.sync.write(image);
}

const leftTile = ['........', '.##.....', '.##.....', '........', '........'];
const rightTile = ['........', '.....##.', '.....##.', '........', '........'];

describe('UA-021 synthetic tile pixel oracle', () => {
  it('accepts an opaque tile moving from the left rectangle to the right', () => {
    expect(() => assertTileMovedRight(encode(leftTile), encode(rightTile))).not.toThrow();
  });

  it.skipIf(process.env.FF_GODOT_VIEWPORT_PARSE_ONLY === '1')('verifies tile motion on synthetic frames retrieved by their SDK screenshot IDs', async () => {
    const { retrieveScreenshotPair } = await import('./game-screenshot-sdk-fixture.js');
    assertTileMovedRight(...await retrieveScreenshotPair([encode(leftTile), encode(rightTile)]));
  });

  it('rejects a repeated frame', () => {
    expect(() => assertTileMovedRight(encode(leftTile), encode(leftTile))).toThrow('after: unexpected RGBA');
  });

  it('rejects the same frames in reverse order', () => {
    expect(() => assertTileMovedRight(encode(rightTile), encode(leftTile))).toThrow('before: unexpected RGBA');
  });

  it('rejects a changed viewport size', () => {
    expect(() => assertTileMovedRight(encode(leftTile), encode(rightTile.slice(0, 4))))
      .toThrow('after: expected 8x5, got 8x4');
  });

  it('rejects a single altered background alpha outside both tile rectangles', () => {
    const frame = PNG.sync.read(encode(rightTile));
    frame.data[3] = 254;
    expect(() => assertTileMovedRight(encode(leftTile), PNG.sync.write(frame)))
      .toThrow('after: unexpected RGBA at (0,0)');
  });
});

describe('UA-021 private viewport guards', () => {
  it('does not inherit desktop, authentication or session environment', () => {
    const env = privateDisplayEnv('/test/fixture');
    for (const key of ['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'DBUS_SESSION_BUS_ADDRESS']) {
      expect(env).not.toHaveProperty(key);
    }
    expect(env.HOME).toBe('/test/fixture');
  });

  it('reports the last driver stage at the deadline without exposing arbitrary child output', () => {
    vi.useFakeTimers();
    let failure: Error | undefined;
    const stdout = ['FF_TILE_STAGE:ready', 'FF_TILE_STAGE:waiting-before-draw',
      'FF_TILE_STAGE:capturing-after --token secret-stage', 'tool --token private-argv',
      'FF_TILE_PNGS:{"before":"synthetic-image-marker"}', '"\\'.repeat(4000)].join('\n');
    const stderr = ['FF_TILE_STAGE:capturing-after', 'FIXTURE_AUTH_SECRET=private-env',
      'SCRIPT ERROR: Parse Error: unexpected "--token private-arg"',
      '   at: GDScript::reload (res://fixture_driver.gd:12)',
      '   at: private_symbol (/tmp/private-fixture/fixture_driver.gd:12)',
      '   at: private_symbol (res://private-secret.gd:11)',
      '   at: private_symbol (res://fixture_driver.gd:12345678)',
      '   at: private_symbol (res://fixture_driver.gd:8) --token private-argv'].join('\n');
    const shutdown = fixtureShutdown(vi.fn(), reason => { failure = fixtureFailure(reason, stdout, stderr); });
    try {
      vi.advanceTimersByTime(30_000);
      expect(failure?.message).toBe('Timed out waiting for private Xvfb/Godot fixture; stage=waiting-before-draw; events=script-parse; location=res://fixture_driver.gd:12');
    } finally { shutdown.finish(); vi.useRealTimers(); }
  });

  it('reports only fixed startup and display failure classes before driver-ready', () => {
    const stderr = ['xvfb-run: error: Xvfb failed to start --token hidden',
      'ERROR: Can’t use arbitrary text', "ERROR: Can't open display: /private/location",
      'ERROR: Failed to load script "res://private-secret.gd" with error "Parse error".',
      'xvfb-run: error: --token another-secret', '"\\'.repeat(4000)].join('\n');
    expect(fixtureFailure('process-exit', '', stderr).message).toBe(
      'Private viewport fixture exited unsuccessfully; stage=before-driver-ready; events=xvfb-start,x11-display,script-load; location=none',
    );
    expect(fixtureFailure('process-exit', '', '"\\'.repeat(6000)).message).toBe(
      'Private viewport fixture exited unsuccessfully; stage=before-driver-ready; events=none; location=none',
    );
  });

  it('allows graceful cleanup on timeout without escalating after close', () => {
    vi.useFakeTimers();
    const signal = vi.fn(), fail = vi.fn();
    const shutdown = fixtureShutdown(signal, fail);
    try {
      vi.advanceTimersByTime(30_000);
      expect(signal.mock.calls).toEqual([['SIGTERM']]);
      expect(fail).toHaveBeenCalledOnce();
      shutdown.finish();
      vi.advanceTimersByTime(30_000);
      expect(signal.mock.calls).toEqual([['SIGTERM']]);
    } finally { shutdown.finish(); vi.useRealTimers(); }
  });

  it('escalates once only when the fixture group has not closed after the grace period', () => {
    vi.useFakeTimers();
    const signal = vi.fn(), fail = vi.fn();
    const shutdown = fixtureShutdown(signal, fail);
    try {
      shutdown.stop('stdout-limit');
      shutdown.stop('timeout');
      vi.advanceTimersByTime(1_999);
      expect(signal.mock.calls).toEqual([['SIGTERM']]);
      vi.advanceTimersByTime(1);
      expect(signal.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
      expect(fail.mock.calls).toEqual([['stdout-limit']]);
    } finally { shutdown.finish(); vi.useRealTimers(); }
  });

  it.skipIf(process.platform !== 'linux')('checks the copied scripts and generated driver in order without running the project', async () => {
    const scripts = ['fixture_bridge.gd', 'fixture_driver.gd', 'move_tile.gd'];
    const checked: string[] = [];
    let scratch = '';
    // process.execPath is only a stand-in for executable validation; the injected runner never spawns it.
    await checkPrivateTileScripts(process.execPath, async (bin, argv, project, root, script) => {
      expect(bin).toBe(realpathSync(process.execPath));
      expect(project).toBe(join(root, 'project'));
      scratch ||= root;
      expect(root).toBe(scratch);
      const name = scripts[checked.length]!;
      expect(script).toBe(name);
      expect(argv).toEqual(['--headless', '--path', project, '--check-only', '--script', 'res://' + name]);
      if (name === 'fixture_driver.gd') {
        expect(readFileSync(join(project, name), 'utf8')).toMatch(/^extends "res:\/\/fixture_bridge\.gd"/);
      } else {
        const source = name === 'fixture_bridge.gd' ? '../../addons/folderforge_bridge/runtime_bridge.gd'
          : '../fixtures/godot-viewport-golden/move_tile.gd';
        expect(readFileSync(join(project, name)).equals(readFileSync(new URL(source, import.meta.url)))).toBe(true);
      }
      checked.push(name);
      return '';
    });
    expect(checked).toEqual(scripts);
    expect(existsSync(scratch)).toBe(false);
  });

  it.skipIf(process.platform !== 'linux')('stops and cleans the project on the first failed script check', async () => {
    let scratch = '';
    const run = vi.fn(async (_bin: string, _argv: string[], _project: string, root: string) => {
      scratch = root;
      throw new Error('mock parser failure');
    });
    await expect(checkPrivateTileScripts(process.execPath, run)).rejects.toThrow('mock parser failure');
    expect(run).toHaveBeenCalledTimes(1);
    expect(existsSync(scratch)).toBe(false);
  });

  it('reports parser phase and allowlisted diagnostics, not stdout, tokens or file-system paths', () => {
    const stderr = ['SCRIPT ERROR: Parse Error: hidden-text', '   at: GDScript::reload (res://fixture_bridge.gd:27)',
      '   at: private (res://not_allowed.gd:18)', '   at: private (/tmp/secret.gd:99)'].join('\n');
    const stdout = 'FF_TILE_PNGS:private-bytes\nFF_TILE_STAGE:capturing-before';
    expect(parserFailure('fixture_bridge.gd', 'process-exit', stdout, stderr)?.message).toBe(
      'Private fixture script check failed; phase=check:fixture_bridge.gd; reason=process-exit; events=script-parse; location=res://fixture_bridge.gd:27',
    );
    expect(parserFailure('fixture_driver.gd', undefined, stdout, 'SCRIPT ERROR: Compile Error: hidden')?.message).toBe(
      'Private fixture script check failed; phase=check:fixture_driver.gd; reason=engine-diagnostic; events=script-compile; location=none',
    );
    expect(parserFailure('move_tile.gd', 'timeout', '', '')?.message).toBe(
      'Private fixture script check failed; phase=check:move_tile.gd; reason=timeout; events=none; location=none',
    );
    expect(parserFailure('fixture_driver.gd', undefined, stdout, '')).toBeUndefined();
  });

  it('refuses an unspecified native binary before attempting to start any program', async () => {
    await expect(capturePrivateTileFrames(undefined)).rejects.toThrow('FOLDERFORGE_TEST_GODOT');
  });
});

// Parser-only takes precedence when selected and cannot exercise pixels.
const parseOnly = process.env.FF_GODOT_VIEWPORT_PARSE_ONLY === '1';
it.skipIf(!parseOnly)('checks the three disposable Godot 4.7.2 scripts without running the viewport', async () => {
  await checkPrivateTileScripts(process.env.FOLDERFORGE_TEST_GODOT);
}, 20_000);

// Private native-rendered bytes through the SDK's synthetic loopback responder.
// No ambient desktop, live game transport, external client, Blender import or export claim.
// Provision Linux with xvfb-run, Xvfb, xauth, software GL and Godot 4.7.2.
// Set FF_GODOT_VIEWPORT_GOLDEN=1 and FOLDERFORGE_TEST_GODOT=/absolute/path/to/godot.
it.skipIf(parseOnly || process.env.FF_GODOT_VIEWPORT_GOLDEN !== '1')(
  'retrieves the private native viewport PNGs by SDK artifact ID and verifies the named input moved the tile',
  async () => {
    const { retrieveScreenshotPair } = await import('./game-screenshot-sdk-fixture.js');
    const frames = await capturePrivateTileFrames(process.env.FOLDERFORGE_TEST_GODOT);
    assertTileMovedRight(...await retrieveScreenshotPair(frames));
  }, 65_000, // Three 5s script checks + 30s viewport + 2s shutdown grace + 12s SDK + setup margin.
);

// Distinct opt-in: real on-demand, authenticated adapter <-> unmodified addon.
// No SDK/ArtifactStore, managed launch, live chat, or owner desktop is involved.
it.skipIf(parseOnly || process.env.FF_GODOT_VIEWPORT_RPC !== '1')(
  'captures exact before/after tile frames through the private native Godot RPC',
  async () => { await verifyPrivateRpcViewport(process.env.FOLDERFORGE_TEST_GODOT, assertTileFrame); },
  35_000,
);

describe('UA-021 direct RPC sequencing (mock, no sockets or native process)', () => {
  const png = (rows: string[]) => ({ ok: true, data: { pngBase64: encode(rows).toString('base64') } });
  const pong = { ok: true, data: { pong: true, engine: { major: 4, minor: 7, patch: 2 } } };

  it('captures on demand, waits past a stale frame, then releases the single named action', async () => {
    const frames = [leftTile, leftTile, rightTile];
    const ops: string[] = [];
    await verifyTileRpc(async (op, params) => {
      if (op === 'input_action') {
        ops.push(String(params.action) + ':' + String(params.pressed));
        return { ok: true, data: params };
      }
      ops.push(op);
      return op === 'ping' ? pong : png(frames.shift()!);
    }, assertTileFrame);
    expect(ops).toEqual(['ping', 'capture_screenshot', 'fixture_move_right:true', 'capture_screenshot',
      'capture_screenshot', 'fixture_move_right:false']);
  });

  it('releases a possibly dispatched press without retrying it', async () => {
    const inputs: unknown[] = [];
    await expect(verifyTileRpc(async (op, params) => {
      if (op === 'ping') return pong;
      if (op === 'capture_screenshot') return png(leftTile);
      inputs.push(params.pressed);
      return params.pressed ? { ok: false } : { ok: true, data: params };
    }, assertTileFrame)).rejects.toThrow('press was not acknowledged');
    expect(inputs).toEqual([true, false]);
  });

  it('refuses the wrong engine version before any capture or input', async () => {
    const rpc = vi.fn(async () => ({ ok: true, data: { ...pong.data, engine: { ...pong.data.engine, patch: 1 } } }));
    await expect(verifyTileRpc(rpc, assertTileFrame)).rejects.toThrow('Godot 4.7.2');
    expect(rpc).toHaveBeenCalledTimes(1);
  });
});

describe('UA-021 direct RPC isolation controls', () => {
  it.skipIf(process.platform !== 'linux')('autoloads only the unmodified shipped bridge and removes the scratch project on failure', async () => {
    let scratch = '';
    // Existing executable for path validation only. This callback runs no command.
    await expect(withTileProject(process.execPath, async (_bin, project, root) => {
      scratch = root;
      expect(existsSync(join(project, 'fixture_driver.gd'))).toBe(false);
      const source = new URL('../../addons/folderforge_bridge/runtime_bridge.gd', import.meta.url);
      expect(readFileSync(join(project, 'fixture_bridge.gd')).equals(readFileSync(source))).toBe(true);
      expect(readFileSync(join(project, 'project.godot'), 'utf8')).toMatch(/\[autoload\]\nFolderForgeBridge="\*res:\/\/fixture_bridge\.gd"\n$/);
      throw new Error('mock fixture failure');
    }, 'rpc')).rejects.toThrow('mock fixture failure');
    expect(existsSync(scratch)).toBe(false);
  });

  it('escalates only when the group is still present after the full grace interval', async () => {
    const signals: Array<0 | 'SIGTERM' | 'SIGKILL'> = [];
    const pause = vi.fn(async () => {});
    await stopPrivateRpcGroup(signal => {
      signals.push(signal);
      return signal !== 'SIGKILL';
    }, pause);
    expect(signals).toEqual(['SIGTERM', ...Array(40).fill(0), 'SIGKILL']);
    expect(pause).toHaveBeenCalledTimes(40);
  });

  it('does not escalate a group that already exited after TERM', async () => {
    const signal = vi.fn((how: 0 | 'SIGTERM' | 'SIGKILL') => how === 'SIGTERM');
    await stopPrivateRpcGroup(signal, async () => {});
    expect(signal.mock.calls).toEqual([['SIGTERM'], [0]]);
  });
});
