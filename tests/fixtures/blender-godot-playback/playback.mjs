import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  accessSync, constants, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkPlayback } from './oracle.mjs';

const fixture = relative => fileURLToPath(new URL(relative, import.meta.url));
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex');

function observations(lines, prefix) {
  return lines.filter(line => line.startsWith(prefix)).map(line => JSON.parse(line.slice(prefix.length)));
}

const packs = process.env.FF_NATIVE_BLENDER_GODOT_PACK === '1';
const playback = process.env.FF_NATIVE_BLENDER_GODOT_PLAYBACK === '1';
const title = packs ? 'packed Blender revisions: stock UV loss vs uncompressed' : 'controlled Blender to Godot playback';
test(title, { skip: !packs && !playback }, () => {
  assert.ok(!packs || !playback, 'Run one native mode at a time.');
  if (packs) assert.ok(process.getuid?.() > 0, 'Run the pack comparison as a non-root user.');
  assert.equal(process.platform, 'linux', 'Requires Linux user and network namespaces.');
  const godot = process.env.FOLDERFORGE_TEST_GODOT;
  assert.ok(godot && isAbsolute(godot), 'FOLDERFORGE_TEST_GODOT must name the absolute installed executable.');
  accessSync(godot, constants.X_OK);

  // The unchanged producer requires this prefix and an empty art directory.
  const root = mkdtempSync(join(tmpdir(), 'ff-blender-editable-'));
  try {
    const dir = name => {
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
    const run = (args, cwd, phase, timeout) => {
      const child = spawnSync('unshare', ['--user', packs ? '--map-current-user' : '--map-root-user', '--net', '--', ...args], {
        cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout, killSignal: 'SIGKILL', maxBuffer: 2_097_152,
      });
      if (child.error) throw child.error;
      assert.equal(child.status, 0, phase + ': native process failed: ' + child.stderr.slice(-500));
      assert.doesNotMatch(child.stderr, /ERROR:/, phase + ': native error');
      return child.stdout.split(/\r?\n/);
    };

    if (packs) {
      const [blenderVersion] = run(['blender', '--version'], reader, 'Blender version', 10_000);
      const [godotVersion] = run([godot, '--headless', '--version'], reader, 'Godot version', 10_000);
      assert.equal(blenderVersion, 'Blender 4.3.2');
      assert.match(godotVersion, /^4\.7\.2\.stable(?:\.[A-Za-z0-9_-]+)*$/);
      console.log('FF_PCK_ENGINES', blenderVersion, 'Godot', godotVersion);
    }
    for (const [phase, peakFrame, peakX] of [['create', 12, 1], ['reopen', 18, 2]]) {
      const lines = run(['blender', '--background', '--factory-startup', '--disable-autoexec', '--offline-mode',
        '--threads', '1', '--python-exit-code', '1', '--python', fixture('../blender-editable-export/fixture.py'), '--', phase],
      art, 'Blender ' + phase, 75_000);
      const states = observations(lines, 'FF_BLENDER_STATE:' + phase + ':');
      assert.equal(states.length, 1, 'Blender ' + phase);
      assert.deepEqual(states[0].motion.editableKeys, [[0, 0, 'LINEAR'], [peakFrame, peakX, 'LINEAR'], [24, 0, 'LINEAR']]);
    }
    const stems = ['original', 'revised'];
    for (const stem of stems) copyFileSync(join(art, stem + '.glb'), join(reader, stem + '.glb'));
    writeFileSync(join(reader, 'project.godot'), 'config_version=5\n');
    copyFileSync(fixture('./inspect.gd'), join(reader, 'inspect.gd'));
    const output = run([godot, '--headless', '--audio-driver', 'Dummy', '--path', reader, '--script', 'res://inspect.gd'],
      reader, 'Godot playback', 15_000);
    const reports = observations(output, 'FF_RUNTIME:');
    assert.deepEqual(reports.map(report => report.stem), stems);
    for (const report of reports) {
      checkPlayback(report, report.stem);
      const name = report.stem + '.glb';
      const hash = digest(join(reader, name));
      assert.equal(hash, digest(join(art, name)));
      console.log(name, hash, JSON.stringify(report.samples));
    }
    const [original, revised] = reports;
    assert.throws(() => checkPlayback({ ...revised, samples: original.samples }, 'revised'), /frame 12/);
    if (packs) comparePacks({ art, reader, dir, godot, run, stems });
    else console.log('FF_GODOT_PLAYBACK_OK');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  if (packs) console.log('FF_PCK_COMPARISON_REPRODUCED');
});

// Check every referenced corner on the top and bottom faces, including shared
// triangle corners. Godot maps Blender (x, y, z) to (x, z, -y) and flips V.
function uvError(rows, stem) {
  const top = stem === 'original'
    ? [[0.125, 0.75], [0.75, 0.875], [0.25, 0.125], [0.875, 0.25]]
    : [[0.3125, 0.8125], [0.9375, 0.6875], [0.0625, 0.3125], [0.6875, 0.0625]];
  const expected = [...top, [0, 1], [1, 1], [0, 0], [1, 0]];
  assert.equal(rows.length, 12);
  const seen = new Set();
  let worst = 0;
  for (const [corner, u, v] of rows) {
    assert.ok(Number.isInteger(corner) && expected[corner] && Number.isFinite(u) && Number.isFinite(v));
    seen.add(corner);
    const [a, b] = expected[corner];
    worst = Math.max(worst, Math.abs(u - a), Math.abs(v - b));
  }
  assert.equal(seen.size, 8, 'missing UV corners');
  return worst;
}

function checkColor(rgb, stem) {
  const expected = stem === 'original' ? [0.8, 0.05, 0.05] : [0.05, 0.8, 0.05];
  assert.ok(expected.every((v, i) => Number.isFinite(rgb[i]) && Math.abs(rgb[i] - v) < 1e-4), 'linear paint color');
}

function comparePacks({ art, reader, dir, godot, run, stems }) {
  const profiles = ['stock', 'uncompressed'];
  const invoke = (cwd, action, profile) => run([godot, '--headless', '--audio-driver', 'Dummy', '--path', cwd,
    '--script', 'res://inspect.gd', '--', action, profile], cwd, action + ' ' + profile, 15_000);
  const readers = profiles.map(profile => {
    const destination = dir(profile);
    const lines = invoke(reader, 'pack', profile);
    assert.ok(lines.includes('FF_PACKED:' + profile));
    for (const file of ['project.godot', 'inspect.gd', 'blocks.pck']) {
      copyFileSync(join(reader, file), join(destination, file));
    }
    const pack = join(destination, 'blocks.pck');
    assert.equal(digest(pack), digest(join(reader, 'blocks.pck')));
    console.log(profile, statSync(pack).size, digest(pack));
    return destination;
  });
  for (const source of [art, reader]) rmSync(source, { recursive: true, force: true });

  for (const [i, profile] of profiles.entries()) {
    const reports = observations(invoke(readers[i], 'reopen', profile), 'FF_RUNTIME:');
    assert.deepEqual(reports.map(report => report.stem), stems);
    for (const report of reports) {
      checkPlayback(report, report.stem);
      checkColor(report.rgb, report.stem);
      assert.equal(report.compressed, profile === 'stock');
      const error = uvError(report.uv, report.stem);
      console.log(profile, report.stem, error < 1e-5 ? 'UV=PASS' : 'UV=FAIL', error, JSON.stringify(report.samples));
      // The stock 4.7.2 fixture is a negative control, not a looser acceptance threshold.
      if (profile === 'stock') assert.ok(error >= 1e-5 && error <= 1 / 65535, 'expected stock UV quantization');
      else assert.ok(error < 1e-5, 'packed UV precision');
    }
    const [original, revised] = reports;
    assert.throws(() => checkPlayback({ ...revised, samples: original.samples }, 'revised'), /frame 12/);
    assert.throws(() => checkPlayback({ ...revised, size: original.size }, 'revised'), /mesh size/);
    assert.throws(() => checkColor(original.rgb, 'revised'), /paint color/);
    assert.ok(uvError(original.uv, 'revised') >= 1e-5);
  }
}
