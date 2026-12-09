import { PNG } from 'pngjs';
import { describe, expect, it } from 'vitest';

// Synthetic UA-021 movement oracle. No engine or display is run by this suite.
// A later viewport fixture can pass its original, retrieved PNG buffers here.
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
