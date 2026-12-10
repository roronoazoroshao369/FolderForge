import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { expect, it } from 'vitest';

const nativeRequested = process.env.FF_NATIVE_GIMP_GOLDEN === '1';
const marker = 'FF_GIMP_NAMED_LAYER_REOPEN_OK';
const before = [245, 176, 65, 255] as const;
const after = [26, 188, 156, 255] as const;
const background = [255, 255, 255, 255] as const;

function withScratch(run: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), 'ff-gimp-editable-'));
  try { run(root); } finally { rmSync(root, { recursive: true, force: true }); }
}

function checkPreview(bytes: Buffer, expectedCenter: readonly number[], label: string) {
  const png = PNG.sync.read(bytes);
  assert.deepEqual([png.width, png.height], [32, 32], label + ': unexpected PNG dimensions');
  const pixel = (x: number, y: number) => {
    const start = 4 * (y * png.width + x);
    return Array.from(png.data.subarray(start, start + 4));
  };
  assert.deepEqual(pixel(0, 0), background, label + ': changed background corner');
  assert.deepEqual(pixel(16, 16), expectedCenter, label + ': wrong Accent center');
}

function checkProducts(root: string) {
  for (const [name, center] of [['original', before], ['revised', after]] as const) {
    // Signature presence is only a format check. The native script reopens the file and inspects its layers.
    const source = readFileSync(join(root, name + '.xcf'));
    assert.equal(source.subarray(0, 9).toString('ascii'), 'gimp xcf ', name + ': missing XCF header');
    checkPreview(readFileSync(join(root, name + '.png')), center, name);
  }
}

function syntheticPreview(center: readonly number[], corner: readonly number[] = background) {
  const png = new PNG({ width: 32, height: 32 });
  png.data.fill(255);
  png.data.set(corner, 0);
  png.data.set(center, 4 * (16 * 32 + 16));
  return PNG.sync.write(png);
}

it('rejects an unchanged Accent or changed corner in an exported revision (offline oracle)', () => {
  checkPreview(syntheticPreview(before), before, 'original');
  checkPreview(syntheticPreview(after), after, 'revised');
  expect(() => checkPreview(syntheticPreview(before), after, 'revised')).toThrow(/wrong Accent center/);
  expect(() => checkPreview(syntheticPreview(after, before), after, 'revised')).toThrow(/changed background corner/);
});

it('does not accept PNG-only output as editable source (offline oracle)', () => {
  withScratch(root => {
    writeFileSync(join(root, 'original.png'), syntheticPreview(before));
    writeFileSync(join(root, 'revised.png'), syntheticPreview(after));
    expect(() => checkProducts(root)).toThrow(/original\.xcf/);
  });
});

it.skipIf(!nativeRequested)('reopens both named layers in native GIMP and verifies the revised export', () => {
  withScratch(root => {
    const subdir = (name: string) => {
      const dir = join(root, name);
      mkdirSync(dir, { mode: 0o700 });
      return dir;
    };
    const work = subdir('art');
    const script = readFileSync(new URL('../fixtures/gimp-editable-2d/fixture.py', import.meta.url), 'utf8');
    // Only this committed recipe is passed to stock GIMP. No shell, inherited user profile, or document input.
    const child = spawnSync('gimp-console', ['--new-instance', '--no-interface', '--no-splash',
      '--batch-interpreter=python-fu-eval', '--batch', 'exec(' + JSON.stringify(script) + ', {})', '--quit'], {
      cwd: work, encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL', maxBuffer: 1_048_576,
      env: {
        PATH: process.env.PATH, LANG: 'C.UTF-8', HOME: subdir('home'), TMPDIR: subdir('tmp'),
        GIMP3_DIRECTORY: subdir('gimp-profile'), XDG_CONFIG_HOME: subdir('config'),
        XDG_CACHE_HOME: subdir('cache'), XDG_DATA_HOME: subdir('data'), XDG_STATE_HOME: subdir('state'),
        XDG_RUNTIME_DIR: subdir('run'),
      },
    });
    if (child.error) throw new Error('Native GIMP 3 was requested but could not run: ' + child.error.message);
    assert.equal(child.status, 0, 'Native GIMP batch exited unsuccessfully: ' + child.stderr.slice(-1200));
    assert.ok(child.stdout.split(/\r?\n/).includes(marker), 'GIMP did not confirm both editable reopens: ' + child.stderr.slice(-1200));
    checkProducts(work);
  });
}, 70_000);
