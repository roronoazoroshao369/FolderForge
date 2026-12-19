import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

// Independent Godot-space expectations, ordered by low/high X then high/low Z.
// Blender (x,y,z) exports as (x,z,-y); glTF UVs use (u,1-v).
const original = [[0.125, 0.75], [0.75, 0.875], [0.25, 0.125], [0.875, 0.25]];
const revised = [[0.3125, 0.8125], [0.9375, 0.6875], [0.0625, 0.3125], [0.6875, 0.0625]];
const bottom = [[0, 1], [1, 1], [0, 0], [1, 0]];

const epsilon = 1e-5;

function checkUvs(value: unknown, expectedTop: number[][]) {
  // Each three rows are a triangle, already expanded from the actual Godot indices.
  assert.ok(Array.isArray(value) && value.length >= 12 && value.length <= 96 && value.length % 3 === 0, 'triangle list');
  const rows: number[][] = value.map((row: unknown) => {
    assert.ok(Array.isArray(row) && row.length === 5 && row.every(Number.isFinite), 'expected x,y,z,u,v');
    return row;
  });
  const bounds = [0, 1, 2].map(axis => {
    const coords = rows.map(row => row[axis]!);
    const low = Math.min(...coords), high = Math.max(...coords);
    assert.ok(high - low > 2 * epsilon, 'degenerate mesh bounds');
    return { low, high };
  });
  const [x, y, z] = [bounds[0]!, bounds[1]!, bounds[2]!];
  const near = (a: number, b: number) => Math.abs(a - b) < epsilon;
  for (const [face, plane, pairs] of [['top', y.high, expectedTop], ['bottom', y.low, bottom]] as const) {
    const seen = new Set<number>();
    for (let i = 0; i < rows.length; i += 3) {
      const tri = rows.slice(i, i + 3);
      if (!tri.every(p => near(p[1]!, plane))) continue; // A side can share vertices, not this face's UVs.
      for (const p of tri) {
        const uSide = near(p[0]!, x.low) ? 0 : near(p[0]!, x.high) ? 1 : -1;
        const vSide = near(p[2]!, z.high) ? 0 : near(p[2]!, z.low) ? 1 : -1;
        if (uSide < 0 || vSide < 0) continue; // An interior triangulation vertex isn't an authored corner.
        const corner = uSide + 2 * vSide;
        const pair = pairs[corner]!;
        assert.ok(near(p[3]!, pair[0]!) && near(p[4]!, pair[1]!), face + ' UV at corner ' + corner);
        seen.add(corner);
      }
    }
    assert.equal(seen.size, 4, face + ' UV corners missing');
  }
}

// Synthetic measurements for the oracle only: positions are identical for all revisions.
function cubeFaces(top: number[][], base = bottom) {
  const xz = [[-1, 0.5], [1, 0.5], [-1, -0.5], [1, -0.5]];
  const face = (y: number, order: number[], pairs: number[][]) =>
    order.map(i => [xz[i]![0]!, y, xz[i]![1]!, ...pairs[i]!]);
  return [...face(-0.5, [2, 1, 0, 2, 3, 1], base), ...face(0.5, [3, 1, 2, 2, 1, 0], top)];
}

it('matches per-corner UVs across reordered triangles and rejects stale UVs at identical dimensions', () => {
  checkUvs(cubeFaces(original), original);
  checkUvs(cubeFaces(revised), revised);
  expect(() => checkUvs(cubeFaces(original), revised)).toThrow(/top UV/);
  const swapped = [revised[1]!, revised[0]!, ...revised.slice(2)];
  expect(() => checkUvs(cubeFaces(swapped), revised)).toThrow(/top UV/);
});

it('rejects unconverted V coordinates and a changed opposite face', () => {
  const unflipped = revised.map(([u, v]) => [u!, 1 - v!]);
  expect(() => checkUvs(cubeFaces(unflipped), revised)).toThrow(/top UV/);
  expect(() => checkUvs(cubeFaces(revised, original), revised)).toThrow(/bottom UV/);
});

