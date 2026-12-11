import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import { expect, it } from 'vitest';

const initial = { extents: [1, 1, 1], rgb: [0.8, 0.05, 0.05] };
const revised = { extents: [2, 1, 1], rgb: [0.05, 0.8, 0.05] };
type Shape = typeof initial;
type NamedShape = Shape & { object: string; material: string };
type Observation = NamedShape & { uv: FaceUvs; motion: Motion };

function checkState(actual: NamedShape, wanted: Shape) {
  assert.equal(actual.object, 'FF Block');
  assert.equal(actual.material, 'FF Paint');
  for (const [label, observed, expected] of [
    ['mesh extents', actual.extents, wanted.extents],
    ['material RGB', actual.rgb, wanted.rgb],
  ] as const) {
    assert.ok(Array.isArray(observed) && observed.length === 3 &&
      expected.every((v, i) => Number.isFinite(observed[i]) && Math.abs(observed[i]! - v) < 0.001), label);
  }
}

it('rejects a valid stale export, and revisions with only the shape or paint changed', () => {
  const named = { object: 'FF Block', material: 'FF Paint' };
  const old = { ...named, ...initial };
  const next = { ...named, ...revised };
  checkState(old, initial);
  checkState(next, revised);
  expect(() => checkState(old, revised)).toThrow(/mesh extents/);
  expect(() => checkState({ ...next, extents: initial.extents }, revised)).toThrow(/mesh extents/);
  expect(() => checkState({ ...next, rgb: initial.rgb }, revised)).toThrow(/material RGB/);
});

const originalTop = [[0.125, 0.25], [0.75, 0.125], [0.25, 0.875], [0.875, 0.75]];
const revisedTop = [[0.3125, 0.1875], [0.9375, 0.3125], [0.0625, 0.6875], [0.6875, 0.9375]];
const fixedBottom = [[0, 0], [1, 0], [0, 1], [1, 1]];
type FaceUvs = { top: number[][]; bottom: number[][] };

function checkUvs(uv: FaceUvs, expectedTop: number[][]) {
  for (const [face, wanted] of [['top', expectedTop], ['bottom', fixedBottom]] as const) {
    const points = uv[face];
    assert.ok(Array.isArray(points) && points.length === 4 && wanted.every((pair, corner) => {
      const observed = points[corner];
      return Array.isArray(observed) && observed.length === 2 && pair.every((value, axis) =>
        Number.isFinite(observed[axis]) && Math.abs(observed[axis]! - value) < 0.00001);
    }), face + ' UV corners');
  }
}

it('rejects stale UVs, swapped corners and a changed control face without consulting paint or extents', () => {
  const before = { top: originalTop, bottom: fixedBottom };
  const after = { top: revisedTop, bottom: fixedBottom };
  checkUvs(before, originalTop);
  checkUvs(after, revisedTop);
  expect(() => checkUvs(before, revisedTop)).toThrow(/top UV/);
  const swapped = [revisedTop[1]!, revisedTop[0]!, ...revisedTop.slice(2)];
  expect(() => checkUvs({ ...after, top: swapped }, revisedTop)).toThrow(/top UV/);
  expect(() => checkUvs({ ...after, bottom: originalTop }, revisedTop)).toThrow(/bottom UV/);
});

type Motion = { samples: number[][]; editableKeys?: [number, number, string][] };
const seconds = [0, 0.5, 0.75, 1];
const originalX = [0, 1, 0.5, 0];
const revisedX = [0, 4 / 3, 2, 0];

function checkMotion(motion: Motion, expectedX: number[]) {
  assert.equal(motion.samples.length, seconds.length, 'motion sample count');
  for (const [i, time] of seconds.entries()) {
    const row = motion.samples[i];
    const expected = [time, expectedX[i]!, 0, 0];
    assert.ok(Array.isArray(row) && row.length === 4 && expected.every((v, axis) =>
      Number.isFinite(row[axis]) && Math.abs(row[axis]! - v) < 0.0001), 'motion at ' + time + 's');
  }
}

it('rejects stale motion, wrong timing alone, wrong amplitude alone, and a motionless export', () => {
  const sample = (x: number[]): Motion => ({ samples: x.map((v, i) => [seconds[i]!, v, 0, 0]) });
  checkMotion(sample(originalX), originalX);
  checkMotion(sample(revisedX), revisedX);
  expect(() => checkMotion(sample(originalX), revisedX)).toThrow(/motion/);
  expect(() => checkMotion(sample([0, 2, 1, 0]), revisedX)).toThrow(/motion/); // Old peak time only.
  expect(() => checkMotion(sample([0, 2 / 3, 1, 0]), revisedX)).toThrow(/motion/); // Old peak value only.
  expect(() => checkMotion(sample([0, 0, 0, 0]), revisedX)).toThrow(/motion/);
});

