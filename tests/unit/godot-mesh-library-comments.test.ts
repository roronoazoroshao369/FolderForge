import assert from 'node:assert/strict';
import { it } from 'vitest';
import { serializeMeshLibrary } from '../../packages/adapter-godot/src/mesh-library-export.js';

const scene = `[gd_scene load_steps=2 format=3]
[sub_resource type="BoxMesh" id="Shape"]
size = Vector3(1, 2, 3)
[node name="Tiles" type="Node3D"]
[node name="Brick" type="MeshInstance3D" parent="."]
mesh = SubResource("Shape")
`;

it('exports a Godot scene with end-of-line comments without changing the MeshLibrary', () => {
  const annotated = scene.trimEnd().split('\n').map(line => line + ' ; a comment with " and [node]').join('\r\n');
  const expected = serializeMeshLibrary(scene);
  assert.equal(expected.ok, true);
  assert.deepEqual(serializeMeshLibrary(annotated), expected);
});

it('does not hide unsupported properties or repair incomplete values before a comment', () => {
  for (const source of [
    scene + 'position = Vector3(0, 1, 0) ; unsupported transform',
    scene.replace('Vector3(1, 2, 3)', 'Vector3(1, 2, ; third axis missing'),
    scene.replace('"Shape")', '"Shape; still inside the quoted ID")'),
  ]) assert.equal(serializeMeshLibrary(source).ok, false);
});