it('ignores seams on side faces but rejects a conflicting top loop or missing bottom corner', () => {
  const rows = cubeFaces(revised);
  const side = [[-1, -0.5, 0.5, 0, 0], [1, -0.5, 0.5, 0, 0], [1, 0.5, 0.5, 0, 0]];
  checkUvs([...side, ...rows], revised);
  const conflicting = rows.map(row => [...row]);
  conflicting[8]![3] = 0; // One occurrence of the same top corner, not a new vertex position.
  expect(() => checkUvs(conflicting, revised)).toThrow(/top UV/);
  expect(() => checkUvs([...side, ...rows.slice(3)], revised)).toThrow(/bottom UV corners missing/);
});

const fixture = (relative: string) => fileURLToPath(new URL('../fixtures/' + relative, import.meta.url));

it.skipIf(process.env.FF_NATIVE_BLENDER_GODOT_UV !== '1')(
  'reads the original and revised Blender GLB face UVs in stock Godot', () => {
    assert.equal(process.platform, 'linux', 'Requires Linux user and network namespaces.');
    const godot = process.env.FOLDERFORGE_TEST_GODOT;
    assert.ok(godot && isAbsolute(godot), 'Set FOLDERFORGE_TEST_GODOT to the absolute installed Godot 4 executable.');
    // The existing fixed producer itself checks this prefix and an empty art directory.
    const root = mkdtempSync(join(tmpdir(), 'ff-blender-editable-'));
    try {
      const dir = (name: string) => {
        const path = join(root, name);
        mkdirSync(path, { mode: 0o700 });
        return path;
      };
      const art = dir('art'), reader = dir('reader');
      const env = {
        PATH: process.env.PATH, HOME: dir('home'), TMPDIR: dir('tmp'), LANG: 'C.UTF-8',
        XDG_CONFIG_HOME: dir('config'), XDG_CACHE_HOME: dir('cache'), XDG_DATA_HOME: dir('data'),
        XDG_STATE_HOME: dir('state'), XDG_RUNTIME_DIR: dir('run'), BLENDER_USER_CONFIG: dir('blender-config'),
        BLENDER_USER_SCRIPTS: dir('blender-scripts'), BLENDER_USER_EXTENSIONS: dir('blender-extensions'),
      };
      const run = (args: string[], cwd: string, phase: string, timeout: number) => {
        const child = spawnSync('unshare', ['--user', '--map-root-user', '--net', '--', ...args], {
          cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout, killSignal: 'SIGKILL', maxBuffer: 2_097_152,
        });
        if (child.error) throw new Error(phase + ': ' + child.error.message);
        assert.equal(child.status, 0, phase + ': subprocess did not finish successfully');
        return child.stdout.split(/\r?\n/);
      };
      for (const phase of ['create', 'reopen']) {
        const lines = run(['blender', '--background', '--factory-startup', '--disable-autoexec', '--offline-mode',
          '--threads', '1', '--python-exit-code', '1', '--python', fixture('blender-editable-export/fixture.py'), '--', phase],
        art, 'Blender ' + phase, 75_000);
        assert.equal(lines.filter(line => line.startsWith('FF_BLENDER_STATE:' + phase + ':')).length, 1,
          'Blender did not confirm ' + phase);
      }
      for (const stem of ['original', 'revised']) copyFileSync(join(art, stem + '.glb'), join(reader, stem + '.glb'));
      writeFileSync(join(reader, 'project.godot'), 'config_version=5\n');
      copyFileSync(fixture('blender-godot-uv-import/inspect.gd'), join(reader, 'inspect.gd'));
      const output = run([godot, '--headless', '--path', reader, '--script', 'res://inspect.gd'], reader, 'Godot import', 15_000);
      const measure = (stem: string): unknown => {
        const prefix = 'FF_GODOT_UV:' + stem + ':';
        const matches = output.filter(line => line.startsWith(prefix));
        assert.equal(matches.length, 1, 'Missing or ambiguous Godot observation: ' + stem);
        return JSON.parse(matches[0]!.slice(prefix.length));
      };
      const before = measure('original');
      checkUvs(before, original);
      expect(() => checkUvs(before, revised)).toThrow(/top UV at corner/);
      checkUvs(measure('revised'), revised);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 180_000,
);
