import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { expect, it } from 'vitest';
import { GodotCli } from '../../packages/adapter-godot/src/cli.js';
import { executable, privateDisplayEnv } from './godot-private-viewport-fixture.js';

const tiles = `[gd_scene load_steps=3 format=3]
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

// This probe loads the exported resource, not its input scene. Its sole success
// marker is emitted after checking the actual MeshLibrary and mesh instances.
const inspector = `extends SceneTree

func inspect_library() -> String:
	if Engine.get_version_info().major != 4:
		return "wrong-engine"
	var library := ResourceLoader.load("res://tiles.tres") as MeshLibrary
	if library == null:
		return "load"
	var ids := library.get_item_list()
	ids.sort()
	if ids != PackedInt32Array([0, 1, 2]):
		return "item-ids"
	if library.get_item_name(0) != "Brick" or library.get_item_name(1) != "Floor" or library.get_item_name(2) != "Spare Brick":
		return "item-names"
	var brick := library.get_item_mesh(0) as BoxMesh
	var floor_mesh := library.get_item_mesh(1) as PlaneMesh
	var spare := library.get_item_mesh(2) as BoxMesh
	if brick == null or floor_mesh == null or spare == null:
		return "mesh-types"
	if brick.size != Vector3(1, 2, 3) or floor_mesh.size != Vector2(4, 5):
		return "mesh-sizes"
	if brick.get_instance_id() != spare.get_instance_id():
		return "mesh-sharing"
	return "ok"

func _initialize() -> void:
	var result := inspect_library()
	print("FF_MESH_REOPEN:", result)
	quit(0 if result == "ok" else 1)
`;

const engine = process.env.FOLDERFORGE_TEST_GODOT;

// Opt in with the absolute path to an already provisioned Godot 4 executable.
// No editor, renderer capture, project supplied by the caller, or game-session proof.
it.skipIf(!engine)('reopens the exported MeshLibrary in Godot 4 with named, sized and shared primitive meshes', () => {
  if (process.platform !== 'linux' || !engine || !isAbsolute(engine)) {
    throw new Error('Set FOLDERFORGE_TEST_GODOT to an absolute Godot 4 executable on Linux');
  }
  const godot = executable(engine);
  const root = mkdtempSync(join(tmpdir(), 'ff-mesh-reopen-'));
  try {
    for (const dir of ['project', 'tmp', 'data', 'config', 'cache', 'runtime']) {
      mkdirSync(join(root, dir), { mode: 0o700 });
    }
    const project = join(root, 'project');
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    writeFileSync(join(project, 'tiles.tscn'), tiles);
    writeFileSync(join(project, 'inspect.gd'), inspector);
    const cli = new GodotCli({ enabled: true, godotPath: godot, editorPort: 6550, runtimePort: 9090 });
    expect(cli.exportMeshLibrary(project, 'tiles.tscn', 'tiles.tres', false)).toMatchObject({
      ok: true, data: { resPath: 'res://tiles.tres', itemCount: 3 },
    });

    const child = spawnSync(godot, ['--headless', '--path', project, '--script', 'res://inspect.gd'], {
      cwd: project, env: privateDisplayEnv(root), stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024,
    });
    if (child.error || child.signal) throw new Error('Godot MeshLibrary inspection did not finish');
    // Never include arbitrary child output in test diagnostics.
    const results = child.stdout.split(/\r?\n/).filter(line => line.startsWith('FF_MESH_REOPEN:'));
    const failure = results.length === 1 && /^FF_MESH_REOPEN:(wrong-engine|load|item-ids|item-names|mesh-types|mesh-sizes|mesh-sharing)$/.exec(results[0]!);
    if (failure) throw new Error('Godot MeshLibrary inspection failed: ' + failure[1]);
    if (child.status !== 0 || results.length !== 1 || results[0] !== 'FF_MESH_REOPEN:ok') {
      throw new Error('Godot did not confirm MeshLibrary inspection');
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);
