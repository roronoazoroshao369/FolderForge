import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { expect, it } from 'vitest';
import { defaultConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import { buildRegistry } from '../../src/tools/index.js';

const nativeRequested = process.env.FF_NATIVE_GIMP_GOLDEN === '1';
const marker = 'FF_GIMP_NAMED_LAYER_REOPEN_OK';
const before = [245, 176, 65, 255] as const;
const after = [26, 188, 156, 255] as const;
const background = [255, 255, 255, 255] as const;

async function withScratch(run: (root: string) => void | Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), 'ff-gimp-editable-'));
  try { await run(root); } finally { rmSync(root, { recursive: true, force: true }); }
}

function checkPreview(bytes: Buffer, expectedAccent: readonly number[], label: string) {
  const png = PNG.sync.read(bytes);
  assert.deepEqual([png.width, png.height], [32, 32], label + ': unexpected PNG dimensions');
  for (let y = 0; y < png.height; y++) {
    for (let x = 0; x < png.width; x++) {
      const start = 4 * (y * png.width + x);
      const inside = x >= 8 && x < 24 && y >= 8 && y < 24;
      const error = inside ? 'wrong Accent' : 'changed background';
      assert.deepEqual(Array.from(png.data.subarray(start, start + 4)), inside ? expectedAccent : background,
        label + ': ' + error + ' at ' + x + ',' + y);
    }
  }
}

function checkProducts(root: string) {
  const readRevision = (name: string, accent: readonly number[]) => {
    // Signature presence is only a format check. The native script reopens the file and inspects its layers.
    const source = readFileSync(join(root, name + '.xcf'));
    assert.equal(source.subarray(0, 9).toString('ascii'), 'gimp xcf ', name + ': missing XCF header');
    const preview = readFileSync(join(root, name + '.png'));
    checkPreview(preview, accent, name);
    return { source, preview };
  };
  return { original: readRevision('original', before), revised: readRevision('revised', after) };
}

async function checkRevisionArtifacts(root: string) {
  const { original, revised } = checkProducts(root);
  const config = defaultConfig(root);
  config.policy.defaultMode = 'dev';
  const container = new Container(config);
  const registry = buildRegistry(container);
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await registry.call(name, args);
    expect(result.ok, name + ': ' + (result.error ?? 'failed')).toBe(true);
    return result;
  };

  const roundTrip = async (label: string, mimeType: string, bytes: Buffer) => {
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const id = 'art_' + sha256;
    const data = bytes.toString('base64');
    const artifact = { id, sha256, label, mimeType, bytes: bytes.length };
    const stored = await call('artifact_put', { label, mimeType, data });
    expect(stored.data).toMatchObject({ artifact });
    const preview = mimeType === 'image/png';
    const retrieved = await call('artifact_get', { id, includeContent: preview });
    expect(retrieved.data).toMatchObject({ artifact });
    if (preview) {
      expect(retrieved.content).toEqual([{ kind: 'image', mimeType, data }]);
    } else {
      // XCF is editable source, not an inline preview. Verify retained bytes locally.
      expect(container.artifacts.read(id).data.equals(bytes)).toBe(true);
    }
    return id;
  };

  const sourceId = await roundTrip('original.xcf', 'application/octet-stream', original.source);
  expect(await roundTrip('revised.xcf', 'application/octet-stream', revised.source)).not.toBe(sourceId);
  const baselineId = await roundTrip('original.png', 'image/png', original.preview);
  const actualId = await roundTrip('revised.png', 'image/png', revised.preview);
  const compared = await call('artifact_compare', { baselineId, actualId, threshold: 0 });
  expect(compared.data).toMatchObject({
    comparable: true, pixels: 1024, differentPixels: 256, differencePercent: 25, threshold: 0,
  });
}

function syntheticPreview(accent: readonly number[], corner: readonly number[] = background) {
  const png = new PNG({ width: 32, height: 32 });
  png.data.fill(255);
  png.data.set(corner, 0);
  for (let y = 8; y < 24; y++) {
    for (let x = 8; x < 24; x++) png.data.set(accent, 4 * (y * 32 + x));
  }
  return PNG.sync.write(png);
}

it('rejects an unchanged Accent or changed corner in an exported revision (offline oracle)', () => {
  checkPreview(syntheticPreview(before), before, 'original');
  checkPreview(syntheticPreview(after), after, 'revised');
  expect(() => checkPreview(syntheticPreview(before), after, 'revised')).toThrow(/wrong Accent at 8,8/);
  expect(() => checkPreview(syntheticPreview(after, before), after, 'revised')).toThrow(/changed background at 0,0/);
});

it('rejects a partial Accent and damage outside it even when both sampled pixels match', () => {
  const png = new PNG({ width: 32, height: 32 });
  png.data.fill(255);
  png.data.set(after, 4 * (16 * 32 + 16));
  expect(() => checkPreview(PNG.sync.write(png), after, 'revised')).toThrow(/wrong Accent at 8,8/);

  const damaged = PNG.sync.read(syntheticPreview(after));
  damaged.data.set(before, 4 * (24 * 32 + 23));
  expect(() => checkPreview(PNG.sync.write(damaged), after, 'revised')).toThrow(/changed background at 23,24/);
});

it('does not accept PNG-only output as editable source (offline oracle)', async () => {
  await withScratch(root => {
    writeFileSync(join(root, 'original.png'), syntheticPreview(before));
    writeFileSync(join(root, 'revised.png'), syntheticPreview(after));
    expect(() => checkProducts(root)).toThrow(/original\.xcf/);
  });
});

it.skipIf(!nativeRequested)('reopens both named layers in native GIMP and compares the retrieved exports', async () => {
  await withScratch(async root => {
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
    await checkRevisionArtifacts(work);
  });
}, 70_000);
