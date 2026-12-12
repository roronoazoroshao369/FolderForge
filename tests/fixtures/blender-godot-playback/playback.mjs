import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  accessSync, constants, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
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

test('controlled Blender to Godot playback', { skip: process.env.FF_NATIVE_BLENDER_GODOT_PLAYBACK !== '1' }, () => {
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
      const child = spawnSync('unshare', ['--user', '--map-root-user', '--net', '--', ...args], {
        cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout, killSignal: 'SIGKILL', maxBuffer: 2_097_152,
      });
      if (child.error) throw child.error;
      assert.equal(child.status, 0, phase + ': native process failed: ' + child.stderr.slice(-500));
      assert.doesNotMatch(child.stderr, /ERROR:/, phase + ': native error');
      return child.stdout.split(/\r?\n/);
    };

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
    console.log('FF_GODOT_PLAYBACK_OK');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
