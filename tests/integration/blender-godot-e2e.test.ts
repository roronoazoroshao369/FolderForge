import { PNG } from 'pngjs';
import { describe, expect, it, vi } from 'vitest';
import { capturePrivateTileFrames, fixtureShutdown, privateDisplayEnv } from './godot-private-viewport-fixture.js';

// Shared UA-021 pixel oracle. The default suite uses only synthetic frames;
// the separate native test is opt-in and requires its own virtual X server.
const WIDTH = 8;
const HEIGHT = 5;
const BACKGROUND = 0x17314bff;
const TILE = 0xe8a731ff;

function assertTileMovedRight(beforePng: Buffer, afterPng: Buffer): void {
  for (const [stage, bytes, left] of [
    ['before', beforePng, 1],
    ['after', afterPng, 5],
  ] as const) {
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
      shutdown.stop('fixture output bound');
      shutdown.stop('duplicate stop');
      vi.advanceTimersByTime(1_999);
      expect(signal.mock.calls).toEqual([['SIGTERM']]);
      vi.advanceTimersByTime(1);
      expect(signal.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
      expect(fail.mock.calls).toEqual([['fixture output bound']]);
    } finally { shutdown.finish(); vi.useRealTimers(); }
  });

  it('refuses an unspecified native binary before attempting to start any program', async () => {
    await expect(capturePrivateTileFrames(undefined)).rejects.toThrow('FOLDERFORGE_TEST_GODOT');
  });
});

// No ambient desktop, SDK/transport receipt, Blender import, or export claim.
// Provision Linux with xvfb-run, Xvfb, xauth, software GL and Godot 4.7.2.
// Set FF_GODOT_VIEWPORT_GOLDEN=1 and FOLDERFORGE_TEST_GODOT=/absolute/path/to/godot.
it.skipIf(process.env.FF_GODOT_VIEWPORT_GOLDEN !== '1')(
  'checks actual game viewport pixels before and after the named input on private Xvfb',
  async () => {
    const [before, after] = await capturePrivateTileFrames(process.env.FOLDERFORGE_TEST_GODOT);
    assertTileMovedRight(before, after);
  }, 45_000,
);