function checkPreview(bytes: Buffer, revision: 'original' | 'revised') {
  const { width, height, data } = PNG.sync.read(bytes);
  assert.deepEqual([width, height], [32, 32], 'render size');
  assert.equal(data[3], 0, 'background must remain transparent');
  const i = 4 * (16 * width + 16);
  assert.equal(data[i + 3], 255, 'center must belong to the mesh');
  const red = data[i]!, green = data[i + 1]!;
  assert.ok((revision === 'original' ? red - green : green - red) > 40, 'wrong center paint');
}

it('rejects the unchanged original PNG as the revised render', () => {
  const png = new PNG({ width: 32, height: 32 });
  png.data.fill(0);
  png.data.set([220, 30, 30, 255], 4 * (16 * 32 + 16));
  const bytes = PNG.sync.write(png);
  checkPreview(bytes, 'original');
  expect(() => checkPreview(bytes, 'revised')).toThrow(/wrong center paint/);
});

const recipe = fileURLToPath(new URL('../fixtures/blender-editable-export/fixture.py', import.meta.url));
const nativeRequested = process.env.FF_NATIVE_BLENDER_EXPORT === '1';
type Phase = 'create' | 'reopen' | 'import-original' | 'import-revised';

it.skipIf(!nativeRequested)('reopens the editable revision and rejects a real stale GLB in fresh imports', () => {
  assert.equal(process.platform, 'linux', 'This private-network Blender fixture requires Linux.');
  const root = mkdtempSync(join(tmpdir(), 'ff-blender-editable-'));
  try {
    const subdir = (name: string) => {
      const dir = join(root, name);
      mkdirSync(dir, { mode: 0o700 });
      return dir;
    };
    const art = subdir('art');
    const env = {
      PATH: process.env.PATH, LANG: 'C.UTF-8', HOME: subdir('home'), TMPDIR: subdir('tmp'),
      XDG_CONFIG_HOME: subdir('config'), XDG_CACHE_HOME: subdir('cache'), XDG_DATA_HOME: subdir('data'),
      XDG_RUNTIME_DIR: subdir('run'), BLENDER_USER_CONFIG: subdir('blender-config'),
      BLENDER_USER_SCRIPTS: subdir('blender-scripts'), BLENDER_USER_EXTENSIONS: subdir('blender-extensions'),
    };
    const inspect = (phase: Phase): Observation => {
      const child = spawnSync('unshare', ['--user', '--map-root-user', '--net', '--', 'blender',
        '--background', '--factory-startup', '--disable-autoexec', '--offline-mode', '--threads', '1',
        '--python-exit-code', '1', '--python', recipe, '--', phase], {
        cwd: art, env, encoding: 'utf8', timeout: 75_000, killSignal: 'SIGKILL', maxBuffer: 2_097_152,
      });
      if (child.error) throw new Error(phase + ': ' + child.error.message);
      assert.equal(child.status, 0, phase + ': ' + (child.stdout + '\n' + child.stderr).slice(-1800));
      const prefix = 'FF_BLENDER_STATE:' + phase + ':';
      const rows = child.stdout.split(/\r?\n/).filter((s) => s.startsWith(prefix));
      assert.equal(rows.length, 1, phase + ': missing or ambiguous observation');
      return JSON.parse(rows[0]!.slice(prefix.length)) as Observation;
    };
    const oldBlend = inspect('create'); // Reopened original .blend, before revising the same mesh.
    checkState(oldBlend, initial);
    checkUvs(oldBlend.uv, originalTop);
    assert.deepEqual(oldBlend.motion.editableKeys, [[0, 0, 'LINEAR'], [12, 1, 'LINEAR'], [24, 0, 'LINEAR']]);
    checkMotion(oldBlend.motion, originalX);
    const newBlend = inspect('reopen'); // Fresh process exports from the reopened revision.
    checkState(newBlend, revised);
    checkUvs(newBlend.uv, revisedTop);
    assert.deepEqual(newBlend.motion.editableKeys, [[0, 0, 'LINEAR'], [18, 2, 'LINEAR'], [24, 0, 'LINEAR']]);
    checkMotion(newBlend.motion, revisedX);
    const oldGlb = inspect('import-original');
    checkState(oldGlb, initial); // A real, importable original, not corrupt input.
    expect(() => checkState(oldGlb, revised)).toThrow(/mesh extents/);
    checkUvs(oldGlb.uv, originalTop);
    expect(() => checkUvs(oldGlb.uv, revisedTop)).toThrow(/top UV/); // No shape or paint inputs.
    checkMotion(oldGlb.motion, originalX);
    expect(() => checkMotion(oldGlb.motion, revisedX)).toThrow(/motion at/);
    const newGlb = inspect('import-revised');
    checkState(newGlb, revised);
    checkUvs(newGlb.uv, revisedTop);
    checkMotion(newGlb.motion, revisedX);
    for (const revision of ['original', 'revised'] as const) {
      checkPreview(readFileSync(join(art, revision + '.png')), revision);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 320_000);
