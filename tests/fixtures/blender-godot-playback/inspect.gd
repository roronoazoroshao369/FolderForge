extends SceneTree

func _initialize():
    call_deferred("probe")

func probe():
    var args = OS.get_cmdline_user_args()
    if not args.is_empty():
        var v = Engine.get_version_info()
        if [v.major, v.minor, v.patch] != [4, 7, 2] or args.size() != 2:
            quit(2)
            return
        if args[0] == "editor" and args[1] in ["original", "revised"]:
            var ok = await inspect_clip(args[1], false, true)
            quit(0 if ok else 1)
            return
        if args[1] not in ["stock", "uncompressed"]:
            quit(2)
            return
        if args[0] == "pack":
            quit(0 if pack_blocks(args[1]) else 1)
            return
        if args[0] != "reopen" or ResourceLoader.exists("res://original.scn") or ResourceLoader.exists("res://revised.scn"):
            quit(3)
            return
        if not ProjectSettings.load_resource_pack("res://blocks.pck"):
            quit(4)
            return
    for stem in ["original", "revised"]:
        if not await inspect_clip(stem, not args.is_empty()):
            push_error("Cannot inspect " + stem)
            quit(1)
            return
    quit(0)

func generate(stem, flags):
    var doc = GLTFDocument.new()
    var state = GLTFState.new()
    if doc.append_from_file("res://" + stem + ".glb", state, flags) != OK:
        return null
    # Match the producer: the default bake grid can miss the peak at frame 18.
    return doc.generate_scene(state, 24.0)

func pack_blocks(profile):
    var pack = PCKPacker.new()
    if pack.pck_start("res://blocks.pck") != OK:
        return false
    # Keep the version-specific enum out of the direct playback parser.
    var flag = ClassDB.class_get_integer_constant("GLTFDocument", "IMPORT_FLAG_FORCE_DISABLE_MESH_COMPRESSION")
    if flag != 64:
        return false
    var flags = 0 if profile == "stock" else flag
    for stem in ["original", "revised"]:
        var node = generate(stem, flags)
        if not node:
            return false
        var packed = PackedScene.new()
        var result = packed.pack(node)
        node.free()
        var path = "res://" + stem + ".scn"
        if result != OK or ResourceSaver.save(packed, path) != OK or pack.add_file(path, path) != OK:
            return false
    if pack.flush() != OK:
        return false
    print("FF_PACKED:", profile)
    return true

# Indexed top/bottom triangles at the final rest pose. Side seams are not face UVs.
func face_uvs(node):
    var arrays = node.mesh.surface_get_arrays(0)
    var vertices = arrays[Mesh.ARRAY_VERTEX]
    var uvs = arrays[Mesh.ARRAY_TEX_UV]
    var indices = arrays[Mesh.ARRAY_INDEX]
    if node.mesh.surface_get_primitive_type(0) != Mesh.PRIMITIVE_TRIANGLES or indices == null or indices.size() != 36:
        return []
    var rows = []
    for i in range(0, indices.size(), 3):
        var tri = []
        for j in range(i, i + 3):
            var idx = indices[j]
            var p = node.global_transform * vertices[idx]
            if abs(abs(p.y) - 0.5) > 0.00001 or abs(abs(p.z) - 0.5) > 0.00001 or abs(abs(p.x) - node.mesh.get_aabb().size.x / 2) > 0.00001:
                return []
            var corner = int(p.x > 0) + 2 * int(p.z < 0) + 4 * int(p.y < 0)
            tri.append([corner, uvs[idx].x, uvs[idx].y])
        if tri.all(func(row): return (row[0] < 4) == (tri[0][0] < 4)):
            rows.append_array(tri)
    return rows

func inspect_clip(stem, packed, editor_import = false):
    var scene
    var metadata = {}
    if editor_import:
        # Load the unchanged host scene, not the GLB or the import cache directly.
        var cfg = ConfigFile.new()
        if cfg.load("res://ff.glb.import") != OK:
            return false
        var uid = ResourceLoader.get_resource_uid("res://ff.glb")
        if uid < 0 or ResourceUID.get_id_path(uid) != "res://ff.glb":
            return false
        var sub = cfg.get_value("params", "_subresources", {})
        var player_options = sub.get("nodes", {}).get("PATH:AnimationPlayer", {})
        metadata = {
            "uid": ResourceUID.id_to_text(uid),
            "fps": cfg.get_value("params", "animation/fps"),
            "optimizer": player_options.get("optimizer/enabled", true),
            "disableCompression": cfg.get_value("params", "meshes/force_disable_compression"),
        }
        var host = load("res://main.tscn")
        if not host is PackedScene:
            return false
        scene = host.instantiate()
    elif packed:
        var path = "res://" + stem + ".scn"
        if not ResourceLoader.get_dependencies(path).is_empty():
            return false
        var resource = load(path)
        if not resource is PackedScene:
            return false
        scene = resource.instantiate()
    else:
        scene = generate(stem, 0)
    if not scene:
        return false
    root.add_child(scene)
    await process_frame
    var meshes = scene.find_children("*", "MeshInstance3D", true, false)
    if scene is MeshInstance3D:
        meshes.push_front(scene)
    var players = scene.find_children("*", "AnimationPlayer", true, false)
    if meshes.size() != 1 or players.size() != 1:
        return false
    var mesh = meshes[0]
    var player = players[0]
    var clips = []
    for clip in player.get_animation_list():
        if clip != "RESET":
            clips.append(clip)
    if clips.size() != 1 or not mesh.mesh or mesh.mesh.get_surface_count() != 1:
        return false

    player.callback_mode_process = AnimationMixer.ANIMATION_CALLBACK_MODE_PROCESS_MANUAL
    player.play(clips[0])
    var samples = []
    for step in [0.0, 0.5, 0.25, 0.25]:
        player.advance(step)
        var pos = mesh.global_position
        samples.append([pos.x, pos.y, pos.z])
    var size = mesh.mesh.get_aabb().size
    var material = mesh.get_active_material(0)
    var report = {
        "stem": stem, "name": str(mesh.name), "type": mesh.get_class(),
        "inTree": mesh.is_inside_tree(), "size": [size.x, size.y, size.z],
        "material": material.resource_name if material else "",
        "clip": clips[0], "length": player.get_animation(clips[0]).length,
        "samples": samples
    }
    if editor_import:
        report.importOptions = metadata
    if packed or editor_import:
        if not material is BaseMaterial3D:
            return false
        var color = material.albedo_color.srgb_to_linear()
        report.rgb = [color.r, color.g, color.b]
        report.compressed = (mesh.mesh.surface_get_format(0) & Mesh.ARRAY_FLAG_COMPRESS_ATTRIBUTES) != 0
        report.uv = face_uvs(mesh)
    print("FF_RUNTIME:", JSON.stringify(report))
    scene.queue_free()
    await process_frame
    return true
