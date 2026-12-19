import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { GodotCli } from '../../packages/adapter-godot/src/cli.js';
import { isolatedFixture } from '../integration/fixtures.js';

const scene = `[gd_scene load_steps=3 format=3]
[sub_resource type="BoxMesh" id="Box_base"]
size = Vector3(1, 2, 3)
[sub_resource type="PlaneMesh" id="Plane_top"]
size = Vector2(4, 5)
[node name="Tiles" type="Node3D"]
[node name="Brick" type="MeshInstance3D" parent="."]
mesh = SubResource("Box_base")
[node name="Floor" type="MeshInstance3D" parent="."]
mesh = SubResource("Plane_top")
[node name="Spare Brick" type="MeshInstance3D" parent="."]
mesh = SubResource("Box_base")
`;

function setup(source: string) {
  const project = isolatedFixture();
  writeFileSync(join(project, 'tiles.tscn'), source);
  const cli = new GodotCli({ enabled: true, godotPath: 'godot', editorPort: 6550, runtimePort: 9090 });
  return { project, write: (out: string, overwrite = false) => cli.exportMeshLibrary(project, 'tiles.tscn', out, overwrite) };
}

it('writes deterministic item-to-mesh links, retaining dimensions and shared geometry', () => {
  const { project, write } = setup(scene);
  expect(write('tiles.tres')).toMatchObject({ ok: true, data: { source: 'res://tiles.tscn', resPath: 'res://tiles.tres', itemCount: 3 } });
  const body = readFileSync(join(project, 'tiles.tres'), 'utf8');
  expect(body).toBe(`[gd_resource type="MeshLibrary" load_steps=3 format=3]

[sub_resource type="BoxMesh" id="Mesh_1"]
size = Vector3(1, 2, 3)

[sub_resource type="PlaneMesh" id="Mesh_2"]
size = Vector2(4, 5)

[resource]
item/0/name = "Brick"
item/0/mesh = SubResource("Mesh_1")
item/1/name = "Floor"
item/1/mesh = SubResource("Mesh_2")
item/2/name = "Spare Brick"
item/2/mesh = SubResource("Mesh_1")
`);
  expect(write('tiles.tres')).toMatchObject({ ok: false });
  expect(write('tiles.tres', true).ok).toBe(true);
  expect(readFileSync(join(project, 'tiles.tres'), 'utf8')).toBe(body);
});

it.each([
  ['missing geometry', '[gd_scene format=3]\n[node name="Tiles" type="Node3D"]'],
  ['missing mesh resource', scene.replace('SubResource("Plane_top")', 'SubResource("Unknown")')],
  ['external geometry', scene.replace('[sub_resource type="BoxMesh" id="Box_base"]', '[ext_resource type="ArrayMesh" path="res://bricks.tres" id="Box_base"]')],
  ['an unfinished final item', scene + '[node name="Missing" type="MeshInstance3D" parent="."]'],
  ['non-default transform', scene + 'position = Vector3(0, 1, 0)'],
  ['unsupported material', scene.replace('size = Vector3(1, 2, 3)', 'material = null')],
  ['nested scene content', scene + '[node name="Collider" type="StaticBody3D" parent="Brick"]'],
])('refuses %s without creating or overwriting an output', (_label, source) => {
  const { project, write } = setup(source);
  expect(write('new/tiles.tres')).toMatchObject({ ok: false });
  expect(existsSync(join(project, 'new'))).toBe(false);
  const existing = join(project, 'tiles.tres');
  writeFileSync(existing, 'previous library');
  expect(write('tiles.tres', true)).toMatchObject({ ok: false });
  expect(readFileSync(existing, 'utf8')).toBe('previous library');
});

it.each(['tiles.meshlib', 'tiles.res'])('never writes text disguised as %s', output => {
  const { project, write } = setup(scene);
  expect(write(output)).toMatchObject({ ok: false });
  expect(existsSync(join(project, output))).toBe(false);
  writeFileSync(join(project, output), 'existing library');
  expect(write(output, true)).toMatchObject({ ok: false });
  expect(readFileSync(join(project, output), 'utf8')).toBe('existing library');
});
