import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { checkPlayback } from '../fixtures/blender-godot-playback/oracle.mjs';

const revised = {
  name: 'FF Block', material: 'FF Paint', clip: 'FF Slide', length: 1,
  type: 'MeshInstance3D', inTree: true, size: [2, 1, 1],
  samples: [[0, 0, 0], [4 / 3, 0, 0], [2, 0, 0], [0, 0, 0]],
};

it('rejects stale motion even on the correct revised geometry', () => {
  checkPlayback(revised, 'revised');
  const stale = [[0, 0, 0], [1, 0, 0], [0.5, 0, 0], [0, 0, 0]];
  expect(() => checkPlayback({ ...revised, samples: stale }, 'revised')).toThrow(/frame 12/);
});

it('rejects the measured off-grid peak, missing samples and a detached mesh', () => {
  const rounded = structuredClone(revised);
  rounded.samples[2]![0] = 1.9111111164;
  expect(() => checkPlayback(rounded, 'revised')).toThrow(/frame 18/);
  expect(() => checkPlayback({ ...revised, samples: revised.samples.slice(0, 3) }, 'revised')).toThrow(/sample count/);
  expect(() => checkPlayback({ ...revised, inTree: false }, 'revised')).toThrow(/in tree/);
});

it.skipIf(process.env.FF_NATIVE_BLENDER_GODOT_PLAYBACK !== '1')(
  'plays both Blender revisions in live Godot scenes at the authored rate', () => {
    const harness = fileURLToPath(new URL('../fixtures/blender-godot-playback/playback.mjs', import.meta.url));
    const child = spawnSync(process.execPath, ['--test', '--test-reporter=tap', harness], {
      encoding: 'utf8', timeout: 210_000, killSignal: 'SIGKILL', maxBuffer: 1_048_576,
      env: {
        PATH: process.env.PATH, FF_NATIVE_BLENDER_GODOT_PLAYBACK: '1',
        FOLDERFORGE_TEST_GODOT: process.env.FOLDERFORGE_TEST_GODOT,
      },
    });
    if (child.error) throw child.error;
    expect(child.status, (child.stdout + child.stderr).slice(-1500)).toBe(0);
    expect(child.stdout).toContain('FF_GODOT_PLAYBACK_OK');
  }, 220_000,
);
