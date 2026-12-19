import assert from 'node:assert/strict';

function vector(actual, expected, label) {
  assert.ok(Array.isArray(actual) && actual.length === 3, label);
  for (const [axis, value] of expected.entries()) {
    assert.ok(Number.isFinite(actual[axis]) && Math.abs(actual[axis] - value) < 1e-4,
      label + ', axis ' + axis + ': expected ' + value + ', got ' + actual[axis]);
  }
}

// Independent of the GLB curves. These are authored world positions, not key indices.
export function checkPlayback(report, stem) {
  assert.ok(stem === 'original' || stem === 'revised');
  assert.equal(report.name, 'FF Block');
  assert.equal(report.type, 'MeshInstance3D');
  assert.equal(report.inTree, true, 'mesh not in tree');
  assert.equal(report.material, 'FF Paint');
  assert.equal(report.clip, 'FF Slide');
  assert.ok(Number.isFinite(report.length) && Math.abs(report.length - 1) < 1e-4, 'one-second clip');
  vector(report.size, [stem === 'original' ? 1 : 2, 1, 1], 'mesh size');
  const positions = stem === 'original' ? [0, 1, 0.5, 0] : [0, 4 / 3, 2, 0];
  assert.ok(Array.isArray(report.samples) && report.samples.length === positions.length, 'sample count');
  for (const [index, frame] of [0, 12, 18, 24].entries()) {
    vector(report.samples[index], [positions[index], 0, 0], stem + ' frame ' + frame);
  }
}
